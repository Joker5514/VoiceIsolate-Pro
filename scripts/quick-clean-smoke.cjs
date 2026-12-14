/** Real local ONNX/browser regression. Uses installed Playwright; no browser download. */
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { launchChromium } = require('./lib/launch-chromium.cjs');

// Point at an existing server with QUICK_CLEAN_URL; otherwise self-host one on a
// free port like the other smokes, so `pnpm test:quick-clean` runs standalone.
let base = process.env.QUICK_CLEAN_URL;
let server = null;
let browser = null;

// Every exit path, including a failure before the browser is up, stops the server.
process.on('exit', () => { if (server) server.kill('SIGTERM'); });
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, async () => {
    report.checks.push({ status: 'FAIL', name: 'Browser workflow', evidence: `interrupted by ${signal}` });
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
    await browser?.close().catch(() => {});
    process.exit(code);
  });
}
const output = process.env.QUICK_CLEAN_OUTPUT || path.join(__dirname, '../output/playwright/quick-clean');
fs.mkdirSync(output, { recursive: true });
const report = { checks: [], errors: [], consoleErrors: [], requests: [] };
const check = (name, evidence) => { report.checks.push({ status: 'PASS', name, evidence }); console.log(`PASS ${name}: ${JSON.stringify(evidence)}`); };

function fixture() {
  const sr = 48000, length = sr * 3;
  const wav = Buffer.alloc(44 + length * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(length * 2, 40);
  let seed = 42;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const sample = 0.2 * Math.sin(i * 2 * Math.PI * 220 / sr) + 0.08 * (seed / 4294967296 - 0.5);
    wav.writeInt16LE(Math.round(sample * 32767), 44 + i * 2);
  }
  return { name: 'quick-clean-fixture.wav', mimeType: 'audio/wav', buffer: wav };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

function waitForServer(url, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const retry = () => {
      if (Date.now() - start > timeoutMs) reject(new Error(`server did not start (${url})`));
      else setTimeout(ping, 250);
    };
    const ping = () => {
      const req = http.get(`${url}/`, (res) => { res.resume(); if (res.statusCode < 500) resolve(); else retry(); });
      req.on('error', retry);
      req.setTimeout(1500, () => req.destroy(new Error('probe timeout'))); // 'error' handler retries
    };
    ping();
  });
}

async function startServer() {
  const port = await getFreePort();
  base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, PORT: String(port) };
  // server.js skips app.listen() under NODE_ENV=test, which a Jest-launched run inherits.
  if (env.NODE_ENV === 'test') env.NODE_ENV = 'development';
  // Without this, server.js would upload every local model to Vercel Blob on startup.
  delete env.BLOB_READ_WRITE_TOKEN;
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'), env, stdio: 'ignore',
  });
  server.unref(); // never hold the smoke open; the 'exit' handler stops it
  await waitForServer(base);
}

