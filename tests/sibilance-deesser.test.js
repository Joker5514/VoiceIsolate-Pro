/**
 * Sibilance follow-up (2026-12-13): adaptive, capped de-esser in the
 * Engineer frame processor (src/workers/EngineerSpectralControls.js).
 *
 * Root cause (bisected through the real MLWorker, Node harness, captured
 * Podcast Clean Process snapshot): on the default Engineer preset the
 * DSP-02 fricative guard was off (scoped to Voice Clarity only), so the
 * voice-focus shelf above voiceFocusHi (x0.649) plus the NR term cut
 * synthetic /s/ bursts by 4.39 dB in 4-8 kHz on top of the mask
 * (pass-4 fixture: mask alone -2.53 dB, full chain -6.92 dB vs input).
 * No measurement in the history justified that cut as de-essing.
 *
 * Fix: the guard is on for every non-whisper profile, and its blend target
 * is a split-band de-esser gain (threshold 6 dB sibilant-to-vowel ratio,
 * 3:1, capped at 4 dB) instead of the fixed 0.8 floor.
 *
 * Synthetic fixtures only (scripts/quality/fricative-fixtures.cjs).
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const M = require('./../scripts/quality/lib/metrics.cjs');
const { buildFricativeFixtures } = require('./../scripts/quality/fricative-fixtures.cjs');

const N = 4096;
const HOP = 1024;
const SR = 48000;
const B = N / 2 + 1;
const CAP_DB = 4;

// Exact spectral block of the Engineer Process snapshot the app sends on
// main at its default preset (Podcast Clean), captured from the worker
// postMessage in Chromium (Dec 13 2026).
const PODCAST_CLEAN = Object.freeze({
  version: 1,
  revision: 'podcast-clean-captured',
  spectral: {"nrAmount":55,"nrSensitivity":48,"nrSpectralSub":30,"nrFloor":-68,"nrSmoothing":30,"formantShift":0,"derevAmt":10,"derevDecay":30,"harmRecov":0,"harmOrder":3,"voiceFocusLo":100,"voiceFocusHi":4000,"whisperLift":0,"crowdNull":0,"bassCrush":0,"reverbStrip":0,"voiceTunnel":0,"musicKill":0,"snrFloor":-52,"whisperMode":0,"whisperClarity":65,"whisperSensitivity":55,"whisperThreshold":50,"transientShaper":0,"breathControl":28,"roomCorrection":0,"subHarmonic":0,"maskStrength":1},
  standard: { profileId: 'podcast-clean', profile: 'Podcast Clean', status: 'preset' },
});

const WIN = new Float32Array(N).map((_, i) => 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1))));
function frameMags(x, start) {
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const s = start + i;
    re[i] = s >= 0 && s < x.length ? x[s] * WIN[i] : 0;
  }
  M.fft(re, im);
  const mags = new Float32Array(B);
  for (let k = 0; k < B; k++) mags[k] = Math.hypot(re[k], im[k]);
  return mags;
}

function loadFactory() {
  const sandbox = { console, Math, Object, Array, Float32Array, Float64Array, Uint8Array, Number, JSON, Error, TypeError, Set };
  sandbox.self = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'src/workers/EngineerSpectralControls.js'), 'utf8'), sandbox);
  return sandbox.self.createEngineerFrameProcessor;
}

/** Drive the whole signal (batch lookahead like MLWorker); return in/out mags + diagnostics. */
function drive(factory, config, x) {
  const proc = factory(config, { bins: B, fftSize: N, hop: HOP, sampleRate: SR });
  const nF = Math.floor((x.length - N) / HOP) + 1;
  const all = new Float32Array(nF * B);
  for (let f = 0; f < nF; f++) all.set(frameMags(x, f * HOP), f * B);
  const out = new Float32Array(nF * B);
  const diags = [];
  const re = new Float32Array(B);
  const im = new Float32Array(B);
  for (let f = 0; f < nF; f++) {
    for (let k = 0; k < B; k++) { re[k] = all[f * B + k]; im[k] = 0; }
    proc.applyFrame(re, im, all, f * B, false, nF - f);
    out.set(re, f * B);
    diags.push(proc.getGuardDiagnostics());
  }
  return { nF, inp: all, out, diags };
}

