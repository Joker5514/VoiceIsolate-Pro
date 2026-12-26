'use strict';
/**
 * Playwright smoke for processed-video export (Dec 26 pipeline lane).
 *
 * The 8% stall had no browser E2E: a fresh AudioContext's resume() could
 * pend forever after the render, freezing progress with no error. This
 * smoke generates a real small video in-page (canvas captureStream +
 * MediaRecorder), remuxes a processed sine buffer onto it through the
 * production module, and asserts progress passes 12% (recording), the
 * granular 9/10/11% steps fire, a non-empty blob comes back, and the
 * blob actually downloads. Self-hosts a static server for /src only.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { launchChromium } = require('./lib/launch-chromium.cjs');

const ROOT = path.join(__dirname, '..');
const MIME = { '.js': 'text/javascript', '.html': 'text/html', '.json': 'application/json' };

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>video-export smoke</title><body></body>');
      return;
    }
    if (!url.pathname.startsWith('/src/')) {
      res.writeHead(404); res.end('not found'); return;
    }
    const file = path.join(ROOT, url.pathname);
    if (!file.startsWith(path.join(ROOT, 'src')) || !fs.existsSync(file)) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

(async () => {
  const { server, base } = await startServer();
  let browser = null;
  try {
    browser = await launchChromium({
      headless: true,
      args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
    });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    const pageErrors = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    await page.goto(base);

    const result = await page.evaluate(async () => {
      // 1) Real source video: animated canvas recorded for ~1.2 s.
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 240;
      const ctx2d = canvas.getContext('2d');
      let frame = 0;
      const draw = () => {
        ctx2d.fillStyle = frame % 2 ? '#123' : '#321';
        ctx2d.fillRect(0, 0, 320, 240);
        frame += 1;
      };
      draw();
      const drawTimer = setInterval(draw, 50);
      const stream = canvas.captureStream(20);
      const mime = ['video/webm;codecs=vp8', 'video/webm', 'video/mp4']
        .find((m) => window.MediaRecorder?.isTypeSupported(m));
      if (!mime) throw new Error('no MediaRecorder mime supported');
      const chunks = [];
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      recorder.ondataavailable = (ev) => { if (ev.data.size) chunks.push(ev.data); };
      const stopped = new Promise((resolve) => { recorder.onstop = resolve; });
      recorder.start(100);
      await new Promise((resolve) => { setTimeout(resolve, 1200); });
      recorder.stop();
      await stopped;
      clearInterval(drawTimer);
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';
      const source = new File(chunks, `smoke-source.${ext}`, { type: mime.split(';')[0] });
      if (!source.size) throw new Error('generated source video is empty');

      // 2) Processed audio: 1 s stereo sine in an OfflineAudioContext buffer.
      const sr = 48000;
      const offline = new OfflineAudioContext(2, sr, sr);
      const buffer = offline.createBuffer(2, sr, sr);
      for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < sr; i++) data[i] = 0.2 * Math.sin((i * 2 * Math.PI * 440) / sr);
      }

      // 3) Production remux, reusing a running app context like the callers.
      const mod = await import('/src/pipeline/video-export.js');
      const appCtx = new AudioContext({ sampleRate: sr });
      await mod.resumeAudioContextWithTimeout(appCtx, 3000);
      const progress = [];
      const out = await mod.exportVideoWithProcessedAudio(source, buffer, {
        audioContext: appCtx,
        onProgress: (pct, stage) => progress.push({ pct, stage }),
      });
      window.__smokeOut = out;
      window.__smokeMod = mod;
      return {
        sourceSize: source.size,
        sourceMime: source.type,
        blobSize: out.blob.size,
        blobType: out.blob.type,
        filename: out.filename,
        progress,
        appCtxState: appCtx.state,
      };
    });

    assert(result.sourceSize > 0, 'source video generated');
    assert(result.blobSize > 0, `export blob non-empty (${result.blobSize} bytes)`);
    const pcts = result.progress.map((p) => p.pct);
    for (const step of [8, 9, 10, 11, 12]) {
      assert(pcts.includes(step), `progress includes ${step}% (saw ${pcts.join(',')})`);
    }
    assert(Math.max(...pcts) > 12, `progress passes 12% (max ${Math.max(...pcts)})`);
    assert.equal(result.appCtxState, 'running', 'borrowed app context left running (not closed)');

    // 4) The blob actually downloads through the production trigger.
    const downloadPromise = page.waitForEvent('download', { timeout: 15000 });
    await page.evaluate(() => {
      window.__smokeMod.triggerBlobDownload(window.__smokeOut.blob, window.__smokeOut.filename);
    });
    const download = await downloadPromise;
    assert.equal(download.suggestedFilename(), result.filename);
    const downloadPath = await download.path();
    assert(downloadPath && fs.statSync(downloadPath).size > 0, 'downloaded file non-empty');
    assert.deepEqual(pageErrors, [], `no page errors: ${pageErrors.join('; ')}`);

    console.log(`PASS video-export smoke: source ${result.sourceSize}B ${result.sourceMime} -> `
      + `${result.filename} ${result.blobSize}B ${result.blobType}, progress ${pcts.join('>')}, download ok`);
  } finally {
    await browser?.close().catch(() => {});
    server.close();
  }
})().catch((err) => {
  console.error(`FAIL video-export smoke: ${err.stack || err}`);
  process.exit(1);
});