(async () => {
  if (!base) await startServer();
  browser = await launchChromium({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, acceptDownloads: true });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (err) => report.errors.push(err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') report.consoleErrors.push(msg.text()); });
  page.on('request', (req) => report.requests.push({ url: req.url(), method: req.method() }));
  await page.addInitScript(() => {
    window.__quickCleanMessages = [];
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      postMessage(message, ...rest) {
        window.__quickCleanMessages.push({ type: message?.type, modelIds: message?.modelIds, sampleRate: message?.sampleRate });
        return super.postMessage(message, ...rest);
      }
    };
  });
  try {
    const response = await page.goto(base);
    assert.equal(response.status(), 200);
    assert.match(response.headers()['permissions-policy'], /microphone=\(\)/);
    assert(!response.headers()['content-security-policy'].includes("script-src 'self' 'unsafe-inline'"));
    await page.waitForFunction(() => !document.querySelector('#modelSelect').disabled);
    check('Landing loads with local runtime and security headers', await page.locator('#quickCleanPreflight').innerText());
    const options = await page.locator('#modelSelect option').evaluateAll((items) => items.map((item) => ({ value: item.value, text: item.textContent, disabled: item.disabled })));
    assert.equal(options.length, 4); assert(options.every((option) => !option.disabled));
    check('Only the four shipped outcomes enabled', options);
    const duplicates = await page.locator('[id]').evaluateAll((items) => { const ids = items.map((item) => item.id); return ids.filter((id, index) => ids.indexOf(id) !== index); });
    assert.deepEqual(duplicates, []);
    check('No duplicate DOM IDs', duplicates);
    await page.setInputFiles('#fileInput', { name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from('not audio') });
    await page.waitForFunction(() => document.querySelector('#uploadPanel').dataset.state === 'error');
    check('Invalid input reports recovery', await page.locator('#quickCleanStatus').innerText());
    await page.setInputFiles('#fileInput', fixture());
    await page.waitForFunction(() => document.querySelector('#uploadPanel').dataset.state === 'ready' && !document.querySelector('#processBtn').disabled);
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => window.__quickCleanMessages.filter((msg) => msg.type === 'process' || msg.type === 'warmup').length), 0);
    check('Import does not start inference or model warmup', true);
    await page.locator('#processBtn').focus();
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => ['processed', 'error'].includes(document.querySelector('#uploadPanel').dataset.state), null, { timeout: 180000 });
    assert.equal(await page.locator('#uploadPanel').getAttribute('data-state'), 'processed', await page.locator('#quickCleanStatus').innerText());
    const processing = await page.evaluate(() => window.__quickCleanMessages.filter((msg) => msg.type === 'process'));
    assert.equal(processing.length, 1); assert.equal(processing[0].sampleRate, 48000);
    check('Explicit keyboard Process produces real local stems', processing);
    // Idle-callback analysis must reach a real result, not the failure copy the
    // panel showed on every file while its snapshot contract was mismatched.
    await page.waitForFunction(() => {
      const panel = document.querySelector('#sourceConfidencePanel');
      return panel && (['ready', 'failed'].includes(panel.dataset.state) || /Analysis complete/.test(panel.textContent));
    }, null, { timeout: 30000 });
    const insights = await page.evaluate(() => {
      const panel = document.querySelector('#sourceConfidencePanel');
      return { state: panel.dataset.state, text: panel.textContent.trim().slice(0, 160) };
    });
    // The deterministic fixture (220 Hz tone + noise) always yields measured
    // evidence, so anything but a rendered SNR reading is a regression.
    assert.equal(insights.state, 'ready', insights.text);
    assert.match(insights.text, /SNR -?\d+\.\d dB/, insights.text);
    check('On-device analysis panel renders a measured result', insights);
    await page.locator('#playBtn').click();
    await page.locator('#voiceLevelSlider').fill('85');
    await page.locator('#noiseReductionSlider').fill('70');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => window.__quickCleanMessages.filter((msg) => msg.type === 'process').length), 1);
    check('Live-Mix controls do not rerun inference', await page.locator('#noiseReductionVal').innerText());
    // A/B arms itself after Process (no prepare step) and switches as a
    // crossfade on the running transport: same sources, playhead keeps moving.
    assert.equal(await page.locator('#prepareComparisonBtn').count(), 0);
    await page.waitForFunction(() => !document.querySelector('#compareOriginalBtn').disabled, null, { timeout: 30000 });
    const ab = await page.evaluate(async () => {
      const m = window.__vipDiagnostics.mixer;
      // The fixture is 3 s: restart from the top so the switch lands mid-playback.
      await m.seek(0);
      if (!m.isPlaying()) document.querySelector('#playBtn').click();
      await new Promise((r) => setTimeout(r, 150));
      const src = m._cleanSource;
      const t0 = m.currentTime();
      document.querySelector('#compareOriginalBtn').click();
      await new Promise((r) => setTimeout(r, 120));
      const raw = { mode: m.getComparisonMode(), sameSource: m._cleanSource === src, playing: m.isPlaying(), advanced: m.currentTime() - t0 };
      document.querySelector('#compareCleanedBtn').click();
      await new Promise((r) => setTimeout(r, 120));
      return { raw, processed: { mode: m.getComparisonMode(), sameSource: m._cleanSource === src, playing: m.isPlaying() } };
    });
    assert.deepEqual([ab.raw.mode, ab.processed.mode], ['original', 'processed'], JSON.stringify(ab));
    assert.ok(ab.raw.sameSource && ab.processed.sameSource && ab.raw.playing && ab.processed.playing, JSON.stringify(ab));
    assert.ok(ab.raw.advanced > 0.05, JSON.stringify(ab));
    assert.equal(await page.locator('#compareCleanedBtn').getAttribute('aria-pressed'), 'true');
    check('A/B is ready without a prepare step and switches instantly mid-playback', ab);
    await page.waitForFunction(() => /level matched|matching is unavailable/i.test(document.querySelector('#comparisonStatus').textContent), null, { timeout: 150000 });
    check('Levels are matched in the background', await page.locator('#comparisonStatus').innerText());
    // Pause from the collapsed dock bar: #pauseBtn lives in the dock panel,
    // which starts closed (Randy's collapsible play button), so the bar's
    // Play control must toggle to Pause with an honest name and state.
    await page.evaluate(async () => {
      const m = window.__vipDiagnostics.mixer;
      await m.seek(0);
      if (!m.isPlaying()) document.querySelector('#playBtn').click();
    });
    await page.waitForFunction(() => window.__vipDiagnostics.mixer.isPlaying()
      && document.querySelector('#playBtn').getAttribute('aria-label') === 'Pause (Space)'
      && document.querySelector('#playBtn').getAttribute('aria-pressed') === 'true', null, { timeout: 5000 });
    await page.locator('#playBtn').click();
    await page.waitForFunction(() => !window.__vipDiagnostics.mixer.isPlaying()
      && document.querySelector('#playBtn').getAttribute('aria-label') === 'Play (Space)'
      && document.querySelector('#playBtn').getAttribute('aria-pressed') === 'false', null, { timeout: 5000 });
    check('The collapsed bar Play control toggles to Pause and really pauses', await page.locator('#playBtn').getAttribute('aria-label'));
    await page.locator('#volumeSlider').fill('60');
    assert.equal(await page.locator('#compareOriginalBtn').isDisabled(), false);
    await page.waitForFunction(() => /level matched|matching is unavailable/i.test(document.querySelector('#comparisonStatus').textContent), null, { timeout: 150000 });
    check('Changing the mix keeps A/B live and re-matches levels in the background', await page.locator('#comparisonStatus').innerText());
    const downloadEvent = page.waitForEvent('download', { timeout: 150000 });
    await page.locator('#downloadBtn').click();
    const download = await downloadEvent;
    await download.saveAs(path.join(output, download.suggestedFilename()));
    const bytes = fs.readFileSync(path.join(output, download.suggestedFilename()));
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
    assert.equal(bytes.readUInt32LE(24), 48000);
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(40), 3 * 48000 * 2);
    assert.equal(await page.locator('#uploadPanel').getAttribute('data-state'), 'exported');
    check('Local WAV export has correct rate/channels/duration', { bytes: bytes.length, sampleRate: 48000, channels: 1, seconds: 3 });
    const rendered = await page.evaluate(async () => {
      const buffer = await window.__vipDiagnostics.mixer.renderMix();
      return Array.from(buffer.getChannelData(0), (sample) => Math.trunc(Math.max(-1, Math.min(1, sample)) * (sample < 0 ? 32768 : 32767)));
    });
    let maxDelta = 0;
    for (let i = 0; i < rendered.length; i++) maxDelta = Math.max(maxDelta, Math.abs(rendered[i] - bytes.readInt16LE(44 + i * 2)));
    assert(maxDelta <= 1, `WAV differs from rendered mix by ${maxDelta} PCM units`);
    check('Exported PCM matches Voice/Background/Output mix', { maxDelta });
    const provenanceCheck = await page.evaluate(() => {
      const btn = document.getElementById('downloadProvenanceBtn');
      const rec = window.__vipDiagnostics?.lastProvenance;
      return {
        btnVisible: Boolean(btn && !btn.hidden && !btn.disabled),
        schema: rec?.schema || null,
        hasSourceHash: /^[0-9a-f]{64}$/.test(rec?.source?.sha256 || ''),
        hasOutputHash: /^[0-9a-f]{64}$/.test(rec?.export?.output?.sha256 || ''),
      };
    });
    assert.equal(provenanceCheck.btnVisible, true);
    assert.equal(provenanceCheck.schema, 'vip-provenance');
    assert.equal(provenanceCheck.hasSourceHash, true);
    assert.equal(provenanceCheck.hasOutputHash, true);
    check('Provenance sidecar ready after primary WAV export', provenanceCheck);
    await context.setOffline(true);
    await page.selectOption('#modelSelect', 'rnnoise');
    await page.waitForFunction(() => document.querySelector('#quickCleanPreflight').textContent.includes('Offline:'));
    check('Offline preflight explains model-cache requirement', await page.locator('#quickCleanPreflight').innerText());
    await context.setOffline(false);
    // An uncached different chain permits immediate cancellation and a real retry.
    await page.selectOption('#modelSelect', 'max_isolation');
    await page.waitForFunction(() => !document.querySelector('#processBtn').disabled);
    await page.locator('#processBtn').click();
    await page.locator('#cancelProcessBtn').click();
    await page.waitForFunction(() => !document.querySelector('#processBtn').disabled);
    check('Cancellation restores actionable state', await page.locator('#quickCleanStatus').innerText());
    await page.locator('#processBtn').click();
    await page.waitForFunction(() => ['processed', 'error'].includes(document.querySelector('#uploadPanel').dataset.state), null, { timeout: 180000 });
    assert.equal(await page.locator('#uploadPanel').getAttribute('data-state'), 'processed', await page.locator('#quickCleanStatus').innerText());
    check('Retry completes maximum-isolation chain', true);
    // VIP-005 EnhanceGuard: the 0 dB SNR hum fixture triggers conservative
    // fallback to Clean Speech on first selection; a second explicit selection
    // honors the informed user override and runs composite DeepFilterNet3.
    await page.selectOption('#modelSelect', 'enhance_speech');
    const guardFallback = await page.locator('#modelSelect').inputValue();
    assert.equal(guardFallback, 'bsrnn_vocals', 'EnhanceGuard must fall back to Clean Speech on 0 dB SNR hum fixture');
    check('EnhanceGuard blocks unguarded Enhance Speech on low-SNR fixture', { fallback: guardFallback });
    await page.selectOption('#modelSelect', 'enhance_speech');
    assert.equal(await page.locator('#modelSelect').inputValue(), 'enhance_speech');
    await page.waitForFunction(() => !document.querySelector('#processBtn').disabled);
    await page.locator('#processBtn').click();
    await page.waitForFunction(() => ['processed', 'error'].includes(document.querySelector('#uploadPanel').dataset.state), null, { timeout: 180000 });
    assert.equal(await page.locator('#uploadPanel').getAttribute('data-state'), 'processed', await page.locator('#quickCleanStatus').innerText());
    const enhance = await page.evaluate(() => window.__quickCleanMessages.filter((msg) => msg.type === 'process').at(-1));
    assert.deepEqual(enhance.modelIds, ['deepfilternet3']);
    check('Enhance Speech (DeepFilterNet3) completes in the browser after explicit override', enhance);
    await page.screenshot({ path: path.join(output, 'landing-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    const offenders = overflow <= 1 ? [] : await page.evaluate(() => [...document.querySelectorAll('body *')]
      .filter((el) => {
        if (!el.getClientRects().length) return false;
        const r = el.getBoundingClientRect();
        const sticksOut = r.right > innerWidth + 1 || r.left < -1
          || (getComputedStyle(el).overflowX === 'visible' && el.scrollWidth > el.clientWidth + 1);
        if (!sticksOut) return false;
        for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
          if (getComputedStyle(a).overflowX !== 'visible') return false;
        }
        return true;
      })
      .slice(0, 8)
      .map((el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}.${[...el.classList].join('.')} right=${Math.round(el.getBoundingClientRect().right)}`));
    assert(overflow <= 1, `Mobile horizontal overflow: ${overflow}px ${offenders.join(' | ')}`);
    await page.screenshot({ path: path.join(output, 'landing-mobile.png'), fullPage: true });
    check('Narrow mobile reflow with reduced motion', { width: 390, overflow });
    assert.equal(report.requests.filter((req) => ['POST', 'PUT', 'PATCH'].includes(req.method)).length, 0);
    check('No outbound writes during local import/process/review/export', true);
    const landingErrors = [...report.errors];
    assert.deepEqual(landingErrors, []);
    check('Landing has no uncaught page errors', landingErrors);
    await page.goto(`${base}/app/`);
    await page.waitForTimeout(1500);
    assert.equal(await page.locator('#processBtn').count(), 1);
    await page.screenshot({ path: path.join(output, 'engineer-mobile.png'), fullPage: true });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.screenshot({ path: path.join(output, 'engineer-desktop.png'), fullPage: true });
    check('Engineer shell still loads at both viewport sizes', { processButtons: 1, newPageErrors: report.errors.slice(landingErrors.length) });
  } catch (err) {
    report.checks.push({ status: 'FAIL', name: 'Browser workflow', evidence: err.stack });
    console.error(err);
    await page.screenshot({ path: path.join(output, 'failure.png'), fullPage: true }).catch(() => {});
    process.exitCode = 1;
  } finally {
    fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(report, null, 2));
    await browser.close();
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
