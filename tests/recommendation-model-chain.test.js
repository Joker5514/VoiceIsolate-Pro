'use strict';
/**
 * ChatGPT audit Nov 29 (main 50910ef), P1 — RecommendationEngine selects
 * optional, unshipped Demucs.
 *
 * pickModelChain returned ['demucs', 'rnnoise'] by default and for
 * music-heavy content, and ['rnnoise', 'bsrnn'] under memory pressure —
 * but demucs is shipped: false (ModelManifest.js:155) and its file is
 * absent from public/app/models/, so the worker throws a fetch 404 if
 * asked to run it; 'bsrnn' is not even a manifest id (the legacy registry
 * aliases it to bsrnn_vocals, the new worker does not), so that chain
 * throws "Unknown model 'bsrnn'". No test ever executed the ACTUAL
 * recommended modelChain through the worker: the standard-config test
 * hardcodes ['bsrnn_vocals'].
 *
 * These tests prove the recommendation emits only runnable chains — and
 * execute the recommended chain through the REAL worker (vendored
 * onnxruntime-web + shipped ONNX models), the way the standard-config
 * suite does for the hardcoded chain.
 *
 * Each separate() is ~1 s of audio; the worker is shared across tests.
 * Timeouts are explicit (default Jest 5 s is too short for model load).
 */
const { createMlWorker } = require('../scripts/quality/lib/mlworker-node.cjs');

const TIMEOUT = 120000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic 1 s speech-like fixture (same shape as mlworker-standard-config.test.js). */
function fixtureInput(seed = 1234) {
  const rand = mulberry32(seed);
  const n = 48000;
  const out = new Float32Array(n);
  const freqs = [110, 220, 330, 440, 660, 880];
  for (let i = 0; i < n; i += 1) {
    const t = i / 48000;
    const am = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t); // syllabic AM
    let s = 0;
    for (let k = 0; k < freqs.length; k += 1) {
      s += Math.sin(2 * Math.PI * freqs[k] * t) / (k + 1);
    }
    out[i] = 0.12 * am * s + 0.02 * (rand() * 2 - 1);
  }
  return [out];
}

const MUSIC_ANALYSIS = {
  snrDb: 12,
  rms: 0.05,
  loudnessEstimate: -26,
  whisperRegions: [],
  difficultSpeechRegions: [],
  musicSegments: [{ start: 0, end: 5 }, { start: 10, end: 15 }],
  speakerSegments: [{ start: 0, end: 20 }],
  overlapRegions: [],
  humProfile: {},
  roomEstimate: 0.2,
  confidenceScores: { musicRatio: 0.9, speechRatio: 0.6 },
  transientSegments: [],
};

const CLEAN_ANALYSIS = {
  snrDb: 16,
  rms: 0.08,
  loudnessEstimate: -22,
  whisperRegions: [],
  difficultSpeechRegions: [],
  musicSegments: [],
  speakerSegments: [{ start: 0, end: 20 }],
  overlapRegions: [],
  humProfile: {},
  roomEstimate: 0.1,
  confidenceScores: { musicRatio: 0.05, speechRatio: 0.7 },
  transientSegments: [],
};

const LOW_MEMORY_ANALYSIS = {
  ...CLEAN_ANALYSIS,
  platformHints: { lowMemory: true },
};

let worker;
let Recommend;
let Registry;
let Manifest;

beforeAll(async () => {
  worker = await createMlWorker();
  Recommend = await import('../src/core/RecommendationEngine.js');
  Registry = await import('../src/core/CapabilityRegistry.js');
  Manifest = await import('../src/core/ModelManifest.js');
}, TIMEOUT);

/** Every id in a recommended chain must be a known, shipped model. */
function assertChainRunnable(chain) {
  expect(Array.isArray(chain)).toBe(true);
  expect(chain.length).toBeGreaterThan(0);
  for (const id of chain) {
    const entry = Manifest.MODEL_MANIFEST[id];
    expect(entry).toBeDefined();
    expect(entry.shipped).not.toBe(false);
  }
}

