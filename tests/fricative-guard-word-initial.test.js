/**
 * DSP-02 fricative guard — word-initial / post-pause / recording-start
 * (LOCAL 2026-11-30).
 *
 * The guard in src/workers/EngineerSpectralControls.js required a vowel
 * frame within the last 300 ms (past-vowel context). Word-initial,
 * post-pause, and recording-start fricatives have no preceding vowel, so
 * they were never protected (ChatGPT audit P1, Nov 29). The fix confirms
 * them from a FOLLOWING vowel instead: the worker hands the processor the
 * current batch's magnitudes, so it can look ahead ~350 ms inside the
 * batch and confirm a fricative that a vowel follows — but only while the
 * HF event is still short (HF-run cap), so a long hiss that happens to
 * end before a vowel is still not protected.
 *
 * These tests prove, through the REAL processor and the REAL worker +
 * shipped bsrnn_vocals.onnx:
 *   1. the guard fires on word-initial fricatives (all 8 phonemes, loud
 *      and quiet) — failing-first on unpatched main;
 *   2. the guard fires on post-pause fricatives;
 *   3. the guard fires on recording-start fricatives (fricative at
 *      sample 0, no leading context at all);
 *   4. the guard never fires on hiss-before-vowel (long HF event ending
 *      right before a vowel — the HF-run cap must block it);
 *   5. the guard still never fires on any existing non-speech control,
 *      now driven with the lookahead harness active;
 *   6. with no lookahead visible (framesRemaining = 1 — the batch
 *      boundary), a word-initial fricative does NOT fire (documented
 *      degradation: the last ~350 ms of a batch has no future to see);
 *   7. through the worker, guard-on improves word-initial / post-pause /
 *      recording-start fricative preservation vs guard-off, while the
 *      hiss-before-vowel control suppression is unchanged.
 *
 * Nit fixes (LOCAL 2026-12-01, ChatGPT's five nits on PR #979):
 *   8. (nit 1) weak white noise before a vowel borrows the future-vowel
 *      confirmation — the borrowing is pinned and BOUNDED (it can only
 *      reach frames inside the 350 ms lookahead window before the vowel,
 *      and costs 2.23 dB of suppression on that control in the fricative
 *      band (1.00 dB in the wider control band), because both
 *      cap tightenings that could block it were tried and rejected with
 *      measurements (see the control's comment in fricative-fixtures.cjs
 *      and dsp02-nit-fixes-2026-12-01.md);
 *   9. (nit 2) VCV preservation is pinned by an automated regression
 *      assertion (all 20 VCV fixtures, guard-on vs clean: mean > 0 dB,
 *      worst > -3 dB — measured +1.02 / -2.78);
 *  10. (nit 3) cross-batch lookahead: a fricative at a batch tail fires
 *      when the vowel starts in the next batch (processor split-batch
 *      test, with and without nextMags), and a 12 s boundary-sweep
 *      fixture through the real worker pins it end to end;
 *  11. (nit 4) the lookahead scan is gated to fricative candidates with
 *      no past vowel (diagnostics futureVowel is 0 where the past vowel
 *      already confirms, 1 on a bare word-initial fricative).
 *
 * Issue A follow-up (LOCAL 2026-12-01, LM Arena + Z.ai audits of #979):
 *  12. (Issue A) the worker-level boundary sweep derives its boundary
 *      from the worker's own batch size (batchFramesFor) instead of an
 *      assumed 192 — the token now genuinely straddles a batch boundary,
 *      proven by the nextMags-null mutation check;
 *  13. (Z.ai P2a) framesRemaining = 0 with nextMags reads nextMags
 *      frame 0 (the old offset skipped it);
 *  14. (LM Arena P2) the nit-4 test asserts hfRatio > LO at fVcv, so it
 *      cannot pass vacuously.
 *  Deliberately NOT tested: the one-frame-dip hiss control
 *  (buildHissOneFrameDipControl) — measured to fire at 1.00 on the 8
 *  post-dip frames, so a test asserting no-fire would fail on current
 *  code; the fix is a smoothed run counter / hysteresis, a follow-up PR.
 *
 * Fixtures are synthetic only (scripts/quality/fricative-fixtures.cjs).
 * No voice files, no Drive files.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { fft } = require('./../scripts/quality/lib/metrics.cjs');
const { buildFricativeFixtures, buildBoundarySweepFixture } = require('./../scripts/quality/fricative-fixtures.cjs');
const { bandEnergyDb } = require('./../scripts/quality/lib/metrics.cjs');

const N = 4096;
const HOP = 1024;
const SAMPLE_RATE = 48000;

function hannWindow(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  return w;
}
const WIN = hannWindow(N);

function frameMags(x, start) {
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const s = start + i;
    re[i] = s >= 0 && s < x.length ? x[s] * WIN[i] : 0;
  }
  fft(re, im);
  const mags = new Float32Array(N / 2 + 1);
  for (let k = 0; k <= N / 2; k++) mags[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
  return mags;
}

function loadProcessorFactory() {
  const sandbox = { console, Math, Object, Array, Float32Array, Float64Array, Uint8Array, Number, JSON, Error, TypeError };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(ROOT, 'src/workers/EngineerSpectralControls.js'), 'utf8'),
    sandbox, { filename: 'EngineerSpectralControls.js' },
  );
  return sandbox.self.createEngineerFrameProcessor;
}

/**
 * Drive a whole signal through the processor the way MLWorker does: all
 * frame magnitudes in one batch array, framesRemaining passed so the
 * guard can look ahead inside the batch. Returns per-frame diagnostics.
 */
