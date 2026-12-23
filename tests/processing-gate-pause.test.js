/**
 * Lane 6 (Dec 23 speed): pause/defer analysis, speaker and visual work while
 * Process holds the processing gate, resume after stems are ready.
 *
 * Pins: gate refcount/idempotent release, parked waiters + abort, analysis
 * result byte-identical (checksum) whether it ran straight through or parked
 * mid-pass, speaker hook deferred before start and abort-retried when Process
 * starts mid-hook, and the Landing/Engineer/visual wiring that holds and
 * releases the gate on every exit path.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let gate;
let runAutoAnalysis;
let runCoordinatedAutoAnalysis;

beforeAll(async () => {
  gate = await import('../src/pipeline/ProcessingGate.js');
  ({ runAutoAnalysis } = await import('../src/core/audio/analysis/AutoAnalysis.js'));
  ({ runCoordinatedAutoAnalysis } = await import('../src/pipeline/AnalysisCoordinator.js'));
});

afterEach(() => gate.__resetProcessingGateForTests());

const SR = 8000;
function synthetic(seconds = 6) {
  const ch = new Float32Array(SR * seconds);
  let a = 42;
  const rand = () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < ch.length; i++) {
    const t = i / SR;
    ch[i] = ((t % 2) < 1 ? 0.3 * Math.sin(2 * Math.PI * 220 * t) : 0) + (rand() - 0.5) * 0.004;
  }
  return [ch];
}

function checksum(result) {
  const rest = { ...result };
  delete rest.timestamp;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

const tick = () => new Promise((r) => setTimeout(r, 0));
async function ticks(n) { for (let i = 0; i < n; i++) await tick(); }

describe('ProcessingGate', () => {
  test('refcounted, idempotent release, edge-only listeners', async () => {
    const events = [];
    const off = gate.onProcessingGateChange((held) => events.push(held));
    const r1 = gate.acquireProcessingGate();
    const r2 = gate.acquireProcessingGate();
    expect(gate.isProcessingGateHeld()).toBe(true);
    let woke = false;
    const parked = gate.waitForProcessingGate().then(() => { woke = true; });
    r1(); r1(); // double release must not open the gate under r2
    await ticks(3);
    expect(woke).toBe(false);
    expect(gate.isProcessingGateHeld()).toBe(true);
    r2();
    await parked;
    expect(woke).toBe(true);
    expect(events).toEqual([true, false]);
    off();
    const r3 = gate.acquireProcessingGate();
    r3();
    expect(events).toEqual([true, false]);
  });

  test('parked waiter rejects on abort instead of hanging', async () => {
    const release = gate.acquireProcessingGate();
    const ctl = new AbortController();
    const parked = gate.waitForProcessingGate(ctl.signal);
    ctl.abort();
    await expect(parked).rejects.toMatchObject({ name: 'AbortError' });
    release();
    await expect(gate.waitForProcessingGate()).resolves.toBeUndefined();
  });
});

describe('auto-analysis parks during Process, result unchanged', () => {
  test('checksum identical parked vs straight-through; no progress while held', async () => {
    const data = synthetic();
    const baseline = await runAutoAnalysis(data, SR, { pauseGate: gate.processingPauseGate });

    const stages = [];
    const release = gate.acquireProcessingGate();
    let settled = false;
    const parkedRun = runAutoAnalysis(data, SR, {
      pauseGate: gate.processingPauseGate,
      maybeYield: tick,
      onProgress: (pct, extra) => stages.push(extra.stage),
    }).then((r) => { settled = true; return r; });
    await ticks(10);
    expect(settled).toBe(false);
    // Parked before the first stage: no stage work ran during Process.
    expect(stages).toEqual([]);
    release();
    const resumed = await parkedRun;
    expect(checksum(resumed)).toBe(checksum(baseline));
    expect(resumed.regions).toEqual(baseline.regions);
  });

  test('coordinated analysis uses the gate by default', async () => {
    const release = gate.acquireProcessingGate();
    let settled = false;
    const run = runCoordinatedAutoAnalysis(synthetic(3), SR, {
      contentFingerprint: 'gate-test-default',
      maybeYield: tick,
    }).then((r) => { settled = true; return r; });
    await ticks(10);
    expect(settled).toBe(false);
    release();
    const result = await run;
    expect(result.regions.length).toBeGreaterThan(0);
  });

  test('pauseGate: null opts out explicitly', async () => {
    const release = gate.acquireProcessingGate();
    const result = await runAutoAnalysis(synthetic(2), SR, { pauseGate: null });
    expect(result.duration).toBeCloseTo(2, 5);
    release();
  });
});

describe('speaker hook deferral', () => {
  const segments = [
    { speakerId: 'S1', label: 'Speaker 1', start: 0, end: 3, confidence: 0.9 },
    { speakerId: 'S2', label: 'Speaker 2', start: 3, end: 6, confidence: 0.8 },
  ];

  test('hook does not start while the gate is held', async () => {
    let calls = 0;
    const release = gate.acquireProcessingGate();
    const run = runAutoAnalysis(synthetic(), SR, {
      pauseGate: gate.processingPauseGate,
      maybeYield: tick,
      detectSpeakers: async () => { calls += 1; return { segments, method: 'test' }; },
    });
    await ticks(10);
    expect(calls).toBe(0);
    release();
    const result = await run;
    expect(calls).toBe(1);
    expect(result.speakers).toHaveLength(2);
  });

  test('Process starting mid-hook aborts the attempt and retries after', async () => {
    let calls = 0;
    const run = runAutoAnalysis(synthetic(), SR, {
      pauseGate: gate.processingPauseGate,
      maybeYield: tick,
      detectSpeakers: (channels, sr, { signal }) => {
        calls += 1;
        if (calls > 1) return Promise.resolve({ segments, method: 'test' });
        // First attempt runs until aborted (k-means worker stand-in).
        return new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            const err = new Error('aborted'); err.name = 'AbortError'; reject(err);
          }, { once: true });
        });
      },
    });
    // Wait until the hook is in flight, then simulate Process.
    for (let i = 0; i < 200 && calls === 0; i++) await tick();
    expect(calls).toBe(1);
    const release = gate.acquireProcessingGate();
    await ticks(10);
    expect(calls).toBe(1); // aborted, parked — not restarted during Process
    release();
    const result = await run;
    expect(calls).toBe(2);
    expect(result.speakers).toHaveLength(2);
    expect(result.warnings).toEqual([]);
  });

  test('parent abort during a parked hook still cancels analysis', async () => {
    const ctl = new AbortController();
    const release = gate.acquireProcessingGate();
    const run = runAutoAnalysis(synthetic(), SR, {
      signal: ctl.signal,
      pauseGate: gate.processingPauseGate,
      maybeYield: tick,
      detectSpeakers: async () => ({ segments, method: 'test' }),
    });
    await ticks(5);
    ctl.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    release();
  });
});

describe('Process wiring holds/releases the gate on every exit', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, rel), 'utf8');

  test('landing: hold on process+chunked, release on install/fail/cancel', () => {
    const src = read('../public/landing.js');
    expect(src).toMatch(/import \{ acquireProcessingGate, isProcessingGateHeld \} from '\/src\/pipeline\/ProcessingGate\.js'/);
    // Two holds: onProcess and processChunked.
    expect([...src.matchAll(/holdProcessingGate\(\);/g)]).toHaveLength(2);
    // Releases: failProcessing, cancelLandingJob, applyStems finally,
    // chunked file-result path.
    expect([...src.matchAll(/releaseProcessingGateHold\(\);/g)].length).toBeGreaterThanOrEqual(4);
    expect(src).toMatch(/if \(isProcessingGateHeld\(\)\) return;/); // meter pauses
  });

  test('engineer: runPipeline and chunked pipeline hold/release in finally', () => {
    const src = read('../public/app/app.js');
    expect(src).toMatch(/import \{ acquireProcessingGate \} from '\/src\/pipeline\/ProcessingGate\.js'/);
    expect([...src.matchAll(/acquireProcessingGate\(\)/g)]).toHaveLength(2);
    expect(src).toMatch(/this\._releaseProcessingGate\?\.\(\);\s*\n\s*this\._releaseProcessingGate = null;/);
  });

  test('visual loops pause on the gate', () => {
    expect(read('../src/presentation/LandingVisualizer.js')).toMatch(/onProcessingGateChange/);
    expect(read('../public/app/visuals-bootstrap.js')).toMatch(/vip:processingGate/);
    expect(read('../public/hero-gl.js')).toMatch(/vip:processingGate/);
    expect(read('../src/pipeline/SpeakerDetection.js')).toMatch(/await waitForProcessingGate\(signal\)/);
  });
});