describe('recommended modelChain respects model availability', () => {
  test('music analysis recommends the shipped maximum chain, not Demucs', () => {
    const rec = Recommend.recommendFromAnalysis(MUSIC_ANALYSIS);
    const chain = rec.recommendedProcessingPlan.modelChain;
    expect(chain).toEqual(['bsrnn_vocals', 'rnnoise']);
    expect(chain).not.toContain('demucs');
    assertChainRunnable(chain);
    // The substitution is recorded, not silent.
    expect(rec.reasons.join('\n')).toMatch(/demucs.*bsrnn_vocals/i);
  });

  test('default analysis recommends the shipped maximum chain, not Demucs', () => {
    const rec = Recommend.recommendFromAnalysis(CLEAN_ANALYSIS);
    const chain = rec.recommendedProcessingPlan.modelChain;
    expect(chain).toEqual(['bsrnn_vocals', 'rnnoise']);
    expect(chain).not.toContain('demucs');
    assertChainRunnable(chain);
  });

  test('low-memory analysis recommends no unknown ids', () => {
    const rec = Recommend.recommendFromAnalysis(LOW_MEMORY_ANALYSIS);
    const chain = rec.recommendedProcessingPlan.modelChain;
    expect(chain).not.toContain('bsrnn');
    expect(chain).toEqual(['rnnoise', 'bsrnn_vocals']);
    assertChainRunnable(chain);
  });

  test('the plan step names the models that will actually run', () => {
    const rec = Recommend.recommendFromAnalysis(MUSIC_ANALYSIS);
    const step = rec.recommendedProcessingPlan.steps.find((s) => s.id === 'ml-isolate');
    expect(step.label).toMatch(/bsrnn_vocals/);
    expect(step.label).not.toMatch(/Demucs/);
  });

  test('a snapshot marking bsrnn_vocals unavailable drops it from the chain', () => {
    const snapshot = {
      bsrnn_vocals: { id: 'bsrnn_vocals', kind: 'model', enabled: false, status: 'unavailable', reason: 'self-test failed' },
      rnnoise: { id: 'rnnoise', kind: 'model', enabled: true, status: 'ready', reason: null },
    };
    const rec = Recommend.recommendFromAnalysis(MUSIC_ANALYSIS, snapshot);
    const chain = rec.recommendedProcessingPlan.modelChain;
    expect(chain).toEqual(['rnnoise']);
    expect(rec.reasons.join('\n')).toMatch(/bsrnn_vocals/);
  });

  test('a degraded model stays usable (hash mismatch, behavioral check passed)', () => {
    const snapshot = {
      bsrnn_vocals: { id: 'bsrnn_vocals', kind: 'model', enabled: false, status: 'degraded', reason: 'hash mismatch' },
      rnnoise: { id: 'rnnoise', kind: 'model', enabled: true, status: 'ready', reason: null },
    };
    const rec = Recommend.recommendFromAnalysis(MUSIC_ANALYSIS, snapshot);
    expect(rec.recommendedProcessingPlan.modelChain).toEqual(['bsrnn_vocals', 'rnnoise']);
  });
});