const k0 = Math.ceil(3500 / (SR / N));
const k1 = Math.floor(9000 / (SR / N));
/** Sibilant-band (3.5-9 kHz) out/in energy, dB, over frames centred in the fricative. */
function fricBandDb(run, fx) {
  let eo = 0;
  let ei = 0;
  for (let f = 0; f < run.nF; f++) {
    if (!fx.fricMask[f * HOP + N / 2]) continue;
    for (let k = k0; k <= k1; k++) {
      eo += run.out[f * B + k] ** 2;
      ei += run.inp[f * B + k] ** 2;
    }
  }
  return 10 * Math.log10(eo / ei);
}

function harshen(fx, gainLin) {
  // Exaggerated sibilance: the clean fricative (bandpassed ~6.5 kHz /s/)
  // raised by gainLin on its annotated samples.
  return Float32Array.from(fx.mix, (v, i) => v + (fx.fricMask[i] ? (gainLin - 1) * fx.clean[i] : 0));
}

describe('sibilance de-esser — processor level (Podcast Clean snapshot)', () => {
  let factory;
  let fixtures;
  beforeAll(() => {
    factory = loadFactory();
    fixtures = buildFricativeFixtures();
  });

  test('normal sibilants keep their 3.5-9 kHz energy (fails on main: blanket shelf cut)', () => {
    for (const id of ['s-loud-f150', 's-quiet-f150', 'z-loud-f150', 'sh-loud-f150', 's-loud-f210']) {
      const fx = fixtures.find((f) => f.id === id);
      const db = fricBandDb(drive(factory, PODCAST_CLEAN, fx.mix), fx);
      // Normal sibilance sits below the de-esser threshold: no reduction
      // beyond 1 dB (one-pole smoothing and the attack/release ramps).
      expect({ id, db: db > -1 }).toEqual({ id, db: true });
    }
  });

  test('harsh sibilance (+12 dB at ~6.5 kHz): gain computer applied as designed, reduced vs normal, never past the cap', () => {
    // Measured on this branch (reported in the PR, not tuned): the +12 dB
    // fixtures measure a 6-10 dB sibilant-to-vowel ratio per frame, so the
    // 6 dB / 3:1 gain computer asks for 0-2.7 dB; the fricative-band
    // average lands at about -1.4 dB. That is a conservative de-esser.
    const measured = [];
    for (const id of ['s-loud-f150', 's-loud-f110', 'z-loud-f150']) {
      const fx = fixtures.find((f) => f.id === id);
      const normalDb = fricBandDb(drive(factory, PODCAST_CLEAN, fx.mix), fx);
      const run = drive(factory, PODCAST_CLEAN, harshen(fx, 4));
      const harshDb = fricBandDb(run, fx);
      expect(harshDb).toBeLessThan(normalDb);
      expect(harshDb).toBeLessThan(-1);
      measured.push({ id, normalDb: +normalDb.toFixed(2), harshDb: +harshDb.toFixed(2) });
      expect(harshDb).toBeGreaterThan(-(CAP_DB + 0.5));
      let engaged = 0;
      for (const d of run.diags) {
        if (!(d.confidence > 0)) continue;
        const want = Number.isFinite(d.sibilanceRatioDb)
          ? 10 ** (-Math.min(CAP_DB, Math.max(0, d.sibilanceRatioDb - 6) * (1 - 1 / 3)) / 20)
          : 1;
        expect(d.deEssGain).toBeCloseTo(want, 12);
        expect(d.deEssGain).toBeGreaterThanOrEqual(10 ** (-CAP_DB / 20) - 1e-12);
        if (d.deEssGain < 0.99) engaged++;
      }
      expect(engaged).toBeGreaterThan(0);
      // Normal sibilance never engages the gain computer.
      const normalRun = drive(factory, PODCAST_CLEAN, fx.mix);
      expect(Math.min(...normalRun.diags.map((d) => d.deEssGain))).toBe(1);
    }
    if (process.env.VIP_SIBILANCE_REPORT) console.log(JSON.stringify(measured));
  });

  test('non-sibilant material is untouched: guard-silent frames are bit-identical to guard off', () => {
    const off = { ...PODCAST_CLEAN, spectral: { ...PODCAST_CLEAN.spectral, fricativeGuard: 0 } };
    let compared = 0;
    for (const fx of fixtures.filter((f) => f.kind !== 'speech').concat(fixtures.find((f) => f.id === 's-loud-f150'))) {
      const on = drive(factory, PODCAST_CLEAN, fx.mix);
      const ref = drive(factory, off, fx.mix);
      // Gains are one-pole smoothed, so compare frames before the guard
      // first fires (controls: the whole file, guard never fires).
      const first = on.diags.findIndex((d) => d.confidence > 0);
      const end = first < 0 ? on.nF : first;
      if (end <= 3) continue; // guard fires at the start: nothing guard-silent to compare
      compared++;
      expect(Array.from(on.out.subarray(0, end * B))).toEqual(Array.from(ref.out.subarray(0, end * B)));
    }
    expect(compared).toBeGreaterThanOrEqual(4);
  });

  test('whisper presets keep the guard off (pinned goldens)', () => {
    const fx = fixtures.find((f) => f.id === 's-loud-f150');
    for (const profileId of ['whisper-boost', 'surveillance']) {
      const cfg = { ...PODCAST_CLEAN, standard: { ...PODCAST_CLEAN.standard, profileId } };
      expect(Math.max(...drive(factory, cfg, fx.mix).diags.map((d) => d.confidence))).toBe(0);
    }
    const whisperMode = { ...PODCAST_CLEAN, spectral: { ...PODCAST_CLEAN.spectral, whisperMode: 1 } };
    expect(Math.max(...drive(factory, whisperMode, fx.mix).diags.map((d) => d.confidence))).toBe(0);
  });
});