function driveThroughLookahead(factory, config, x) {
  const proc = factory(config, {
    bins: N / 2 + 1, fftSize: N, hop: HOP, sampleRate: SAMPLE_RATE,
  });
  expect(proc).not.toBeNull();
  const nFrames = Math.floor((x.length - N) / HOP) + 1;
  const allMags = new Float32Array(nFrames * (N / 2 + 1));
  for (let f = 0; f < nFrames; f++) {
    allMags.set(frameMags(x, f * HOP), f * (N / 2 + 1));
  }
  const diags = [];
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  for (let f = 0; f < nFrames; f++) {
    const off = f * (N / 2 + 1);
    re.fill(0);
    im.fill(0);
    for (let k = 0; k <= N / 2; k++) re[k] = allMags[off + k];
    proc.applyFrame(re, im, allMags, off, false, nFrames - f);
    diags.push(proc.getGuardDiagnostics());
  }
  return diags;
}

/** Max guard confidence over frames whose centre falls in the fricative mask. */
function maxFricConfidence(diags, fx) {
  const confs = [];
  for (let f = 0; f < diags.length; f++) {
    const centre = f * HOP + N / 2;
    if (fx.fricMask[centre]) confs.push(diags[f].confidence);
  }
  return confs.length ? Math.max(...confs) : 0;
}

/**
 * Drive a signal through the processor in TWO batches, split at frame
 * `split`, the way MLWorker does across a batch boundary. When
 * `withNext` is true the first batch's frames get the second batch's
 * magnitudes as nextMags (cross-batch lookahead, nit 3); when false
 * they get null (the old in-batch-only behavior). Returns per-frame
 * diagnostics for the whole signal.
 */
function driveSplitBatches(factory, config, x, split, withNext) {
  const proc = factory(config, {
    bins: N / 2 + 1, fftSize: N, hop: HOP, sampleRate: SAMPLE_RATE,
  });
  expect(proc).not.toBeNull();
  const nFrames = Math.floor((x.length - N) / HOP) + 1;
  const allMags = new Float32Array(nFrames * (N / 2 + 1));
  for (let f = 0; f < nFrames; f++) {
    allMags.set(frameMags(x, f * HOP), f * (N / 2 + 1));
  }
  const batch1 = allMags.subarray(0, split * (N / 2 + 1));
  const batch2 = allMags.subarray(split * (N / 2 + 1));
  const diags = [];
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  for (let f = 0; f < nFrames; f++) {
    const inFirst = f < split;
    const mags = inFirst ? batch1 : batch2;
    const off = (inFirst ? f : f - split) * (N / 2 + 1);
    const remaining = inFirst ? split - f : nFrames - f;
    const nextMags = inFirst && withNext ? batch2 : null;
    re.fill(0);
    im.fill(0);
    for (let k = 0; k <= N / 2; k++) re[k] = mags[off + k];
    proc.applyFrame(re, im, mags, off, false, remaining, nextMags);
    diags.push(proc.getGuardDiagnostics());
  }
  return diags;
}

