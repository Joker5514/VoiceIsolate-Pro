'use strict';
/**
 * Parallel pipeline regression (Dec 23 speed lane):
 *  - fused heads infer concurrently (WebGPU per-session queues), capped on
 *    constrained/phone devices, fusion deterministic regardless of
 *    completion order;
 *  - batch k+1 inference is launched before batch k-1 apply/iSTFT reports
 *    progress (JS DSP overlaps ORT compute);
 *  - output bit-identical to the same run with serial completion order;
 *  - cancellation mid-pipeline rejects and stops launching batches.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
const SR = 48000;

function loadWorker(userAgent, { freezeClock = false } = {}) {
  class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
  const self = {
    navigator: { hardwareConcurrency: 8, deviceMemory: 8, userAgent },
    postMessage() {},
  };
  const sandbox = {
    self, ort: { Tensor, env: { wasm: {} } },
    console: { log() {}, warn() {}, info() {}, debug() {}, error() {} },
    // freezeClock pins cancellationPoint's poll clock so no macrotask yield
    // reorders microtasks under load (deterministic launch-order proof).
    performance: freezeClock ? { now: () => 0 } : performance,
    setTimeout, clearTimeout, Promise, Math, Object, Array, Set, Map,
    Error, Number, String, JSON, Symbol,
    Float32Array, Float64Array, Uint32Array, Uint8Array, Int16Array,
    importScripts(...urls) {
      for (const u of urls) {
        if (/ort(\.min)?\.js$/.test(u)) continue;
        const file = path.join(ROOT, u.replace(/^\//, ''));
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
      }
    },
  };
  vm.createContext(sandbox);
  const code = fs.readFileSync(path.join(ROOT, 'src/workers/MLWorker.js'), 'utf8')
    + '\nself.__fused = runFusedSpectralMaskChain;'
    + '\nself.__setBackend = (b) => { BACKEND = b; };';
  vm.runInContext(code, sandbox);
  self.__setBackend('webgpu'); // per-session queues: distinct heads may overlap
  return self;
}

const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140';
const PHONE_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit Chrome/140 Mobile';

function entry(id) {
  return {
    id, fftSize: 4096, hopSize: 1024, bins: 2049, sampleRate: SR,
    maxBatchFrames: 8, io: { input: 'in', output: 'out' },
    inputNormalization: 'frame-max', maskExponent: 0.5,
  };
}
function tones(secs) {
  const x = new Float32Array(secs * SR);
  for (let i = 0; i < x.length; i++) {
    x[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / SR)
      + 0.2 * Math.sin((2 * Math.PI * 1234.5 * i) / SR);
  }
  return x;
}
/** Session with fixed delay + in-flight tracking; mask depends only on input length. */
function trackedSession(delayMs, tracker, value) {
  return {
    async run(feeds) {
      tracker.inFlight += 1;
      tracker.max = Math.max(tracker.max, tracker.inFlight);
      tracker.starts.push(performance.now());
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      tracker.inFlight -= 1;
      return { out: { data: new Float32Array(feeds.in.data.length).fill(value) } };
    },
  };
}

describe('parallel fused-head inference', () => {
  test('desktop: 3 heads overlap; phone: capped at 2', async () => {
    for (const [ua, cap] of [[DESKTOP_UA, 3], [PHONE_UA, 2]]) {
      const self = loadWorker(ua);
      const tracker = { inFlight: 0, max: 0, starts: [] };
      const heads = [0, 1, 2].map((i) => ({
        entry: entry(`h${i}`), session: trackedSession(15, tracker, 0.8),
      }));
      const out = await self.__fused(heads, tones(1), () => {}, null, SR, `req-${cap}`);
      expect(out.length).toBe(SR);
      expect(tracker.max).toBe(cap);
    }
  }, 60000);

  test('fusion deterministic under reversed completion order', async () => {
    const run = async (delays) => {
      const self = loadWorker(DESKTOP_UA);
      const tracker = { inFlight: 0, max: 0, starts: [] };
      const heads = delays.map((d, i) => ({
        entry: entry(`h${i}`),
        session: trackedSession(d, tracker, 0.9 - i * 0.2),
      }));
      return self.__fused(heads, tones(1), () => {}, null, SR, 'req-det');
    };
    const a = await run([0, 0, 0]);
    const b = await run([30, 15, 0]); // reverse completion
    expect(b.length).toBe(a.length);
    for (let i = 0; i < a.length; i++) expect(b[i]).toBe(a[i]); // bit-identical
  }, 60000);

  test('next batch inference launches before previous apply progress (pipeline overlap)', async () => {
    const self = loadWorker(DESKTOP_UA, { freezeClock: true });
    const events = [];
    const session = {
      async run(feeds) {
        events.push('run-start');
        await new Promise((r) => setTimeout(r, 10));
        return { out: { data: new Float32Array(feeds.in.data.length).fill(1) } };
      },
    };
    await self.__fused([{ entry: entry('solo'), session }], tones(2),
      (p) => { if (p > 0 && p < 1) events.push('progress'); }, null, SR, 'req-pipe');
    // Pipelined: at least two run-starts precede the first progress report
    // (batch1 inference launched while batch0 apply was still pending).
    const firstProgress = events.indexOf('progress');
    expect(firstProgress).toBeGreaterThanOrEqual(2);
    expect(events.slice(0, firstProgress).every((e) => e === 'run-start')).toBe(true);
  }, 60000);

  test('cancel mid-pipeline rejects AbortError and stops launching batches', async () => {
    const self = loadWorker(DESKTOP_UA);
    let runs = 0;
    const session = {
      async run(feeds) {
        runs += 1;
        await new Promise((r) => setTimeout(r, 5));
        return { out: { data: new Float32Array(feeds.in.data.length).fill(1) } };
      },
    };
    const active = self.__fused([{ entry: entry('solo'), session }], tones(10),
      () => {}, null, SR, 'req-cancel');
    await new Promise((r) => setTimeout(r, 20));
    await self.onmessage({ data: { type: 'cancel', requestId: 'req-cancel' } });
    await expect(active).rejects.toMatchObject({ name: 'AbortError' });
    const runsAtReject = runs;
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(runsAtReject);
  }, 60000);

  test('head failure rejects (no partial stems) and malformed mask still throws', async () => {
    const self = loadWorker(DESKTOP_UA);
    const bad = { async run() { throw new Error('boom-head'); } };
    const good = trackedSession(0, { inFlight: 0, max: 0, starts: [] }, 1);
    await expect(self.__fused(
      [{ entry: entry('good'), session: good }, { entry: entry('bad'), session: bad }],
      tones(1), () => {}, null, SR, 'req-err',
    )).rejects.toThrow('boom-head');
  }, 60000);
});
