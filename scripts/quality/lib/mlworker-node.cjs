'use strict';
/**
 * Runs the production MLWorker.js source in a Node vm sandbox with the real
 * vendored onnxruntime-web (WASM, single thread) and the shipped ONNX models.
 *
 * Nothing in the worker is reimplemented here: the sandbox only supplies the
 * browser globals the classic worker expects (importScripts, fetch, self).
 * Model bytes are served from public/app/models and still pass the worker's
 * own SHA-256 check against ModelManifest.js.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { webcrypto } = require('crypto');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '../../..');

async function loadManifest() {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src/core/ModelManifest.js')).href);
  const m = mod.MODEL_MANIFEST || mod.default || mod;
  return Object.values(m).filter((e) => e && typeof e === 'object' && e.id);
}

function createSandbox(ort) {
  const listeners = new Set();
  const self = {
    navigator: { hardwareConcurrency: 1, userAgent: 'node-quality-harness X11' },
    crossOriginIsolated: false, // forces ort numThreads = 1 → deterministic
    crypto: webcrypto,
    postMessage(msg) {
      for (const fn of listeners) fn(msg);
    },
  };
  // init writes wasmPaths='/lib/' for the browser; keep Node's own resolution.
  const wasmEnv = ort.env.wasm;
  const ortProxy = new Proxy(ort, {
    get(target, key) {
      if (key === 'env') {
        return new Proxy(target.env, {
          get(t, k) {
            if (k === 'wasm') {
              return new Proxy(wasmEnv, {
                set(w, prop, value) {
                  if (prop === 'wasmPaths') return true;
                  w[prop] = value;
                  return true;
                },
              });
            }
            return t[k];
          },
        });
      }
      return target[key];
    },
  });
  const sandbox = {
    self,
    ort: ortProxy,
    console: { log() {}, info() {}, warn() {}, error: console.error, debug() {} },
    crypto: webcrypto,
    performance,
    setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask,
    Promise, Error, TypeError, Object, Array, Set, Map, WeakMap, Symbol, Math, Number, String, Boolean, JSON, Date, Proxy, Reflect,
    ArrayBuffer, SharedArrayBuffer: undefined, Atomics: undefined, DataView,
    Float32Array, Float64Array, Uint8Array, Int16Array, Uint16Array, Int32Array, Uint32Array, BigInt64Array,
    TextEncoder, TextDecoder,
    async fetch(url) {
      const rel = String(url).replace(/^\//, '');
      const file = path.join(ROOT, 'public', rel);
      if (!fs.existsSync(file)) return { ok: false, status: 404 };
      const buf = fs.readFileSync(file);
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
    importScripts(...urls) {
      for (const u of urls) {
        if (/ort(\.min)?\.js$/.test(u)) continue; // real ort injected above
        const file = path.join(ROOT, String(u).replace(/^\//, ''));
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
      }
    },
  };
  return { sandbox, self, listeners };
}

/**
 * @returns {Promise<{ separate: Function, backend: string, manifest: object[], batchFramesFor: Function }>}
 */
