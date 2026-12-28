'use strict';
/**
 * Dec 26 pipeline/export lane regressions:
 *  - video export frozen at 8% (unbounded AudioContext.resume, sync slice)
 *  - GTCRN stage spam / integer-only 92–99% with no cascade percent,
 *    landing log-only gtcrn handler
 *  - unbounded InferenceSession.create / session.run, load heartbeats
 *    masking the stall watchdog
 *  - queue abandonment running concurrent WASM runs on one session,
 *    fixed 180 s cap killing healthy long jobs
 *  - USM hard refuse past ~124 s with no split path
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let videoExport;
let usm;
let stemSeparation;

beforeAll(async () => {
  videoExport = await import('../src/pipeline/video-export.js');
  usm = await import('../src/core/UniversalSourceMatrix.js');
  stemSeparation = await import('../src/pipeline/StemSeparation.js');
});

describe('video export resume bound (8% stall)', () => {
  test('hung resume() rejects with the coded fallback error', async () => {
    const ctx = { state: 'suspended', resume: () => new Promise(() => {}) };
    await expect(videoExport.resumeAudioContextWithTimeout(ctx, 30))
      .rejects.toMatchObject({ code: 'VIDEO_EXPORT_AUDIO_RESUME_TIMEOUT' });
  });

  test('running context resolves without calling resume', async () => {
    const resume = jest.fn();
    await expect(videoExport.resumeAudioContextWithTimeout({ state: 'running', resume }, 30))
      .resolves.toBeUndefined();
    expect(resume).not.toHaveBeenCalled();
  });

  test('resume that settles still-suspended rejects; rejection propagates', async () => {
    await expect(videoExport.resumeAudioContextWithTimeout(
      { state: 'suspended', resume: async () => {} }, 1000,
    )).rejects.toMatchObject({ code: 'VIDEO_EXPORT_AUDIO_RESUME_TIMEOUT' });
    await expect(videoExport.resumeAudioContextWithTimeout(
      { state: 'suspended', resume: async () => { throw new Error('denied'); } }, 1000,
    )).rejects.toThrow('denied');
  });

  test('granular 9/10/11 progress and bounded resume are wired', () => {
    const src = read('src/pipeline/video-export.js');
    expect(src).toContain("onProgress(9, 'seeking')");
    expect(src).toContain("onProgress(10, 'capturing')");
    expect(src).toContain("onProgress(11, 'preparing-audio')");
    expect(src).toContain('resumeAudioContextWithTimeout(');
    expect(src).not.toMatch(/await audioCtx\.resume\(\)/);
    // Borrowed app context is never closed; owned close is bounded.
    expect(src).toContain('ownsAudioCtx');
  });

  test('both callers pass their running context; landing falls back to WAV', () => {
    expect(read('public/landing.js')).toContain('audioContext: mixer.ctx || null');
    expect(read('public/landing.js')).toContain('video export failed — falling back to WAV');
    expect(read('public/app/app.js')).toContain('audioContext: this.ctx || null');
  });
});

describe('chunked audio slice', () => {
  function fakeBuffer(channels, length, sr = 48000) {
    const data = Array.from({ length: channels }, (_, ch) => {
      const arr = new Float32Array(length);
      for (let i = 0; i < length; i++) arr[i] = ch * 1000 + i;
      return arr;
    });
    return {
      sampleRate: sr,
      length,
      duration: length / sr,
      numberOfChannels: channels,
      getChannelData: (ch) => data[ch],
    };
  }
  function fakeCtx() {
    return {
      createBuffer(channels, length, sr) {
        const data = Array.from({ length: channels }, () => new Float32Array(length));
        return {
          sampleRate: sr,
          length,
          numberOfChannels: channels,
          getChannelData: (ch) => data[ch],
          copyToChannel(src, ch, offset = 0) { data[ch].set(src, offset); },
        };
      },
    };
  }

  test('copies the exact window across chunk boundaries, reporting progress', async () => {
    const fractions = [];
    const out = await videoExport.sliceAudioBufferWindowChunked(
      fakeCtx(), fakeBuffer(2, 48000), 0.25, 0.75,
      { chunkSamples: 4096, onChunk: (f) => fractions.push(f) },
    );
    expect(out.length).toBe(24000);
    expect(out.getChannelData(0)[0]).toBe(12000);
    expect(out.getChannelData(1)[23999]).toBe(1000 + 35999);
    expect(fractions.length).toBeGreaterThan(1);
    expect(fractions.at(-1)).toBe(1);
  });

  test('abort mid-slice rejects as cancellation', async () => {
    const ctrl = new AbortController();
    const promise = videoExport.sliceAudioBufferWindowChunked(
      fakeCtx(), fakeBuffer(1, 48000 * 4), 0, 4,
      { chunkSamples: 1024, signal: ctrl.signal, onChunk: () => ctrl.abort() },
    );
    await expect(promise).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('download fallback link reachability', () => {
  afterEach(() => { delete global.document; });

  test('opens collapsed details ancestors, scrolls and focuses', () => {
    const details = { tagName: 'DETAILS', open: false, parentElement: null };
    const wrap = { hidden: true, parentElement: details };
    const link = {
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; },
      scrollIntoView: jest.fn(),
      focus: jest.fn(),
      textContent: '',
    };
    global.document = {
      getElementById: (id) => (id === 'procDownloadFallback' ? wrap : link),
    };
    const url = videoExport.offerDownloadLink(new Blob(['x']), 'out.wav');
    expect(url).toBeTruthy();
    expect(wrap.hidden).toBe(false);
    expect(details.open).toBe(true);
    expect(link.scrollIntoView).toHaveBeenCalled();
    expect(link.focus).toHaveBeenCalled();
    videoExport.offerDownloadLink(null);
  });
});

describe('GTCRN progress throttle/dedupe + cascade percent', () => {
  const worker = read('src/workers/MLWorker.js');

  test('postStage throttles same-phase movement and dedupes identical', () => {
    expect(worker).toContain('POST_STAGE_MIN_INTERVAL_MS = 500');
    expect(worker).toMatch(/last\.percent === percent && last\.label === label/);
    expect(worker).toMatch(/stage === 'gtcrn' && last\.phase === phase && percent < 99/);
    // Embedded percents in labels must not defeat the throttle.
    expect(worker).toContain("label.replace(/[\\d.]+%?/g, '#')");
  });

  test('cascade-local percent rides in label and field', () => {
    expect(worker).toContain('cascadePercent');
    expect(worker).toMatch(/\(\$\{cascadePercent\}%\)/);
  });

  test('landing gtcrn handler updates the UI, not just the log', () => {
    const landing = read('public/landing.js');
    expect(landing).toContain("msg.stage === 'gtcrn'");
    expect(landing).toMatch(/setProcStage\('separate', msg\.percent \?\? 92, msg\.label/);
  });
});

describe('InferenceSession create/run bounds + heartbeat masking', () => {
  const worker = read('src/workers/MLWorker.js');

  test('session.run is timeout-bounded at the single call site', () => {
    expect(worker).toContain('SESSION_RUN_TIMEOUT_MS = 60000');
    expect(worker).toContain('SESSION_RUN_TIMEOUT_SMALL_MS = 20000');
    expect(worker).toMatch(/withTimeout\(\s*\(async \(\) => \{\s*const result = await session\.run\(feeds\);/);
    expect((worker.match(/session\.run\(feeds\)/g) || [])).toHaveLength(1);
  });

  test('create is bounded per attempt and timeout falls back to WASM', () => {
    expect(worker).toMatch(/Compile \$\{entry\.id\} \(\$\{providers\[0\]\}\)/);
    expect(worker).toContain("err?.code !== 'VIP_TIMEOUT') throw err");
    expect(worker).toContain("'session-compile-timeout'");
    // Outer create bound must not pre-empt the per-attempt fallback.
    expect(worker).toContain('SESSION_CREATE_TOTAL_TIMEOUT_MS = SESSION_COMPILE_TIMEOUT_MS * 2 + 15000');
    // Late-materialising sessions are released, never published.
    expect(worker).toMatch(/late\?\.release\?\.\(\)/);
  });

  test('standalone create helpers are bounded too', () => {
    expect(read('src/core/GtcrnEnhancer.js')).toContain('InferenceSession.create timed out');
    expect(read('src/core/SileroVadTrim.js')).toContain('InferenceSession.create timed out');
    expect(read('src/core/Htd11kModelLoader.js')).toContain('InferenceSession.create (${providers[0]}) timed out');
    // Generated wrappers carry the core change.
    expect(read('src/workers/GtcrnEnhancer.js')).toContain('InferenceSession.create timed out');
    expect(read('src/workers/SileroVadTrim.js')).toContain('InferenceSession.create timed out');
  });

  test('StemSeparation heartbeat credit is capped at landing parity', () => {
    const src = read('src/pipeline/StemSeparation.js');
    expect(src).toContain('HEARTBEAT_CREDIT_MS = 180000');
    expect(src).toMatch(/Date\.now\(\) - lastRealProgressAt < HEARTBEAT_CREDIT_MS/);
  });
});

describe('worker queue abandonment + process cap', () => {
  test('abandoned session is quarantined, not reused concurrently', () => {
    const worker = read('src/workers/MLWorker.js');
    expect(worker).toMatch(/if \(opts\.quarantine !== false && sessionKey && SESSIONS\[sessionKey\]\) delete SESSIONS\[sessionKey\];/);
    // Run timeout abandons + quarantines before propagating.
    expect(worker).toMatch(/if \(err\?\.code === 'VIP_TIMEOUT'\) abandonHungInferenceRuns\(sessionKey\);/);
  });

  test('host recycles the worker on VIP_TIMEOUT', () => {
    const src = read('src/pipeline/StemSeparation.js');
    expect(src).toMatch(/if \(m\.code === 'VIP_TIMEOUT'\) recycleWorker\(w, error\);/);
  });

  test('cap scales with duration and is progress-extended, heartbeat-proof', () => {
    expect(stemSeparation.processTimeoutMs(10)).toBe(180000);
    expect(stemSeparation.processTimeoutMs(327.8)).toBe(Math.ceil(327.8 * 3000));
    expect(stemSeparation.processTimeoutMs(3600)).toBe(stemSeparation.PROCESS_TIMEOUT_MAX_MS);
    const src = read('src/pipeline/StemSeparation.js');
    expect(src).toContain('lastRealProgressAt + PROCESS_TIMEOUT_MS');
    expect(src).toContain('startedAt + hardCapMs');
  });
});

describe('USM chunking past the single-pass budget', () => {
  function mix(seconds, sr = 48000) {
    const x = new Float32Array(Math.floor(seconds * sr));
    for (let i = 0; i < x.length; i++) {
      x[i] = 0.3 * Math.sin((i * 2 * Math.PI * 440) / sr)
        + 0.1 * Math.sin((i * 2 * Math.PI * 120) / sr);
    }
    return x;
  }

  test('preflight plan reports the split for a >124 s input', () => {
    const plan = usm.planUsmSeparation(48000 * 201, 48000, { numSources: 6 });
    expect(plan.needsChunking).toBe(true);
    expect(plan.maxSinglePassSec).toBeGreaterThan(60);
    expect(plan.maxSinglePassSec).toBeLessThan(201);
    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(plan.chunks[0].start).toBe(0);
    expect(plan.chunks.at(-1).end).toBe(48000 * 201);
    // Every chunk fits the budget the single pass refuses past.
    for (const chunk of plan.chunks) {
      expect(usm.estimateUsmWorkingBytes(chunk.end - chunk.start, { numSources: 6 }))
        .toBeLessThanOrEqual(plan.maxWorkingBytes);
    }
  });

  test('chunked separation stitches full-length stems that sum to the input', () => {
    const x = mix(3);
    // Force chunking with a small budget (single pass would refuse).
    const budget = usm.estimateUsmWorkingBytes(48000, { mode: 'query', queries: ['speech'] });
    expect(() => usm.separateUniversal(x, 48000, {
      mode: 'query', queries: ['speech'], maxWorkingBytes: budget,
    })).toThrow(/chunked separation/);
    const progress = [];
    const result = usm.separateUniversalChunked(x, 48000, {
      mode: 'query', queries: ['speech'], maxWorkingBytes: budget,
    }, { onProgress: (f) => progress.push(f) });
    expect(result.chunked).toBe(true);
    expect(result.chunks).toBeGreaterThan(1);
    expect(result.sources.length).toBeGreaterThanOrEqual(2);
    for (const s of result.sources) {
      expect(s.pcm.length).toBe(x.length);
      expect(s.mask).toBeNull();
    }
    // Query masks partition each chunk, so stitched stems sum to the mix.
    let maxErr = 0;
    for (let i = 0; i < x.length; i += 97) {
      let sum = 0;
      for (const s of result.sources) sum += s.pcm[i];
      maxErr = Math.max(maxErr, Math.abs(sum - x[i]));
    }
    expect(maxErr).toBeLessThan(0.05);
    expect(progress.at(-1)).toBe(1);
  });

  test('inputs that fit delegate to the single pass unchanged', () => {
    const result = usm.separateUniversalChunked(mix(0.5), 48000, {
      mode: 'query', queries: ['speech'],
    });
    expect(result.chunked).toBe(false);
    expect(result.chunks).toBe(1);
    expect(result.sources[0].mask).toBeTruthy();
  });

  test('absurdly small budget fails with a clear split instruction', () => {
    expect(() => usm.separateUniversalChunked(mix(2), 48000, { maxWorkingBytes: 1024 }))
      .toThrow(/too small to chunk[\s\S]*split the file/);
  });

  test('worker/node/client route through chunked with progress-extended timeouts', () => {
    expect(read('src/workers/USMWorker.js')).toContain('separateUniversalChunked');
    expect(read('src/workers/USMWorker.js')).toContain('planUsmSeparation');
    expect(read('src/pipeline/USMNode.js')).toContain('separateUniversalChunked');
    expect(read('src/pipeline/USMWorkerClient.js')).toContain('hardCapMs');
    expect(read('src/pipeline/USMNode.js')).toContain('hardCapMs');
  });
});
