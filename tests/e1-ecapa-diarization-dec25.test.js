'use strict';
/**
 * E1 (Dec 25, 2026) — ECAPA speaker-embedding diarization leg.
 *
 * Every embedding here is SYNTHETIC / MOCKED (hand-built 4-D vectors,
 * not ECAPA output, not recorded speech). These tests pin the leg's
 * contract only: opt-in flag default-off, ModelManifest pin check,
 * graceful unavailable, fail-closed base segments, and window
 * clustering mechanics. No ECAPA DER is measured or claimed here;
 * that happens in scripts/quality/b2-speaker-eval.cjs only when the
 * real pin-verified model is installed.
 */
const { scoreDiarization, modelGateSync } = require('../scripts/quality/b2-speaker-eval.cjs');

let ecapa;
let manifest;
let detection;

beforeAll(async () => {
  ecapa = await import('../src/core/EcapaDiarization.js');
  manifest = await import('../src/core/ModelManifest.js');
  detection = await import('../src/pipeline/SpeakerDetection.js');
});

// Synthetic mocked embeddings: two well-separated synthetic voices.
const SYNTH_A = [1, 0.05, 0, 0];
const SYNTH_B = [0.05, 1, 0, 0];
const SR = 16000;
const pcm = (sec) => new Float32Array(Math.round(sec * SR)).fill(0.1);
const baseSegs = () => [{ speakerId: 'S1', label: 'Speaker 1', start: 0, end: 6, confidence: 0.9 }];

describe('E1 flag: opt-in, default off', () => {
  test('off by default, on only via the named opt-in', () => {
    expect(ecapa.ECAPA_DIARIZATION.defaultEnabled).toBe(false);
    expect(ecapa.ecapaDiarizationEnabled({})).toBe(false);
    expect(ecapa.ecapaDiarizationEnabled({ localStorage: { getItem: () => null } })).toBe(false);
    expect(ecapa.ecapaDiarizationEnabled({
      localStorage: { getItem: (k) => (k === 'vip-ecapa-diarization' ? '1' : null) },
    })).toBe(true);
    expect(ecapa.ecapaDiarizationEnabled({ VIP_ECAPA_DIARIZATION: true })).toBe(true);
    expect(ecapa.ecapaDiarizationEnabled({
      localStorage: { getItem: () => { throw new Error('denied'); } },
    })).toBe(false);
  });

  test('disabled leg never touches the loader/embed and returns base unchanged', async () => {
    const segments = baseSegs();
    let touched = false;
    const out = await ecapa.refineDiarizationWithEcapa({
      segments,
      samples: pcm(6),
      sampleRate: SR,
      enabled: false,
      loader: { load: async () => { touched = true; throw new Error('must not load'); } },
      embed: async () => { touched = true; return SYNTH_A; },
    });
    expect(touched).toBe(false);
    expect(out.status).toBe('disabled');
    expect(out.segments).toBe(segments);
    expect(out.reason).toMatch(/opt-in and off/);
  });
});

