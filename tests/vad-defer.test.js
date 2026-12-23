/**
 * Speed lane 7 (Dec 23 2026): Silero VAD trim report is deferred off the
 * stem-delivery critical path.
 *
 * The report is post-separation metadata only (stems are never trimmed or
 * gated by it), so the worker posts 'stems' first with a deferred
 * placeholder and the exact same report afterwards as 'vad-trim'.
 * StemSeparation resolves on stems and delivers the report via
 * out.vadTrim + options.onVadTrim.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('MLWorker deferred VAD wiring', () => {
  const w = read('src/workers/MLWorker.js');

  test('processRequest no longer awaits the VAD report before stems', () => {
    expect(w).not.toContain('vadTrimReport = await runVadTrimReport');
    expect(w).toContain('scheduleDeferredVadTrim(vadDeferredPcm, sampleRate, requestId)');
  });

  test('stems carry a deferred placeholder; report follows as vad-trim', () => {
    expect(w).toContain('vadTrim: vadTrimReport');
    expect(w).toContain('deferred: true');
    expect(w).toContain("self.postMessage({ type: 'vad-trim', requestId, vadTrim: report })");
  });

  test('clean channel 0 is copied before the stems transfer detaches it', () => {
    const copyAt = w.indexOf('vadDeferredPcm = vadEntry');
    const stemsAt = w.indexOf('vadTrim: vadTrimReport');
    const scheduleAt = w.indexOf('scheduleDeferredVadTrim(vadDeferredPcm');
    expect(copyAt).toBeGreaterThan(-1);
    expect(w.slice(copyAt, copyAt + 120)).toContain('clean[0].slice()');
    expect(stemsAt).toBeGreaterThan(copyAt);
    expect(scheduleAt).toBeGreaterThan(stemsAt);
  });

  test('deferred job stays on the serialized process chain', () => {
    const fn = w.slice(w.indexOf('function scheduleDeferredVadTrim'));
    expect(fn.slice(0, 600)).toContain('_processChain.then');
    expect(fn.slice(0, 900)).toContain('_processChain = job.catch');
  });

  test('a new queued job preempts the deferred report (no silent stall queue)', () => {
    expect(w).toContain('function preemptDeferredVadTrim()');
    const enqueue = w.slice(w.indexOf('function enqueueRequest'));
    expect(enqueue.slice(0, 300)).toContain('preemptDeferredVadTrim();');
  });

  test('VAD-unavailable keeps the synchronous applied:false report', () => {
    expect(w).toContain("vadTrimReport = vadDeferredPcm");
    expect(w).toContain("{ applied: false, reason: 'VAD unavailable', segments: [] }");
  });
});

describe('StemSeparation deferred VAD delivery', () => {
  let StemSeparation;

  beforeAll(async () => {
    StemSeparation = await import('../src/pipeline/StemSeparation.js');
  });

  let workers;
  function createWorker() {
    const listeners = new Map();
    return {
      postMessage: jest.fn(),
      terminate: jest.fn(),
      addEventListener: jest.fn((type, listener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
      }),
      removeEventListener: jest.fn((type, listener) => listeners.get(type)?.delete(listener)),
      dispatch(type, event = {}) {
        for (const listener of [...(listeners.get(type) || [])]) listener(event);
      },
      listenerCount(type) {
        return listeners.get(type)?.size || 0;
      },
    };
  }

  beforeEach(() => {
    workers = [];
    global.Worker = jest.fn(() => {
      const worker = createWorker();
      workers.push(worker);
      return worker;
    });
    StemSeparation.clearStemCache();
    StemSeparation.resetStemSeparation();
  });

  afterEach(() => {
    StemSeparation.resetStemSeparation();
    delete global.Worker;
  });

  async function startSeparation(options = {}) {
    const ready = StemSeparation.default.ensureReady();
    const worker = workers.at(-1);
    worker.dispatch('message', { data: { type: 'ready', backend: 'wasm' } });
    await ready;
    const input = [Float32Array.from({ length: 4800 }, (_, i) => 0.1 * Math.sin(i / 10))];
    const promise = StemSeparation.separateStems(input, 48000, {
      skipCache: true,
      routeMode: 'speech',
      gtcrnOptIn: false,
      ...options,
    });
    // Wait for the process post to learn the requestId.
    let requestId = null;
    for (let attempt = 0; attempt < 100 && requestId == null; attempt++) {
      const call = worker.postMessage.mock.calls.find(([m]) => m.type === 'process');
      if (call) requestId = call[0].requestId;
      else await Promise.resolve();
    }
    if (requestId == null) throw new Error('Worker never received process');
    return { worker, promise, requestId };
  }

  function dispatchStems(worker, requestId, vadTrim) {
    worker.dispatch('message', {
      data: {
        type: 'stems',
        requestId,
        clean: [new Float32Array(4800).fill(0.05)],
        noise: [new Float32Array(4800).fill(0.01)],
        sampleRate: 48000,
        numberOfChannels: 1,
        numberOfFrames: 4800,
        passthrough: false,
        vadTrim,
      },
    });
  }

  test('resolves on stems with placeholder, then onVadTrim delivers the report', async () => {
    const onVadTrim = jest.fn();
    const { worker, promise, requestId } = await startSeparation({ onVadTrim });
    dispatchStems(worker, requestId, {
      applied: false, deferred: true, reason: 'deferred', segments: [],
    });
    const out = await promise;
    expect(out.vadTrim.deferred).toBe(true);
    expect(onVadTrim).not.toHaveBeenCalled();

    const report = { applied: true, source: 'silero', segments: [{ startSec: 0.1, endSec: 0.9 }] };
    // A stale requestId must not deliver.
    worker.dispatch('message', { data: { type: 'vad-trim', requestId: requestId + 999, vadTrim: report } });
    expect(onVadTrim).not.toHaveBeenCalled();
    expect(out.vadTrim.deferred).toBe(true);

    worker.dispatch('message', { data: { type: 'vad-trim', requestId, vadTrim: report } });
    expect(out.vadTrim).toEqual(report);
    expect(onVadTrim).toHaveBeenCalledTimes(1);
    expect(onVadTrim).toHaveBeenCalledWith(report, out);
  });

  test('non-deferred vadTrim passes through with no watcher left behind', async () => {
    const onVadTrim = jest.fn();
    const { worker, promise, requestId } = await startSeparation({ onVadTrim });
    const before = worker.listenerCount('message');
    dispatchStems(worker, requestId, { applied: false, reason: 'VAD unavailable', segments: [] });
    const out = await promise;
    expect(out.vadTrim).toEqual({ applied: false, reason: 'VAD unavailable', segments: [] });
    expect(worker.listenerCount('message')).toBeLessThan(before);
    worker.dispatch('message', { data: { type: 'vad-trim', requestId, vadTrim: { applied: true, segments: [] } } });
    expect(onVadTrim).not.toHaveBeenCalled();
  });

  test('worker recycle supersedes a pending deferred watcher', async () => {
    const onVadTrim = jest.fn();
    const { worker, promise, requestId } = await startSeparation({ onVadTrim });
    dispatchStems(worker, requestId, {
      applied: false, deferred: true, reason: 'deferred', segments: [],
    });
    const out = await promise;
    StemSeparation.resetStemSeparation();
    worker.dispatch('message', {
      data: { type: 'vad-trim', requestId, vadTrim: { applied: true, source: 'silero', segments: [] } },
    });
    expect(onVadTrim).not.toHaveBeenCalled();
    expect(out.vadTrim.deferred).toBe(true);
  });
});