describe('resolveModelChain (CapabilityRegistry)', () => {
  test('demucs resolves to its manifest fallback', () => {
    const out = Registry.resolveModelChain(['demucs', 'rnnoise']);
    expect(out.chain).toEqual(['bsrnn_vocals', 'rnnoise']);
    expect(out.substitutions).toEqual([{ from: 'demucs', to: 'bsrnn_vocals' }]);
    expect(out.dropped).toEqual([]);
  });

  test('unknown ids are dropped, never passed through', () => {
    const out = Registry.resolveModelChain(['not_a_model', 'rnnoise']);
    expect(out.chain).toEqual(['rnnoise']);
    expect(out.dropped).toHaveLength(1);
    expect(out.dropped[0].id).toBe('not_a_model');
  });

  test('usable chains pass through unchanged', () => {
    const out = Registry.resolveModelChain(['bsrnn_vocals', 'rnnoise']);
    expect(out.chain).toEqual(['bsrnn_vocals', 'rnnoise']);
    expect(out.substitutions).toEqual([]);
    expect(out.dropped).toEqual([]);
  });

  test('a substitute that is itself unavailable is dropped, not resurrected', () => {
    const snapshot = {
      bsrnn_vocals: { id: 'bsrnn_vocals', kind: 'model', enabled: false, status: 'unavailable', reason: 'self-test failed' },
    };
    const out = Registry.resolveModelChain(['demucs', 'rnnoise'], snapshot);
    expect(out.chain).toEqual(['rnnoise']);
    expect(out.substitutions).toEqual([]);
    expect(out.dropped.map((d) => d.id)).toEqual(['demucs']);
  });

  test('a fallback already in the chain is not duplicated', () => {
    // Round-13 mutation (d): dropping seen.add(fallbackId) went unnoticed
    // because no test exercised the fallback-already-in-ids case. Note the
    // substitution IS still recorded even though nothing was added — the
    // model was already in the chain, so the note is arguably noise, but
    // that is the current behavior and this test documents it.
    const out = Registry.resolveModelChain(['bsrnn_vocals', 'demucs']);
    expect(out.chain).toEqual(['bsrnn_vocals']);
    expect(out.substitutions).toEqual([{ from: 'demucs', to: 'bsrnn_vocals' }]);
    expect(out.dropped).toEqual([]);
  });

  test('a fallback substituted earlier is not duplicated by a later id', () => {
    // The order that actually discriminates seen.add(fallbackId): the
    // substitution introduces 'bsrnn_vocals' first, and the same id then
    // appears in the input list. Without the seen.add, the chain would
    // contain 'bsrnn_vocals' twice.
    const out = Registry.resolveModelChain(['demucs', 'bsrnn_vocals']);
    expect(out.chain).toEqual(['bsrnn_vocals']);
    expect(out.substitutions).toEqual([{ from: 'demucs', to: 'bsrnn_vocals' }]);
    expect(out.dropped).toEqual([]);
  });

  test('a pending snapshot entry drops the model (fail-closed policy)', () => {
    // LM Arena #976 (a): 'pending' is not 'ready'/'degraded', so a snapshot
    // taken before self-tests complete resolves the model out of the chain.
    // This test documents the current fail-closed behavior; the pending
    // policy itself is a decision for whoever wires a snapshot in.
    const snapshot = {
      bsrnn_vocals: { id: 'bsrnn_vocals', kind: 'model', enabled: true, status: 'pending', reason: null },
    };
    const out = Registry.resolveModelChain(['bsrnn_vocals', 'rnnoise'], snapshot);
    expect(out.chain).toEqual(['rnnoise']);
    expect(out.substitutions).toEqual([]);
    expect(out.dropped).toEqual([{ id: 'bsrnn_vocals', reason: "'bsrnn_vocals' is pending." }]);
  });

  test('a snapshot entry with no status/state drops the model (defaults unknown)', () => {
    // Same fail-closed policy: a stateless entry reads as 'unknown' and is
    // unusable. A snapshot with the key absent, by contrast, fails open
    // (the hasOwnProperty guard) — the two cases are deliberately different.
    const snapshot = {
      bsrnn_vocals: { id: 'bsrnn_vocals', kind: 'model' },
    };
    const out = Registry.resolveModelChain(['bsrnn_vocals', 'rnnoise'], snapshot);
    expect(out.chain).toEqual(['rnnoise']);
    expect(out.substitutions).toEqual([]);
    expect(out.dropped).toEqual([{ id: 'bsrnn_vocals', reason: "'bsrnn_vocals' is unknown." }]);
  });
});

describe('recommended modelChain executes through the real worker', () => {
  test('the music-analysis recommended chain separates', async () => {
    const input = fixtureInput();
    const rec = Recommend.recommendFromAnalysis(MUSIC_ANALYSIS);
    const chain = rec.recommendedProcessingPlan.modelChain;
    const res = await worker.separate(input, { modelIds: chain, processingConfig: rec.resolvedProcessingConfig });
    expect(res.clean[0].length).toBe(48000);
    expect(res.modelChain).toEqual(chain);
  }, TIMEOUT);

  test('the default-analysis recommended chain separates', async () => {
    const input = fixtureInput();
    const rec = Recommend.recommendFromAnalysis(CLEAN_ANALYSIS);
    const chain = rec.recommendedProcessingPlan.modelChain;
    const res = await worker.separate(input, { modelIds: chain, processingConfig: rec.resolvedProcessingConfig });
    expect(res.clean[0].length).toBe(48000);
    expect(res.modelChain).toEqual(chain);
  }, TIMEOUT);

  test('the low-memory recommended chain separates', async () => {
    const input = fixtureInput();
    const rec = Recommend.recommendFromAnalysis(LOW_MEMORY_ANALYSIS);
    const chain = rec.recommendedProcessingPlan.modelChain;
    const res = await worker.separate(input, { modelIds: chain, processingConfig: rec.resolvedProcessingConfig });
    expect(res.clean[0].length).toBe(48000);
    expect(res.modelChain).toEqual(chain);
  }, TIMEOUT);
});
