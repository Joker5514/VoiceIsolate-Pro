#!/usr/bin/env node
'use strict';

/**
 * D4 Firefox / WebKit / Chromium capability probe.
 *
 * Measures rendered/runtime capability only: CSP headers, cross-origin
 * isolation, AudioWorklet addModule, ORT wasm MIME + compile, file-input
 * accept, WAV decode through the product path, and MLWorker init.
 *
 * This is not a Safari device run, not a listening test, and not a full
 * upload → Process → export journey. Linux Playwright WebKit may lack
 * WAV/MP3 codecs; that result is labeled unverified rather than treated
 * as a Safari product claim.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { launchChromium } = require('./lib/launch-chromium.cjs');

const ROOT = path.join(__dirname, '..');
const WAV_PATH = path.join(ROOT, 'tests', 'fixtures', 'test-tone.wav');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function waitForServer(base, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const ping = () => {
      http.get(`${base}/`, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve();
        else retry();
      }).on('error', retry);
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) reject(new Error('server did not start'));
      else setTimeout(ping, 250);
    };
    ping();
  });
}

async function loadPlaywright() {
  return import('playwright');
}

async function launchNamed(name, playwright) {
  if (name === 'chromium') {
    try {
      return await launchChromium({ headless: true });
    } catch (err) {
      const fallback = ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/local/bin/google-chrome']
        .find((candidate) => fs.existsSync(candidate));
      if (!fallback) throw err;
      return playwright.chromium.launch({
        headless: true,
        executablePath: fallback,
        args: ['--no-sandbox'],
      });
    }
  }
  if (name === 'firefox') return playwright.firefox.launch({ headless: true });
  if (name === 'webkit') return playwright.webkit.launch({ headless: true });
  throw new Error(`unknown browser ${name}`);
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer != null) clearTimeout(timer);
  });
}

function isLaunchFailure(error) {
  const message = String(error && error.message || error);
  return /browserType\.launch|Executable doesn't exist|Failed to launch|Host system is missing/i.test(message);
}

async function probeBrowser(name, browser, base, wavB64) {
  const page = await browser.newPage();
  const cspMessages = [];
  page.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|CSP/i.test(text)) cspMessages.push(text);
  });
  const landing = await page.goto(`${base}/`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  const headers = landing.headers();
  const basics = await page.evaluate(() => ({
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    sab: typeof SharedArrayBuffer === 'function',
    audioWorklet: typeof AudioWorkletNode === 'function',
    fileAccept: document.getElementById('fileInput')?.getAttribute('accept') || '',
    wavPlayable: document.createElement('audio').canPlayType('audio/wav'),
    mpegPlayable: document.createElement('audio').canPlayType('audio/mpeg'),
  }));

  const worklets = await withTimeout(page.evaluate(async () => {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const loads = [];
    for (const url of [
      '/src/workers/GateProcessor.js',
      '/src/workers/DeEsserProcessor.js',
      '/src/workers/TruePeakLimiterProcessor.js',
    ]) {
      try {
        await ctx.audioWorklet.addModule(url);
        loads.push({ url, ok: true });
      } catch (err) {
        loads.push({ url, ok: false, error: String(err && err.message || err) });
      }
    }
    const state = ctx.state;
    try { await ctx.close(); } catch { /* ignore */ }
    return { state, loads };
  }), 20000, `${name} worklets`);

  const wasm = await withTimeout(page.evaluate(async () => {
    const response = await fetch('/lib/ort-wasm-simd-threaded.wasm');
    const mime = response.headers.get('content-type');
    const streamedResponse = response.clone();
    const buf = await response.arrayBuffer();
    const compiled = await WebAssembly.compile(buf);
    let streamed = false;
    let streamError = null;
    try {
      const streaming = await WebAssembly.compileStreaming(streamedResponse);
      streamed = streaming instanceof WebAssembly.Module;
    } catch (err) {
      streamError = String(err && err.message || err);
    }
    return {
      status: response.status,
      mime,
      bytes: buf.byteLength,
      compiled: compiled instanceof WebAssembly.Module,
      streamed,
      streamError,
    };
  }), 30000, `${name} wasm`);

  const decode = await withTimeout(page.evaluate(async (b64) => {
    const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const blob = new Blob([raw], { type: 'audio/wav' });
    Object.defineProperty(blob, 'name', { value: 'test-tone.wav' });
    let native;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = new Ctx();
      const copy = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      const decoded = await ctx.decodeAudioData(copy);
      native = { ok: true, duration: decoded.duration };
      try { await ctx.close(); } catch { /* ignore */ }
    } catch (err) {
      native = { ok: false, error: String(err && err.message || err) };
    }
    try {
      const mod = await import('/src/pipeline/media-decode.js');
      const buffer = await mod.decodeBlobToAudioBuffer(blob, { decodeTimeoutMs: 20000 });
      return { ok: true, duration: buffer.duration, rate: buffer.sampleRate, native };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err), code: err && err.code || null, native };
    }
  }, wavB64), 25000, `${name} decode`);

  const mlWorker = await withTimeout(page.evaluate(async () => new Promise((resolve) => {
    const worker = new Worker('/src/workers/MLWorker.js');
    const timer = setTimeout(() => {
      worker.terminate();
      resolve({ ok: false, error: 'timeout' });
    }, 15000);
    worker.onerror = (ev) => {
      clearTimeout(timer);
      worker.terminate();
      resolve({ ok: false, error: ev.message || 'worker error' });
    };
    worker.onmessage = (ev) => {
      const msg = ev.data || {};
      if (msg.type === 'ready' || msg.type === 'error') {
        clearTimeout(timer);
        worker.terminate();
        resolve({ ok: msg.type === 'ready', msg });
      }
    };
    worker.postMessage({ type: 'init', manifest: [] });
  })), 20000, `${name} mlworker`);

  return {
    name,
    status: landing.status(),
    csp: headers['content-security-policy'] || '',
    coep: headers['cross-origin-embedder-policy'] || '',
    coop: headers['cross-origin-opener-policy'] || '',
    basics,
    worklets,
    wasm,
    decode,
    mlWorker,
    cspMessages,
  };
}

