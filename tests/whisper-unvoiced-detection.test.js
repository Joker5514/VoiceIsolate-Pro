/**
 * Whisper detection must find UNVOICED (whispered) speech at normal recording
 * levels, across SNRs and sample rates, without firing on voiced speech or
 * noise. Synthetic signals only (tests/helpers/synthetic-whisper.cjs).
 *
 * Regression: WhisperLogic gated whisper on absolute level (rmsDb -52..-30
 * dBFS, zero above -28 dBFS) and rewarded harmonicity/voicing, so a whisper
 * recorded at a normal level covered 0-15 % of each phrase.
 */
'use strict';

const { makeSignal, coverage, outsideSec, PHRASES } = require('./helpers/synthetic-whisper.cjs');

let analyzeAudio;
let extractFrameFeatures;

beforeAll(async () => {
  ({ analyzeAudio } = await import('../src/core/FullAnalysis.js'));
  ({ extractFrameFeatures } = await import('../src/core/FeatureExtractor.js'));
});

const whisperSec = (a) => a.whisperRegions.reduce((s, r) => s + (r.end - r.start), 0);

describe('regression: pass-4 reproduction (48 kHz, narrow-formant whisper, peak 0.3)', () => {
  test('every phrase is >= 90 % covered by whisperRegions (main: 14/0/15/0 %)', () => {
    const { x } = makeSignal(48000, { kind: 'narrow', snrDb: 30, peak: 0.3 });
    const cov = coverage(analyzeAudio([x], 48000).whisperRegions, PHRASES);
    for (const c of cov) expect(c).toBeGreaterThanOrEqual(0.9);
  });
});

describe.each([44100, 48000])('whisper coverage at %i Hz', (sr) => {
  test.each([
    ['whisper', 30, 0.9], ['whisper', 20, 0.9], ['whisper', 10, 0.6],
    ['narrow', 30, 0.9], ['narrow', 20, 0.9], ['narrow', 10, 0.6],
  ])('%s at %i dB SNR: each phrase >= %f covered, <= 0.1 s outside phrases', (kind, snrDb, min) => {
    const { x } = makeSignal(sr, { kind, snrDb, peak: 0.3 });
    const a = analyzeAudio([x], sr);
    for (const c of coverage(a.whisperRegions, PHRASES)) expect(c).toBeGreaterThanOrEqual(min);
    expect(outsideSec(a.whisperRegions, PHRASES)).toBeLessThanOrEqual(0.1);
  });

  test('detection does not depend on recording gain (peak 0.9 / 0.3 / 0.05)', () => {
    for (const peak of [0.9, 0.3, 0.05]) {
      const { x } = makeSignal(sr, { kind: 'whisper', snrDb: 20, peak });
      for (const c of coverage(analyzeAudio([x], sr).whisperRegions, PHRASES)) expect(c).toBeGreaterThanOrEqual(0.9);
    }
  });

  test('noise-free (digitally silent gaps) whisper is detected', () => {
    const { x } = makeSignal(sr, { kind: 'narrow', snrDb: null, peak: 0.3 });
    for (const c of coverage(analyzeAudio([x], sr).whisperRegions, PHRASES)) expect(c).toBeGreaterThanOrEqual(0.9);
  });

  test.each([null, 30, 20, 10])('voiced speech at normal level (SNR %p dB) raises no whisper regions', (snrDb) => {
    const { x } = makeSignal(sr, { kind: 'voiced', snrDb, peak: 0.5 });
    expect(whisperSec(analyzeAudio([x], sr))).toBe(0);
  });

  test.each([0.3, 0.02])('noise only (peak %f) raises no whisper regions', (peak) => {
    const { x } = makeSignal(sr, { kind: 'none', snrDb: 0, peak });
    expect(whisperSec(analyzeAudio([x], sr))).toBe(0);
  });

  test('periodicity feature separates voiced from whispered frames', () => {
    const med = (kind) => {
      const { x } = makeSignal(sr, { kind, snrDb: 20, peak: 0.3 });
      const ext = extractFrameFeatures(x, sr);
      const v = ext.frames
        .filter((f) => PHRASES.some(([a, b]) => f.t + ext.frameSec / 2 >= a && f.t + ext.frameSec / 2 < b))
        .map((f) => f.periodicity).sort((p, q) => p - q);
      return v[Math.floor(v.length / 2)];
    };
    expect(med('voiced')).toBeGreaterThan(0.8);
    expect(med('whisper')).toBeLessThan(0.45);
    expect(med('narrow')).toBeLessThan(0.45);
  });
});