describe('sibilance de-esser — worker level (real MLWorker + bsrnn_vocals)', () => {
  jest.setTimeout(240000);
  let worker;
  let noEng;
  let TP;
  let fixtures;
  beforeAll(async () => {
    const { createMlWorker } = require('../scripts/quality/lib/mlworker-node.cjs');
    TP = await import('../src/core/TruePeakLimiter.js');
    worker = await createMlWorker();
    noEng = await createMlWorker({
      patchSource: (c) => c.replace("typeof self.createEngineerFrameProcessor === 'function'", 'false'),
    });
    fixtures = buildFricativeFixtures();
  });

  test('Engineer stage costs normal /s/ under 1 dB; harsh /s/ stays finite, same length, under the export ceiling', async () => {
    const opts = { modelIds: ['bsrnn_vocals'], processingConfig: PODCAST_CLEAN };
    for (const id of ['s-loud-f150']) {
      const fx = fixtures.find((f) => f.id === id);
      const full = (await worker.separate([Float32Array.from(fx.mix)], opts)).clean[0];
      const mask = (await noEng.separate([Float32Array.from(fx.mix)], opts)).clean[0];
      const engCost = M.bandEnergyDb(full, 4000, 8000, SR, 1024, fx.fricMask)
        - M.bandEnergyDb(mask, 4000, 8000, SR, 1024, fx.fricMask);
      expect({ id, engCostOk: engCost > -1 }).toEqual({ id, engCostOk: true });

      const harsh = harshen(fx, 4);
      const out = (await worker.separate([Float32Array.from(harsh)], opts)).clean[0];
      expect(out.length).toBe(harsh.length);
      expect(M.nonFinite(out)).toBe(0);
      // The +12 dB fixture input is itself hot, so the clean stem may sit
      // above the export ceiling; processing must not add peak level, and
      // the shipped export limiter must bring it under SAFETY_CEILING_DB.
      const db = (v) => 20 * Math.log10(Math.max(v, 1e-12));
      const inTp = db(TP.measureTruePeak([harsh]));
      const outTp = db(TP.measureTruePeak([out]));
      expect(outTp).toBeLessThanOrEqual(inTp + 0.1);
      const limited = await TP.limitTruePeak([out], SR, { yieldFn: async () => {} });
      expect(limited.channels[0].length).toBe(out.length);
      expect(M.nonFinite(limited.channels[0])).toBe(0);
      expect(db(TP.measureTruePeak(limited.channels))).toBeLessThanOrEqual(TP.SAFETY_CEILING_DB);
      if (process.env.VIP_SIBILANCE_REPORT) process.stdout.write(JSON.stringify({ id, engCost, inTp, outTp }) + '\n');
    }
  });
});