function assess(result) {
  const failures = [];
  const unverified = [];
  const check = (ok, msg) => { if (!ok) failures.push(`${result.name}: ${msg}`); };

  check(result.status === 200, `landing HTTP ${result.status}`);
  check(/wasm-unsafe-eval/.test(result.csp), 'CSP missing wasm-unsafe-eval');
  check(!/'unsafe-inline'/.test((result.csp.match(/script-src[^;]*/) || [''])[0]), 'script-src allows unsafe-inline');
  check(result.coep === 'require-corp', `COEP ${result.coep}`);
  check(result.coop === 'same-origin', `COOP ${result.coop}`);
  check(result.basics.crossOriginIsolated, 'crossOriginIsolated is false');
  check(result.basics.sab, 'SharedArrayBuffer missing');
  check(result.basics.audioWorklet, 'AudioWorkletNode missing');
  check(result.basics.fileAccept.includes('.wav') && result.basics.fileAccept.includes('audio/wav'), 'file input accept missing wav');
  check(result.cspMessages.length === 0, `CSP console messages: ${result.cspMessages.join(' | ')}`);
  check(result.worklets.loads.every((load) => load.ok), `worklet load failed ${JSON.stringify(result.worklets.loads)}`);
  check(result.wasm.status === 200, `wasm HTTP ${result.wasm.status}`);
  check(/application\/wasm/.test(result.wasm.mime || ''), `wasm MIME ${result.wasm.mime}`);
  check(result.wasm.compiled, 'wasm compile failed');
  check(result.wasm.streamed, `wasm compileStreaming failed ${result.wasm.streamError || ''}`);
  check(result.mlWorker.ok, `MLWorker init failed ${JSON.stringify(result.mlWorker)}`);

  const nativeDecodeFailed = result.decode?.native && result.decode.native.ok === false;
  const codecLikelyMissing = result.name === 'webkit' && !result.basics.wavPlayable && nativeDecodeFailed;
  if (codecLikelyMissing && !result.decode.ok) {
    unverified.push(`${result.name}: WAV decode unverified (decodeAudioData failed and canPlayType audio/wav is empty in this engine)`);
  } else {
    check(result.decode.ok, `product WAV decode failed ${JSON.stringify(result.decode)}`);
  }

  if (result.name !== 'chromium') {
    unverified.push(`${result.name}: full upload→Process→export journey, listening, and device Safari/Firefox UI unverified`);
  }
  return { failures, unverified };
}

async function main() {
  const playwright = await loadPlaywright();
  const wavB64 = fs.readFileSync(WAV_PATH).toString('base64');
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development' },
    stdio: 'ignore',
  });

  const allowMissing = process.argv.includes('--allow-missing-browsers');
  const report = { browsers: [], failures: [], unverified: [], skipped: [] };
  try {
    await waitForServer(base);
    for (const name of ['chromium', 'firefox', 'webkit']) {
      let browser = null;
      try {
        browser = await launchNamed(name, playwright);
      } catch (err) {
        const message = `${name}: launch unavailable: ${err && err.message || err}`;
        if (allowMissing && name !== 'chromium') report.skipped.push(message);
        else report.failures.push(message);
        console.log(`[browser-compat] ${message}`);
        continue;
      }
      try {
        const result = await probeBrowser(name, browser, base, wavB64);
        const judged = assess(result);
        report.browsers.push({ ...result, failures: judged.failures, unverified: judged.unverified });
        report.failures.push(...judged.failures);
        report.unverified.push(...judged.unverified);
        console.log(`[browser-compat] ${name}: ${judged.failures.length ? 'FAIL' : 'PASS'}`);
        for (const failure of judged.failures) console.log(`  ✗ ${failure}`);
        for (const note of judged.unverified) console.log(`  ? ${note}`);
      } catch (err) {
        const kind = isLaunchFailure(err) ? 'launch unavailable' : 'probe failed';
        const message = `${name}: ${kind}: ${err && err.message || err}`;
        if (kind === 'launch unavailable' && allowMissing && name !== 'chromium') report.skipped.push(message);
        else report.failures.push(message);
        console.log(`[browser-compat] ${message}`);
      } finally {
        try { await browser.close(); } catch { /* ignore */ }
      }
    }
  } finally {
    server.kill('SIGTERM');
  }

  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  if (report.failures.length) {
    console.error(`[browser-compat] FAILED (${report.failures.length})`);
    process.exit(1);
  }
  console.log('[browser-compat] capability probes passed; unverified notes stay labeled');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[browser-compat] ${err && err.stack || err}`);
    process.exit(1);
  });
}

module.exports = { assess, withTimeout, isLaunchFailure };