describe('E1 loader interface: pin-checked ModelManifest, graceful unavailable', () => {
  test('shipped manifest entry passes the pin check', () => {
    const entry = manifest.MODEL_MANIFEST.ecapa_tdnn;
    expect(ecapa.validateEcapaEntry(entry)).toEqual([]);
    expect(ecapa.ecapaManifestEntry()).toBe(entry);
    expect(entry.optional).toBe(true);
    expect(entry.shipped).toBe(false);
    expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('tampered/unpinned entries fail closed and never reach the host factory', async () => {
    const good = manifest.MODEL_MANIFEST.ecapa_tdnn;
    for (const bad of [
      null,
      { ...good, sha256: null },
      { ...good, sha256: 'xyz' },
      { ...good, sizeBytes: null },
      { ...good, shipped: true },
      { ...good, embeddingDims: 0 },
      { ...good, io: { input: 'x', output: 'y' } },
    ]) {
      expect(ecapa.validateEcapaEntry(bad).length).toBeGreaterThan(0);
      let created = false;
      const loader = ecapa.createEcapaLoader({
        entry: bad,
        createHost: () => { created = true; throw new Error('must not create'); },
      });
      const loaded = await loader.load();
      expect(loaded.available).toBe(false);
      expect(loaded.reason).toMatch(/pin check failed/);
      expect(created).toBe(false);
    }
  });

  test('unavailable host is a value with a reason, never a throw', async () => {
    const loader = ecapa.createEcapaLoader({
      createHost: () => ({
        ready: async () => false,
        unavailableReason: 'model not installed (HTTP 404)',
        embed: async () => { throw new Error('unavailable'); },
      }),
    });
    const loaded = await loader.load();
    expect(loaded.available).toBe(false);
    expect(loaded.reason).toMatch(/not installed/);

    const segments = baseSegs();
    const out = await ecapa.refineDiarizationWithEcapa({
      segments, samples: pcm(6), sampleRate: SR, enabled: true, loader,
    });
    expect(out.status).toBe('unavailable');
    expect(out.segments).toBe(segments);
    expect(out.reason).toMatch(/not installed/);
  });

  test('no loader/host/embed supplied degrades gracefully', async () => {
    const segments = baseSegs();
    const out = await ecapa.refineDiarizationWithEcapa({
      segments, samples: pcm(6), sampleRate: SR, enabled: true,
    });
    expect(out.status).toBe('unavailable');
    expect(out.segments).toBe(segments);
    expect(out.reason).toMatch(/optional, not bundled/);
  });
});

describe('E1 clustering mechanics (synthetic mocked embeddings)', () => {
  test('leader clustering separates synthetic voices, merges repeats, caps speakers', () => {
    const { labels, centroids } = ecapa.clusterEmbeddings(
      [SYNTH_A, SYNTH_B, SYNTH_A, SYNTH_B],
      { expectedDims: 4 },
    );
    expect(labels).toEqual([0, 1, 0, 1]);
    expect(centroids).toHaveLength(2);

    const capped = ecapa.clusterEmbeddings(
      [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1], [-1, 0, 0, 0]],
      { expectedDims: 4, maxSpeakers: 4 },
    );
    expect(new Set(capped.labels).size).toBeLessThanOrEqual(4);
  });

  test('malformed synthetic embeddings are rejected', () => {
    expect(() => ecapa.clusterEmbeddings([[1, 0]], { expectedDims: 4 })).toThrow(/dims/);
    expect(() => ecapa.clusterEmbeddings([[0, 0, 0, 0]], { expectedDims: 4 })).toThrow(/zero-norm/);
    expect(() => ecapa.clusterEmbeddings([[NaN, 0, 0, 0]], { expectedDims: 4 })).toThrow(/non-finite/);
  });

  test('window plan tiles base speech exactly and caps window count', () => {
    const windows = ecapa.planEcapaWindows(
      [{ speakerId: 'S1', start: 1, end: 7 }, { speakerId: 'S1', start: 8, end: 8.4 }],
      10,
    );
    expect(windows[0].start).toBe(1);
    expect(windows.filter((w) => w.end <= 7).at(-1).end).toBe(7);
    for (let i = 1; i < windows.length; i++) {
      if (windows[i].start < 7) expect(windows[i].start).toBeCloseTo(windows[i - 1].end, 9);
    }
    const many = ecapa.planEcapaWindows([{ speakerId: 'S1', start: 0, end: 3600 }], 3600);
    expect(many.length).toBeLessThanOrEqual(ecapa.ECAPA_DIARIZATION.maxWindows + 1);
  });
});

describe('E1 diarization integration behind the flag (synthetic mocked embeddings)', () => {
  test('mocked synthetic embeddings split a collapsed base segment into two speakers', async () => {
    // Synthetic truth: A for 0-3 s, B for 3-6 s. Base diarizer collapsed
    // it to one segment. Mock embed keys off window position via call
    // order is brittle, so key off sample content: first half marked.
    const samples = pcm(6);
    samples.fill(0.2, 3 * SR);
    const embed = async (slice) => {
      const mean = slice.reduce((m, v) => m + v, 0) / slice.length;
      return mean > 0.15 ? SYNTH_B : SYNTH_A;
    };
    const out = await ecapa.refineDiarizationWithEcapa({
      segments: baseSegs(), samples, sampleRate: SR,
      enabled: true, embed, expectedDims: 4,
    });
    expect(out.status).toBe('ok');
    expect(out.clusterCount).toBe(2);
    expect(out.speakers.map((s) => s.speakerId)).toEqual(['S1', 'S2']);
    expect(out.segments[0].start).toBe(0);
    expect(out.segments.at(-1).end).toBe(6);
    expect(out.segments.every((s) => s.method === 'ecapa-embedding')).toBe(true);

    // Synthetic mocked-embedding DER mechanics only — NOT an ECAPA DER.
    const truth = [...Array(30).fill('A'), ...Array(30).fill('B')];
    const collapsed = scoreDiarization(baseSegs(), truth, 6);
    const refined = scoreDiarization(out.segments, truth, 6);
    expect(collapsed.der).toBeCloseTo(0.5, 4);
    expect(refined.der).toBeLessThan(collapsed.der);
    expect(refined.der).toBeLessThanOrEqual(0.1);
  });

  test('embedding failure mid-stream keeps base segments, no partial relabel', async () => {
    const segments = baseSegs();
    let calls = 0;
    const out = await ecapa.refineDiarizationWithEcapa({
      segments, samples: pcm(6), sampleRate: SR, enabled: true, expectedDims: 4,
      embed: async () => {
        calls++;
        if (calls === 3) throw new Error('synthetic mock failure');
        return SYNTH_A;
      },
    });
    expect(out.status).toBe('unavailable');
    expect(out.segments).toBe(segments);
    expect(out.reason).toMatch(/base diarization kept/);
  });

  test('wrong-dimension embeddings fail closed (pinned dims enforced)', async () => {
    const segments = baseSegs();
    const out = await ecapa.refineDiarizationWithEcapa({
      segments, samples: pcm(6), sampleRate: SR, enabled: true,
      embed: async () => SYNTH_A, // synthetic 4-D vs pinned 192-D
    });
    expect(out.status).toBe('unavailable');
    expect(out.segments).toBe(segments);
    expect(out.reason).toMatch(/dims 4 != pinned 192/);
  });

  test('detectSpeakers: flag off is untouched; flag on + unavailable keeps k-means base', async () => {
    const samples = new Float32Array(48000);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.25 * Math.sin((2 * Math.PI * 180 * i) / 48000);
    }
    const off = await detection.detectSpeakers([samples], 48000);
    expect(off.method).toBe('kmeans');
    expect(off.ecapa).toBeUndefined();

    const on = await detection.detectSpeakers([samples], 48000, {
      ecapaEnabled: true,
      ecapaLoader: ecapa.createEcapaLoader({
        createHost: () => ({
          ready: async () => false,
          unavailableReason: 'model not installed (synthetic test)',
          embed: async () => { throw new Error('unavailable'); },
        }),
      }),
    });
    expect(on.method).toBe('kmeans');
    expect(on.segments).toEqual(off.segments);
    expect(on.ecapa.status).toBe('unavailable');
    expect(on.ecapa.reason).toMatch(/not installed/);
  }, 30000);

  test('detectSpeakers: flag on + host chunk-load failure fails closed on base segments', async () => {
    const samples = new Float32Array(48000);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.25 * Math.sin((2 * Math.PI * 180 * i) / 48000);
    }
    const off = await detection.detectSpeakers([samples], 48000);
    expect(off.method).toBe('kmeans');

    // The dynamic import of the embedding-host chunk rejects (stale
    // deploy / offline cache miss). That must degrade to the base
    // diarization, never throw away the base segments.
    const on = await detection.detectSpeakers([samples], 48000, {
      ecapaEnabled: true,
      ecapaImportHost: async () => {
        throw new Error('Failed to fetch dynamically imported module: SpeakerEmbeddingHost chunk');
      },
    });
    expect(on.method).toBe('kmeans');
    expect(on.segments).toEqual(off.segments);
    expect(on.speakers).toEqual(off.speakers);
    expect(on.providerVerified).toBe(off.providerVerified);
    expect(on.ecapa.status).toBe('unavailable');
    expect(on.ecapa.reason).toMatch(/dynamically imported module/);
  }, 30000);

  test('detectSpeakers: flag on + host chunk-load AbortError is rethrown, not swallowed', async () => {
    const samples = new Float32Array(48000);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.25 * Math.sin((2 * Math.PI * 180 * i) / 48000);
    }
    const abort = new Error('ecapa host import aborted');
    abort.name = 'AbortError';
    await expect(detection.detectSpeakers([samples], 48000, {
      ecapaEnabled: true,
      ecapaImportHost: async () => { throw abort; },
    })).rejects.toMatchObject({ name: 'AbortError' });
  }, 30000);

  test('detectSpeakers: injected host seam never claims providerVerified', async () => {
    const samples = new Float32Array(48000);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = 0.25 * Math.sin((2 * Math.PI * 180 * i) / 48000);
    }
    // Synthetic mocked embeddings through an injected host: refinement
    // succeeds, but nothing pin-verified ran, so the base result's
    // providerVerified (false on the k-means path) must be kept.
    const on = await detection.detectSpeakers([samples], 48000, {
      ecapaEnabled: true,
      ecapaExpectedDims: 4,
      ecapaHost: { embed: async () => SYNTH_A },
    });
    expect(on.ecapa.status).toBe('ok');
    expect(on.method).toBe('kmeans+ecapa');
    expect(on.providerVerified).toBe(false);
  }, 30000);

  test('B2 gate still fail-closed: no ECAPA DER without the real model', () => {
    const legs = modelGateSync();
    expect(legs.sortformer.held).toBe(true);
    expect(legs.sortformer.available).toBe(false);
    if (!legs.ecapa.available) {
      expect(legs.ecapa.reasons.length).toBeGreaterThan(0);
    } else {
      expect(legs.ecapa.actualSha256).toBe(legs.ecapa.expectedSha256);
      expect(legs.ecapa.actualSizeBytes).toBe(legs.ecapa.expectedSizeBytes);
    }
  });
});
