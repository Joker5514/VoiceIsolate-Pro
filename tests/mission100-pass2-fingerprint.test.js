/**
 * Mission-100 pass 2: analysis cache keys must cover every sample.
 * On main 8e6a302 computeQuickAudioFingerprint() samples ~4096 indices per
 * channel, so two buffers differing only between sampled indices collide and
 * runCoordinatedAutoAnalysis() serves the first file's cached analysis for the
 * second. The full digest makes that a SHA-256 collision.
 */
let mod;
beforeAll(async () => { mod = await import('../src/pipeline/AnalysisCoordinator.js'); });

function snapshot() {
  return {
    sessionId: 'session-local-1', contentFingerprint: 'sha256-safe-fingerprint',
    input: { sampleRate: 48000, channels: 1, durationSeconds: 4 }, analysisVersion: '1',
    timestamp: '2026-08-29T00:00:00.000Z', versions: { analyzer: 'fixture-1', rules: '1' },
    capabilities: { basicDsp: { status: 'ready' } }, measurements: { snrDb: 5 },
    detectedSources: [], evidenceRegions: [], warnings: [], unsupportedAnalyses: [], freshness: 'fresh',
  };
}

function pair() {
  const n = 48000 * 4; // 4 s at 48 kHz -> stride 46
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = 0.3 * Math.sin((2 * Math.PI * 220 * i) / 48000);
  const b = a.slice();
  b[1] += 0.25; // index 1 is never sampled when stride > 1
  return [a, b];
}

test('main quick fingerprint collides on this pair (documents the defect)', () => {
  const [a, b] = pair();
  expect(mod.computeQuickAudioFingerprint([a], 48000)).toBe(mod.computeQuickAudioFingerprint([b], 48000));
});

test('full fingerprint separates buffers that differ in one unsampled sample', async () => {
  expect(typeof mod.computeFullAudioFingerprint).toBe('function');
  const [a, b] = pair();
  const fa = await mod.computeFullAudioFingerprint([a], 48000, { chunkSamples: 4096 });
  const fb = await mod.computeFullAudioFingerprint([b], 48000, { chunkSamples: 4096 });
  expect(fa).not.toBe(fb);
  expect(await mod.computeFullAudioFingerprint([a.slice()], 48000, { chunkSamples: 4096 })).toBe(fa);
  expect(fa).toMatch(/^pcm-sha256-1ch-48000hz-192000-[0-9a-f]{64}$/);
});

test('full fingerprint is cooperative: it yields between chunks', async () => {
  const [a] = pair();
  let yields = 0;
  const saved = globalThis.crypto;
  // Force the fallback path to count explicit yields deterministically.
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    const fp = await mod.computeFullAudioFingerprint([a], 48000, { chunkSamples: 8192, yieldFn: async () => { yields++; } });
    expect(fp).toMatch(/^pcm-fnvfull-/);
    expect(yields).toBe(Math.ceil(a.length / 8192));
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: saved, configurable: true });
  }
});

test('coordinated analysis does not reuse a cached result across colliding-quick buffers', async () => {
  const [a, b] = pair();
  let runs = 0;
  const coordinator = new mod.AnalysisCoordinator({ maxEntries: 4, analyze: async () => { runs++; return snapshot(); } });
  await mod.runCoordinatedAutoAnalysis([a], 48000, { coordinator });
  await mod.runCoordinatedAutoAnalysis([b], 48000, { coordinator });
  expect(runs).toBe(2);
});
