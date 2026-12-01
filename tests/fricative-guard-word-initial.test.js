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
 * Fixtures are synthetic only (scripts/quality/fricative-fixtures.cjs).
 * No voice files, no Drive files.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const { fft } = require('./../scripts/quality/lib/metrics.cjs');
const { buildFricativeFixtures } = require('./../scripts/quality/fricative-fixtures.cjs');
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
    for (const fx of fixtures.filter((f) => f.kind === 'control' && f.id !== 'control-hiss-before-vowel')) {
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
    return presOn - presOff;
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
    const cases = [
      ['s-loud-f150-word-initial', 2],
      ['sh-loud-f150-word-initial', 2],
      ['th-loud-f150-word-initial', 1],
      ['th-quiet-f150-word-initial', 1],
    ];
    for (const [id, minDb] of cases) {
      const fx = fixtures.find((f) => f.id === id);
      expect(fx).toBeDefined();
      expect(await preservationDelta(worker, fx, off)).toBeGreaterThan(minDb);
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
      expect(await preservationDelta(worker, fx, off)).toBeGreaterThan(2);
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
});