async function createMlWorker({ patchSource } = {}) {
  const ort = require(path.join(ROOT, 'node_modules/onnxruntime-web'));
  ort.env.wasm.numThreads = 1;
  const manifest = await loadManifest();
  const { sandbox, self, listeners } = createSandbox(ort);
  vm.createContext(sandbox);
  const src = path.join(ROOT, 'src/workers/MLWorker.js');
  let code = fs.readFileSync(src, 'utf8');
  if (patchSource) code = patchSource(code);
  vm.runInContext(code, sandbox, { filename: src });

  const waitFor = (pred) => new Promise((resolve) => {
    const fn = (m) => { if (pred(m)) { listeners.delete(fn); resolve(m); } };
    listeners.add(fn);
  });

  // ML-02: capture the latest attestation (emitted at init and on every
  // capability change) for tests and the self-test pin runner.
  let lastAttestation = null;
  listeners.add((m) => { if (m.type === 'model-attestation' && m.attestation) lastAttestation = m.attestation; });

  // Deferred VAD trim reports arrive after 'stems' (speed lane 7); record
  // them so tests can drain a request's report before reading inference
  // counters instead of racing the deferred Silero session runs.
  const vadTrimByRequest = new Map();
  listeners.add((m) => { if (m.type === 'vad-trim') vadTrimByRequest.set(m.requestId, m); });

  // The real host forwards the authoritative disabled-preset list and
  // canonical Standard config from PresetCalibration — the harness does
  // the same so the worker enforces the real values here too.
  const presetMod = await import(pathToFileURL(path.join(ROOT, 'src/core/PresetCalibration.js')).href);
  const disabledPresets = Object.keys(presetMod.PRESET_DISABLED || {});
  const standardConfig = {
    version: presetMod.STANDARD_CONFIG_VERSION,
    values: { ...(presetMod.STANDARD_WORKER_KEYS || {}) },
  };

  const ready = waitFor((m) => m.type === 'ready' || m.type === 'error');
  await self.onmessage({ data: { type: 'init', manifest, disabledPresets, standardConfig } });
  const first = await ready;
  if (first.type === 'error') throw new Error(`[quality] MLWorker init failed: ${first.message}`);
  const { backend } = first;

  let seq = 0;
  let lastRequestId = null;
  /**
   * Send the worker's cooperative cancel for the most recent separate()
   * call (VIP-029 stress testing). The worker unwinds at its next
   * cancellation point and the in-flight separate() rejects; later jobs
   * are unaffected (request-scoped cancellation).
   */
  function cancelLast() {
    if (lastRequestId == null) return;
    void self.onmessage({ data: { type: 'cancel', requestId: lastRequestId } });
  }
  /**
   * @param {Float32Array[]} channelData
   * @param {{ modelIds?: string[], processingConfig?: object, sampleRate?: number }} opts
   */
  async function separate(channelData, opts = {}) {
    const requestId = `q-${++seq}`;
    lastRequestId = requestId;
    // 'cancelled' must settle the promise too: the worker posts it (not
    // 'error') when a running request unwinds at a cancellation point.
    // Without this, a cancelled separate() hangs forever.
    const done = waitFor((m) => m.requestId === requestId && (m.type === 'stems' || m.type === 'error' || m.type === 'cancelled'));
    const t0 = performance.now();
    // Copy: the real host transfers, the harness keeps the reference intact.
    void self.onmessage({ data: {
      type: 'process',
      requestId,
      modelIds: opts.modelIds || ['bsrnn_vocals'],
      channelData: channelData.map((c) => new Float32Array(c)),
      sampleRate: opts.sampleRate || 48000,
      processingConfig: opts.processingConfig || null,
      route: opts.route || null,
    } });
    const msg = await done;
    if (msg.type === 'error') throw new Error(msg.message);
    if (msg.type === 'cancelled') throw new Error(`[VIP][MLWorker] request ${requestId} cancelled`);
    return { ...msg, elapsedMs: performance.now() - t0 };
  }

  return { separate, cancelLast, backend, manifest, batchFramesFor, send, on, selfTest, counters, resetCounters, getLastAttestation, waitForVadTrim };

  /**
   * Resolve with the deferred 'vad-trim' message for a separate() result
   * (or requestId), waiting for it if it has not landed yet. Rejects if
   * the stems message carried no deferred report to drain.
   */
  async function waitForVadTrim(resultOrRequestId) {
    const requestId = typeof resultOrRequestId === 'string'
      ? resultOrRequestId
      : resultOrRequestId?.requestId;
    if (requestId == null) throw new Error('[quality] waitForVadTrim needs a separate() result or requestId');
    if (vadTrimByRequest.has(requestId)) return vadTrimByRequest.get(requestId);
    if (typeof resultOrRequestId === 'object' && resultOrRequestId?.vadTrim?.deferred !== true) {
      throw new Error(`[quality] request ${requestId} has no deferred VAD report to drain`);
    }
    return waitFor((m) => m.type === 'vad-trim' && m.requestId === requestId);
  }

  /**
   * The worker's own effective batch size for a model, in frames — the
   * single source of truth for batch-boundary tests. Calls the real
   * effectiveBatchFrames inside the worker's vm context with the real
   * manifest entry and the real navigator, so a manifest or batching
   * change moves the answer instead of silently de-fanging a test that
   * assumed a batch size (PR #979 round 16, Issue A: the boundary
   * fixture hardcoded 192 while the real batch size was 384).
   * @param {string} modelId
   * @returns {number} frames per batch for the next separate() call
   */
  function batchFramesFor(modelId) {
    const entry = manifest.find((e) => e.id === modelId);
    if (!entry) throw new Error(`[quality] unknown model ${modelId}`);
    return vm.runInContext('effectiveBatchFrames', sandbox)(entry, modelId);
  }

  /**
   * Send a raw message to the worker (self-test / counters / attestation
   * queries and any other protocol message).
   * @param {object} msg
   */
  function send(msg) {
    void self.onmessage({ data: msg });
  }

  /**
   * Subscribe to worker messages. Returns an unsubscribe function.
   * @param {(msg: object) => void} fn
   */
  function on(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /** Latest 'model-attestation' received, or null before the first one. */
  function getLastAttestation() {
    return lastAttestation;
  }

  /**
   * Run the worker's in-worker self-test for one model.
   * @param {string} modelId
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<object>} the 'self-test-result' message
   */
  async function selfTest(modelId, { force = false } = {}) {
    const requestId = `st-${++seq}`;
    const done = waitFor((m) => m.requestId === requestId && m.type === 'self-test-result');
    void self.onmessage({ data: { type: 'self-test', requestId, modelId, force } });
    return done;
  }

  /**
   * Query the DSP-03 inference counters.
   * @returns {Promise<{ sessionRuns: number, bySessionKey: object, startedAt: number }>}
   */
  async function counters() {
    const requestId = `c-${++seq}`;
    const done = waitFor((m) => m.requestId === requestId && m.type === 'counters');
    void self.onmessage({ data: { type: 'counters', requestId } });
    return done;
  }

  /** Reset the DSP-03 inference counters and return the (zeroed) counts. */
  async function resetCounters() {
    const requestId = `c-${++seq}`;
    const done = waitFor((m) => m.requestId === requestId && m.type === 'counters');
    void self.onmessage({ data: { type: 'reset-counters', requestId } });
    return done;
  }
}

module.exports = { createMlWorker, ROOT };
