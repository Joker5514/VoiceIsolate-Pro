/**
 * Speed lane (Dec 23): cache / lazy / session reuse, phone-browser first.
 *
 * Pins:
 *  - worker init is lazy: ensureReady() downloads/compiles NOTHING by itself
 *    (the old auto-warmup compiled the default chain even for a mobile
 *    byte-prefetch, defeating the mobile no-compile rule);
 *  - prefetchModels is bytes-only, deduped per worker, re-armed after a
 *    worker recycle, and refuses HTD/unknown ids before creating a worker;
 *  - MLWorker dedupes concurrent byte fetches (prefetch racing Process
 *    shares one download + SHA-256 verify) and its prefetch path never
 *    compiles a session and never touches HTD;
 *  - Engineer: mobile file-accept prefetches bytes on idle (Save-Data/2G
 *    skipped), Process starts warmup before decode so compile overlaps it,
 *    and no permanent warmup done-latch blocks re-warming a recycled worker;
 *  - Landing: import intent-loads only the selected chain, bytes-only on
 *    phones.
 * Quality/routing guard: none of this changes model selection, cache keys,
 * SHA pins, or fallback — separateStems still compiles lazily on demand.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const appJs = fs.readFileSync(path.join(ROOT, 'public/app/app.js'), 'utf8');
const landingJs = fs.readFileSync(path.join(ROOT, 'public/landing.js'), 'utf8');
const mlWorker = fs.readFileSync(path.join(ROOT, 'src/workers/MLWorker.js'), 'utf8');
const stemSep = fs.readFileSync(path.join(ROOT, 'src/pipeline/StemSeparation.js'), 'utf8');

let StemSeparation;

beforeAll(async () => {
  StemSeparation = await import('../src/pipeline/StemSeparation.js');
});

describe('StemSeparation lazy/prefetch behaviour', () => {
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

  async function readyOnNextWorker(pending) {
    const worker = workers.at(-1);
    worker.dispatch('message', { data: { type: 'ready', backend: 'wasm' } });
    await pending;
    return worker;
  }

  test('ensureReady alone posts no warmup/prefetch (lazy init)', async () => {
    const worker = await readyOnNextWorker(StemSeparation.default.ensureReady());
    const types = worker.postMessage.mock.calls.map(([m]) => m.type);
    expect(types).not.toContain('warmup');
    expect(types).not.toContain('prefetch');
  });

  test('prefetchModels posts bytes-only prefetch once and dedupes repeats', async () => {
    const first = StemSeparation.prefetchModels(['bsrnn_vocals']);
    const worker = await readyOnNextWorker(first);
    await expect(first).resolves.toMatchObject({ prefetched: ['bsrnn_vocals'] });

    await expect(StemSeparation.prefetchModels(['bsrnn_vocals']))
      .resolves.toMatchObject({ prefetched: [] });

    const prefetches = worker.postMessage.mock.calls.filter(([m]) => m.type === 'prefetch');
    expect(prefetches).toHaveLength(1);
    expect(prefetches[0][0].modelIds).toEqual(['bsrnn_vocals']);
    // Bytes-only: prefetch must never trigger a compile warmup.
    expect(worker.postMessage.mock.calls.map(([m]) => m.type)).not.toContain('warmup');
  });

  test('prefetch re-arms after worker recycle (sessions/bytes state is per worker)', async () => {
    const first = StemSeparation.prefetchModels(['bsrnn_vocals']);
    await readyOnNextWorker(first);
    StemSeparation.resetStemSeparation();

    const second = StemSeparation.prefetchModels(['bsrnn_vocals']);
    const replacement = await readyOnNextWorker(second);
    await expect(second).resolves.toMatchObject({ prefetched: ['bsrnn_vocals'] });
    expect(replacement.postMessage.mock.calls.filter(([m]) => m.type === 'prefetch'))
      .toHaveLength(1);
  });

  test('prefetch refuses HTD (opt-in) and unknown ids before creating a worker', async () => {
    await expect(StemSeparation.prefetchModels(['htd_11k']))
      .rejects.toThrow('Unknown or unsupported model ID');
    await expect(StemSeparation.prefetchModels(['not-in-manifest']))
      .rejects.toThrow('Unknown or unsupported model ID');
    expect(global.Worker).not.toHaveBeenCalled();
  });

  test('warmup still posts explicitly and only for the requested chain', async () => {
    const pending = StemSeparation.warmupModels(['rnnoise']);
    const worker = workers.at(-1);
    worker.dispatch('message', { data: { type: 'ready', backend: 'wasm' } });
    // Let warmupModels post after ensureReady resolves.
    await Promise.resolve();
    await Promise.resolve();
    const warmups = worker.postMessage.mock.calls.filter(([m]) => m.type === 'warmup');
    expect(warmups).toHaveLength(1);
    expect(warmups[0][0].modelIds).toEqual(['rnnoise']);
    worker.dispatch('message', { data: { type: 'warmed', modelIds: ['rnnoise'] } });
    await expect(pending).resolves.toMatchObject({ modelIds: ['rnnoise'] });
  });
});

describe('MLWorker byte cache / prefetch structure', () => {
  test('concurrent byte fetches share one in-flight download+verify', () => {
    expect(mlWorker).toContain('_fetchInflight');
    expect(mlWorker).toMatch(/if \(_fetchInflight\[cacheKey\]\) return _fetchInflight\[cacheKey\]/);
    // SHA pin verification is unchanged on both cache-hit and network paths.
    expect(mlWorker).toMatch(/await verifyIntegrity\(entry, cached\)/);
    expect(mlWorker).toMatch(/await verifyIntegrity\(entry, bytes, res\.headers/);
  });

  test('prefetch handler is bytes-only and excludes HTD', () => {
    expect(mlWorker).toContain("case 'prefetch':");
    const start = mlWorker.indexOf('async function prefetchModelBytes');
    const end = mlWorker.indexOf('async function resolveBackend');
    const body = mlWorker.slice(start, end);
    expect(body).toContain("strategy !== 'htd11k'");
    expect(body).toContain('fetchModelBytes(part)');
    expect(body).not.toContain('getSession');
    expect(body).not.toContain('InferenceSession.create');
  });

  test('session reuse is unchanged (cached + in-flight compile dedup)', () => {
    expect(mlWorker).toMatch(/if \(SESSIONS\[sessionKey\]\)/);
    expect(mlWorker).toMatch(/if \(_sessionInflight\[sessionKey\]\) return _sessionInflight\[sessionKey\]/);
  });
});

describe('Engineer phone intent wiring', () => {
  test('mobile file-accept prefetches bytes on idle instead of doing nothing', () => {
    expect(appJs).toMatch(/mobileSkipWarm \? this\._prefetchMLModels\(\) : this\._warmupMLModels\(\)/);
  });

  test('byte-prefetch respects Save-Data / 2G', () => {
    expect(appJs).toMatch(/conn\.saveData/);
    expect(appJs).toMatch(/slow-\)\?2g/);
  });

  test('Process starts warmup before decode so compile overlaps it', () => {
    const runPipeline = appJs.indexOf('async runPipeline(');
    const warmupAt = appJs.indexOf('void this._warmupMLModels()', runPipeline);
    const decodeAt = appJs.indexOf('await this.ensureDecoded(fileSeq)', runPipeline);
    expect(runPipeline).toBeGreaterThan(-1);
    expect(warmupAt).toBeGreaterThan(runPipeline);
    expect(decodeAt).toBeGreaterThan(warmupAt);
    // Cache-hit reprocess (retained stems, same file) skips the warmup.
    expect(appJs).toMatch(/_stemFileSeq !== fileSeq \|\| !this\._cleanStemChannels/);
  });

  test('no permanent warmup done-latch (recycled worker can re-warm)', () => {
    expect(appJs).not.toContain('_mlWarmupDone');
    expect(stemSep).toContain('_prefetchedModels.clear()');
    expect(stemSep).toContain('_warmedModels.clear()');
  });
});

describe('Landing phone intent wiring', () => {
  test('import intent-loads only the selected chain, bytes-only on mobile', () => {
    expect(landingJs).toContain('intentLoadSelectedModels()');
    expect(landingJs).toMatch(/const ids = landingModelIds\(\)/);
    expect(landingJs).toMatch(/void prefetchModels\(ids\)/);
    expect(landingJs).toMatch(/void warmupModels\(ids\)/);
    expect(landingJs).toMatch(/conn\.saveData/);
    // Intent load is kicked before decode, not after it.
    const intentAt = landingJs.indexOf('intentLoadSelectedModels();');
    const decodeAt = landingJs.indexOf('await ingestFile(file', intentAt);
    expect(intentAt).toBeGreaterThan(-1);
    expect(decodeAt).toBeGreaterThan(intentAt);
  });
});