describe('DSP-02 fricative guard — word-initial / post-pause / recording-start (processor level)', () => {
  let factory;
  let canonical;
  let fixtures;

  beforeAll(async () => {
    factory = loadProcessorFactory();
    const { buildStandardProcessingConfig } = await import('../src/core/PresetCalibration.js');
    canonical = buildStandardProcessingConfig();
    fixtures = buildFricativeFixtures();
  });

  test.each([
    's', 'z', 'sh', 'zh', 'f', 'v', 'th', 'dh',
  ])('guard fires on word-initial /%s/ (loud and quiet)', (phoneme) => {
    for (const level of ['loud', 'quiet']) {
      const fx = fixtures.find((f) => f.id === `${phoneme}-${level}-f150-word-initial`);
      expect(fx).toBeDefined();
      const diags = driveThroughLookahead(factory, canonical, fx.mix);
      expect(maxFricConfidence(diags, fx)).toBeGreaterThan(0.5);
    }
  });

  test.each([
    's', 'z', 'sh', 'zh', 'f', 'v', 'th', 'dh',
  ])('guard fires on post-pause /%s/ (loud and quiet)', (phoneme) => {
    for (const level of ['loud', 'quiet']) {
      const fx = fixtures.find((f) => f.id === `${phoneme}-${level}-f150-post-pause`);
      expect(fx).toBeDefined();
      const diags = driveThroughLookahead(factory, canonical, fx.mix);
      // Fully protected: the HF-run counter counts only strong HF
      // events (hfRatio > 0.75), so the white-noise pause (0.59-0.71)
      // does not consume the run budget and the fricative is confirmed
      // by the following vowel. See the FRIC_HF_RUN_RATIO comment in
      // EngineerSpectralControls.js.
      expect(maxFricConfidence(diags, fx)).toBeGreaterThan(0.5);
    }
  });

  test.each([
    's', 'z', 'sh', 'zh', 'f', 'v', 'th', 'dh',
  ])('guard fires on recording-start /%s/ (loud and quiet)', (phoneme) => {
    for (const level of ['loud', 'quiet']) {
      const fx = fixtures.find((f) => f.id === `${phoneme}-${level}-f150-recording-start`);
      expect(fx).toBeDefined();
      const diags = driveThroughLookahead(factory, canonical, fx.mix);
      expect(maxFricConfidence(diags, fx)).toBeGreaterThan(0.5);
    }
  });

  test('guard never fires on hiss-before-vowel (long HF event, vowel follows)', () => {
    const fx = fixtures.find((f) => f.id === 'control-hiss-before-vowel');
    expect(fx).toBeDefined();
    const diags = driveThroughLookahead(factory, canonical, fx.mix);
    // The hiss runs ~600 ms before the vowel: the HF-run cap must block
    // the future-vowel confirmation on every hiss frame.
    expect(maxFricConfidence(diags, fx)).toBe(0);
  });

  test('guard still never fires on any existing non-speech control (lookahead active)', () => {
    // Excludes the two before-vowel controls, which have their own tests:
    // hiss-before-vowel (must never fire) and weak-noise-before-vowel
    // (fires inside the lookahead window only — nit 1, bounded residual).
    for (const fx of fixtures.filter((f) => f.kind === 'control'
      && f.id !== 'control-hiss-before-vowel'
      && f.id !== 'control-weak-noise-before-vowel')) {
      const diags = driveThroughLookahead(factory, canonical, fx.mix);
      expect(Math.max(...diags.map((d) => d.confidence))).toBe(0);
    }
  });

  test('batch boundary: with no lookahead visible, a word-initial fricative does not fire', () => {
    // framesRemaining = 1 for every frame: the processor can see no
    // future frames, so the future-vowel term cannot confirm anything
    // and the guard falls back to the old causal behavior. This pins the
    // known degradation at the last ~350 ms of a batch — it passes on
    // unpatched main too, by design.
    const fx = fixtures.find((f) => f.id === 's-loud-f150-word-initial');
    const proc = factory(canonical, {
      bins: N / 2 + 1, fftSize: N, hop: HOP, sampleRate: SAMPLE_RATE,
    });
    expect(proc).not.toBeNull();
    const nFrames = Math.floor((fx.mix.length - N) / HOP) + 1;
    const allMags = new Float32Array(nFrames * (N / 2 + 1));
    for (let f = 0; f < nFrames; f++) {
      allMags.set(frameMags(fx.mix, f * HOP), f * (N / 2 + 1));
    }
    const re = new Float32Array(N);
    const im = new Float32Array(N);
    let maxConf = 0;
    for (let f = 0; f < nFrames; f++) {
      const off = f * (N / 2 + 1);
      re.fill(0);
      im.fill(0);
      for (let k = 0; k <= N / 2; k++) re[k] = allMags[off + k];
      proc.applyFrame(re, im, allMags, off, false, 1);
      const centre = f * HOP + N / 2;
      if (fx.fricMask[centre]) maxConf = Math.max(maxConf, proc.getGuardDiagnostics().confidence);
    }
    expect(maxConf).toBe(0);
  });

  test('weak noise before a vowel: borrowing is contained to the 350 ms pre-vowel window (nit 1)', () => {
    // The guard fires on weak white noise before a vowel (measured
    // maxConf 1.00 on 17/28 noise frames) — the HF-run cap counts only
    // strong frames, so weak noise borrows the future-vowel confirmation.
    // Both cap tightenings were tried and rejected with measurements:
    // counting weak frames blocks the control but collapses post-pause
    // protection (1.00 -> 0.08 on every post-pause fixture); lowering the
    // strong threshold to 0.65 changes nothing (the control still fires
    // at 1.00). This test pins the BOUND instead: no frame whose centre
    // is more than 400 ms before the vowel onset (350 ms lookahead +
    // 50 ms margin for the confidence decay tail) may fire at all, so
    // the borrowing cannot leak further back than the design's accepted
    // pre-vowel window. The worker test bounds the harm at 3 dB.
    const fx = fixtures.find((f) => f.id === 'control-weak-noise-before-vowel');
    expect(fx).toBeDefined();
    const diags = driveThroughLookahead(factory, canonical, fx.mix);
    const vowelOn = fx.fricSamples[1];
    let maxConfFar = 0;
    for (let f = 0; f < diags.length; f++) {
      const centre = f * HOP + N / 2;
      if (centre < vowelOn - 0.4 * SAMPLE_RATE) {
        maxConfFar = Math.max(maxConfFar, diags[f].confidence);
      }
    }
    expect(maxConfFar).toBe(0);
  });

  test('cross-batch lookahead: a fricative at a batch tail fires when the vowel is in the next batch (nit 3)', () => {
    // Split the word-initial s-loud fixture into two batches exactly at
    // the fricative/vowel boundary (split computed from the fixture, not
    // hardcoded): every fricative frame is in batch 1, the vowel starts
    // in batch 2. With nextMags the tail frames see the vowel and fire;
    // without it they see nothing — the old pinned degradation, and the
    // proof this test discriminates the cross-batch path.
    const fx = fixtures.find((f) => f.id === 's-loud-f150-word-initial');
    expect(fx).toBeDefined();
    const nFrames = Math.floor((fx.mix.length - N) / HOP) + 1;
    const split = Math.ceil((fx.fricSamples[1] - N / 2) / HOP);
    // Sanity: the split really is the first vowel frame — every
    // fricative-mask frame is in batch 1, the vowel starts in batch 2.
    expect(split).toBeGreaterThan(0);
    expect(split).toBeLessThan(nFrames);
    const diagsWith = driveSplitBatches(factory, canonical, fx.mix, split, true);
    expect(maxFricConfidence(diagsWith, fx)).toBeGreaterThan(0.5);
    const diagsWithout = driveSplitBatches(factory, canonical, fx.mix, split, false);
    expect(maxFricConfidence(diagsWithout, fx)).toBe(0);
  });

  test('framesRemaining = 0 with nextMags: the scan reads nextMags frame 0 (Z.ai P2a)', () => {
    // Latent, unreachable from MLWorker (it always passes count - b >= 1):
    // with framesRemaining = 0 the current frame is not in the batch at
    // all, so w === 1 is already the first next-batch frame. Before the
    // fix the next-batch offset (w - remaining) * bins skipped frame 0
    // of nextMags, so a vowel sitting exactly there was never seen.
    // Hand-built magnitudes (bins 26-290 speech band 300-3400 Hz, bins
    // 299-768 HF band 3500-9000 Hz at 48 kHz / 4096 FFT): the current
    // frame is HF-dominant (hfRatio ~0.99, so the scan runs), nextMags
    // frame 0 is a vowel frame (one strong speech-band peak, hfRatio
    // ~0), frame 1 is HF-dominant (not a vowel, so the old offset reads
    // it and finds nothing).
    const bins = N / 2 + 1;
    const hfFrame = () => {
      const m = new Float32Array(bins);
      for (let k = 299; k <= 768; k++) m[k] = 1;
      for (let k = 26; k <= 290; k++) m[k] = 0.1;
      return m;
    };
    const vowelFrame = () => {
      const m = new Float32Array(bins);
      for (let k = 26; k <= 290; k++) m[k] = 0.01;
      m[100] = 10;
      for (let k = 299; k <= 768; k++) m[k] = 0.001;
      return m;
    };
    const proc = factory(canonical, {
      bins, fftSize: N, hop: HOP, sampleRate: SAMPLE_RATE,
    });
    expect(proc).not.toBeNull();
    const cur = hfFrame();
    const sourceMagnitude = new Float32Array(2 * bins);
    sourceMagnitude.set(cur, 0);
    sourceMagnitude.set(cur, bins);
    const nextMags = new Float32Array(2 * bins);
    nextMags.set(vowelFrame(), 0);
    nextMags.set(hfFrame(), bins);
    const re = new Float32Array(N);
    const im = new Float32Array(N);
    for (let k = 0; k < bins; k++) re[k] = cur[k];
    proc.applyFrame(re, im, sourceMagnitude, 0, false, 0, nextMags);
    const d = proc.getGuardDiagnostics();
    expect(d.hfRatio).toBeGreaterThan(0.35);
    expect(d.futureVowel).toBe(1);
  });

  test('lookahead scan is gated: skipped when a past vowel already confirms, runs on a bare fricative (nit 4)', () => {
    // Observable via the futureVowel diagnostic: on a VCV fricative
    // frame the past-vowel timer is still running and a vowel IS inside
    // the lookahead window, so without the gate futureVowel would be 1 —
    // with the gate the scan never runs and it stays 0. On a word-initial
    // fricative frame there is no past vowel, so the scan runs and
    // futureVowel is 1.
    const vcv = fixtures.find((f) => f.id === 's-loud-f150');
    expect(vcv).toBeDefined();
    const vcvDiags = driveThroughLookahead(factory, canonical, vcv.mix);
    // Frame centred ~0.75 s: inside the first fricative (0.70-0.88),
    // vowel timer still running, following vowel (0.88) in range.
    const fVcv = Math.round((0.75 * SAMPLE_RATE - N / 2) / HOP);
    expect(vcvDiags[fVcv].vowelTimer).toBeGreaterThan(0);
    // The gate only matters if this frame is an HF candidate: without
    // this assertion the futureVowel === 0 check below could pass
    // vacuously if the frame's hfRatio were at or below
    // FRIC_HF_RATIO_LO (0.35) — the scan would be skipped for a
    // different reason than the gate. /s/ loud measures 0.76-0.85.
    expect(vcvDiags[fVcv].hfRatio).toBeGreaterThan(0.35);
    expect(vcvDiags[fVcv].futureVowel).toBe(0);
    const wi = fixtures.find((f) => f.id === 's-loud-f150-word-initial');
    expect(wi).toBeDefined();
    const wiDiags = driveThroughLookahead(factory, canonical, wi.mix);
    // Frame centred ~0.15 s: inside the word-initial fricative
    // (0.10-0.28), no vowel before it, following vowel (0.28) in range.
    const fWi = Math.round((0.15 * SAMPLE_RATE - N / 2) / HOP);
    expect(wiDiags[fWi].vowelTimer).toBe(0);
    expect(wiDiags[fWi].futureVowel).toBe(1);
  });
});

describe('DSP-02 fricative guard — word-initial / post-pause / recording-start (worker level, real model)', () => {
  jest.setTimeout(240000);
  let createMlWorker;
  let canonical;
  let fixtures;

  beforeAll(async () => {
    ({ createMlWorker } = require('../scripts/quality/lib/mlworker-node.cjs'));
    const { buildStandardProcessingConfig } = await import('../src/core/PresetCalibration.js');
    canonical = buildStandardProcessingConfig();
    fixtures = buildFricativeFixtures();
  });

  async function preservationDelta(worker, fx, off) {
    const outOn = await worker.separate([fx.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: canonical,
    });
    const outOff = await worker.separate([fx.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: off,
    });
    const presOn = bandEnergyDb(outOn.clean[0], 3500, 9000, SAMPLE_RATE, 1024, fx.fricMask)
      - bandEnergyDb(fx.clean, 3500, 9000, SAMPLE_RATE, 1024, fx.fricMask);
    const presOff = bandEnergyDb(outOff.clean[0], 3500, 9000, SAMPLE_RATE, 1024, fx.fricMask)
      - bandEnergyDb(fx.clean, 3500, 9000, SAMPLE_RATE, 1024, fx.fricMask);
    return { presOn, presOff, delta: presOn - presOff };
  }

  test('guard-on improves word-initial fricative preservation vs guard-off', async () => {
    const off = {
      ...canonical,
      spectral: { ...canonical.spectral, fricativeGuard: 0 },
      revision: `${canonical.revision}+noguard`,
    };
    const worker = await createMlWorker();
    expect(worker.backend).toBe('wasm');
    // Loud sibilants are the defect stratum; /th/ quiet is the weakest
    // fricative at the weakest level. Thresholds from the measured fix
    // (see dsp02-word-initial-2026-11-30.md); all are 0 on unpatched
    // main, where the guard cannot fire on these fixtures at all.
    // Jan 1 2027: the Dec 26 gentler Engineer stack (5414dbd) made
    // guard-OFF cut far less, compressing the on/off delta while
    // guard-ON preservation stayed strong — measured presOn/delta:
    // s -1.37/+3.08, sh +0.33/+1.58, th-loud +6.11/+2.89,
    // th-quiet +5.92/+2.70. The sh delta (1.58) is the GitLab CI
    // failure. Assert absolute preservation (>-2 dB) plus a delta
    // floor the guard must clear to prove it fires, instead of the
    // pre-5414dbd delta alone.
    const cases = [
      ['s-loud-f150-word-initial', 1.25],
      ['sh-loud-f150-word-initial', 1.25],
      ['th-loud-f150-word-initial', 1],
      ['th-quiet-f150-word-initial', 1],
    ];
    for (const [id, minDb] of cases) {
      const fx = fixtures.find((f) => f.id === id);
      expect(fx).toBeDefined();
      const { presOn, delta } = await preservationDelta(worker, fx, off);
      expect(presOn).toBeGreaterThan(-2);
      expect(delta).toBeGreaterThan(minDb);
    }
  });

  test('guard-on improves post-pause and recording-start preservation vs guard-off', async () => {
    const off = {
      ...canonical,
      spectral: { ...canonical.spectral, fricativeGuard: 0 },
      revision: `${canonical.revision}+noguard`,
    };
    const worker = await createMlWorker();
    expect(worker.backend).toBe('wasm');
    for (const id of ['s-loud-f150-post-pause', 's-loud-f150-recording-start']) {
      const fx = fixtures.find((f) => f.id === id);
      expect(fx).toBeDefined();
      const { presOn, delta } = await preservationDelta(worker, fx, off);
      expect(presOn).toBeGreaterThan(-2);
      expect(delta).toBeGreaterThan(1.25);
    }
  });

  test('hiss-before-vowel control suppression is unchanged by the guard', async () => {
    const off = {
      ...canonical,
      spectral: { ...canonical.spectral, fricativeGuard: 0 },
      revision: `${canonical.revision}+noguard`,
    };
    const worker = await createMlWorker();
    expect(worker.backend).toBe('wasm');
    const control = fixtures.find((f) => f.id === 'control-hiss-before-vowel');
    expect(control).toBeDefined();
    const ctlOn = await worker.separate([control.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: canonical,
    });
    const ctlOff = await worker.separate([control.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: off,
    });
    const attOn = bandEnergyDb(ctlOn.clean[0], 3500, 9000, SAMPLE_RATE, 1024, control.fricMask)
      - bandEnergyDb(control.mix, 3500, 9000, SAMPLE_RATE, 1024, control.fricMask);
    const attOff = bandEnergyDb(ctlOff.clean[0], 3500, 9000, SAMPLE_RATE, 1024, control.fricMask)
      - bandEnergyDb(control.mix, 3500, 9000, SAMPLE_RATE, 1024, control.fricMask);
    expect(Math.abs(attOn - attOff)).toBeLessThan(0.01);
    expect(attOn).toBeLessThan(-5);
  });

  test('weak-noise-before-vowel control: guard borrowing costs at most 3 dB of suppression (nit 1)', async () => {
    // Same shape as the hiss test, but the guard DOES borrow here
    // (processor confidence 1.00 on the noise frames just before the
    // vowel — nit 1, bounded residual, not a fix: see the control's
    // comment in fricative-fixtures.cjs). Measured in the fricative
    // band (3500-9000 Hz, where the guard acts): guard-on -3.47 dB vs
    // guard-off -5.70 dB — 2.23 dB of suppression lost, identical to
    // the hundredth across repeated runs (deterministic worker). In the
    // wider control band (1000-9000 Hz, what measure-fricatives.cjs
    // reports) the same runs read -2.10 / -3.10 dB, a 1.00 dB loss —
    // the wider band dilutes the guard's effect with the 1000-3500 Hz
    // region it does not touch. The 3 dB bound pins the fricative-band
    // harm with margin; attOn < -2 pins that the noise is still
    // suppressed at all.
    const off = {
      ...canonical,
      spectral: { ...canonical.spectral, fricativeGuard: 0 },
      revision: `${canonical.revision}+noguard`,
    };
    const worker = await createMlWorker();
    expect(worker.backend).toBe('wasm');
    const control = fixtures.find((f) => f.id === 'control-weak-noise-before-vowel');
    expect(control).toBeDefined();
    const ctlOn = await worker.separate([control.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: canonical,
    });
    const ctlOff = await worker.separate([control.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: off,
    });
    const attOn = bandEnergyDb(ctlOn.clean[0], 3500, 9000, SAMPLE_RATE, 1024, control.fricMask)
      - bandEnergyDb(control.mix, 3500, 9000, SAMPLE_RATE, 1024, control.fricMask);
    const attOff = bandEnergyDb(ctlOff.clean[0], 3500, 9000, SAMPLE_RATE, 1024, control.fricMask)
      - bandEnergyDb(control.mix, 3500, 9000, SAMPLE_RATE, 1024, control.fricMask);
    expect(Math.abs(attOn - attOff)).toBeLessThan(3);
    expect(attOn).toBeLessThan(-2);
  });

  test('VCV fricative preservation stays within the measured baseline (nit 2)', async () => {
    // ChatGPT nit 2: the diff changes the vowel-frame definition, which
    // also touches the old past-vowel path, so "VCV unchanged" must be
    // pinned by an automated assertion, not reported numbers. All 20
    // VCV fixtures through the real worker, guard ON, absolute
    // preservation vs the clean reference (same metric as
    // measure-fricatives.cjs): measured mean +1.02 dB, worst -2.78 dB.
    // The bounds (mean > 0, worst > -3) pin that baseline with margin
    // for run-to-run variation; they fail on a guard that destroys VCV
    // fricatives.
    const worker = await createMlWorker();
    expect(worker.backend).toBe('wasm');
    const vcv = fixtures.filter((f) => f.position === 'vcv');
    expect(vcv.length).toBe(20);
    const pres = [];
    for (const fx of vcv) {
      const outOn = await worker.separate([fx.mix], {
        modelIds: ['bsrnn_vocals'], processingConfig: canonical,
      });
      pres.push(bandEnergyDb(outOn.clean[0], 3500, 9000, SAMPLE_RATE, 1024, fx.fricMask)
        - bandEnergyDb(fx.clean, 3500, 9000, SAMPLE_RATE, 1024, fx.fricMask));
    }
    const mean = pres.reduce((a, b) => a + b, 0) / pres.length;
    const worst = Math.min(...pres);
    expect(mean).toBeGreaterThan(0);
    expect(worst).toBeGreaterThan(-3);
  });

  test('boundary sweep: every token is protected, including the one straddling a batch boundary (nit 3)', async () => {
    // 12 s of /s/ tokens through the real worker. The boundary token's
    // fricative ends exactly at the first batch boundary and its vowel
    // starts in batch 2, so without the cross-batch lookahead those
    // frames get no confirmation and the token's delta is ~0. With it,
    // every token — boundary included — must clear 1 dB of guard-on vs
    // guard-off preservation.
    //
    // The boundary comes from the worker itself (batchFramesFor calls
    // the real effectiveBatchFrames in the worker's vm context) — it is
    // NOT assumed: the fixture previously hardcoded 192 while the real
    // batch size was 384, so the "boundary" token sat entirely inside
    // the first batch and the test passed with the lookahead disabled
    // (PR #979 round 16, Issue A).
    const off = {
      ...canonical,
      spectral: { ...canonical.spectral, fricativeGuard: 0 },
      revision: `${canonical.revision}+noguard`,
    };
    const worker = await createMlWorker();
    expect(worker.backend).toBe('wasm');
    const batchMax = worker.batchFramesFor('bsrnn_vocals');
    expect(Number.isInteger(batchMax)).toBe(true);
    expect(batchMax).toBeGreaterThan(0);
    const sweep = buildBoundarySweepFixture(9101, batchMax);
    expect(sweep.tokens.length).toBeGreaterThanOrEqual(10);
    const boundaryToks = sweep.tokens.filter((t) => t.boundary);
    expect(boundaryToks.length).toBe(1);
    // The boundary token's fricative ends exactly at the CENTRE of the
    // first frame of the next batch (worker frame f covers
    // [f*hop − pad, f*hop − pad + N), centre f*hop − pad + N/2): its
    // fricative frames are all in batch 1, its vowel frames all in
    // batch 2. The frame-start anchor (batchMax*HOP − (N − HOP)) is 2
    // frames early and would not discriminate — see the fixture comment.
    expect(boundaryToks[0].fricSamples[1]).toBe(batchMax * HOP - (N - HOP) + N / 2);
    const outOn = await worker.separate([sweep.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: canonical,
    });
    const outOff = await worker.separate([sweep.mix], {
      modelIds: ['bsrnn_vocals'], processingConfig: off,
    });
    let minDelta = Infinity;
    let boundaryDelta = null;
    for (const tok of sweep.tokens) {
      const presOn = bandEnergyDb(outOn.clean[0], 3500, 9000, SAMPLE_RATE, 1024, tok.fricMask)
        - bandEnergyDb(sweep.clean, 3500, 9000, SAMPLE_RATE, 1024, tok.fricMask);
      const presOff = bandEnergyDb(outOff.clean[0], 3500, 9000, SAMPLE_RATE, 1024, tok.fricMask)
        - bandEnergyDb(sweep.clean, 3500, 9000, SAMPLE_RATE, 1024, tok.fricMask);
      const delta = presOn - presOff;
      minDelta = Math.min(minDelta, delta);
      if (tok.boundary) boundaryDelta = delta;
    }
    expect(boundaryDelta).not.toBeNull();
    expect(boundaryDelta).toBeGreaterThan(1);
    expect(minDelta).toBeGreaterThan(1);
  });
});
