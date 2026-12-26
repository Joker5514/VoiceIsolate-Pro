#!/usr/bin/env node
'use strict';
/**
 * DSP-02 fricative-preservation fixture set (LOCAL 2026-11-25).
 *
 * Annotated clean-reference fixtures for measuring fricative destruction
 * separately from overall speech level ("do not let an overall SI-SDR
 * improvement hide consonant destruction").
 *
 * Speech fixtures: VCV tokens — vowel, fricative, vowel, fricative, vowel —
 * with the fricative segment annotated sample-exactly. Eight phoneme
 * classes with distinct spectral shapes (not one generic burst):
 *   /s/ /z/  high-frequency sibilants (bandpass ~6.5 kHz)
 *   /ʃ/ /ʒ/  lower sibilants (bandpass ~3.2 kHz)
 *   /f/ /v/  weak flat broadband (wide bandpass ~3 kHz, low gain)
 *   /θ/ /ð/  weakest flat broadband (low gain)
 * Voiced variants (/z/ /ʒ/ /v/ /ð/) carry low-frequency voicing through
 * the fricative. Levels: quiet (vowel RMS -32 dBFS) and loud (-12 dBFS).
 * Voices: F0 110 / 150 / 210 Hz. Mix: clean + white noise at 5 dB SNR
 * (active-speech RMS), so the mask has noise to remove and the fricative
 * has something to survive.
 *
 * Non-speech controls (the fix must not just protect noise): hiss with
 * the /s/ shape but no vowel context, flat hiss, stationary HF noise
 * (constant 4-8 kHz, no onsets), and a white-noise burst. A guard that
 * protects these is over-protecting and fails the control check.
 *
 * All synthesis is deterministic (seeded PRNG). Clean reference + noisy
 * mix + sample masks are returned per fixture, so SI-SDR, ESTOI, and
 * band-energy metrics all have a ground truth.
 *
 *   node scripts/quality/fricative-fixtures.cjs [--list] [--json <path>]
 */
const fs = require('fs');
const path = require('path');
const S = require('./lib/signals.cjs');

const SR = 48000;
const DUR = 2.4;

/** RBJ constant-0-dB-peak band-pass biquad (same form as signals.cjs). */
function bandpass(f, bw, sr = SR) {
  const w = 2 * Math.PI * f / sr;
  const q = f / bw;
  const alpha = Math.sin(w) / (2 * q);
  const a0 = 1 + alpha;
  return { b0: alpha / a0, b2: -alpha / a0, a1: (-2 * Math.cos(w)) / a0, a2: (1 - alpha) / a0 };
}

function applyBiquad(x, c) {
  const y = new Float32Array(x.length);
  let x1 = 0; let x2 = 0; let y1 = 0; let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = c.b0 * x[i] + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v;
    y[i] = v;
  }
  return y;
}

/** Phoneme table: spectral shape + relative fricative level. */
const PHONEMES = {
  s: { label: '/s/', bp: [6500, 3500], gain: 0.50, voiced: false },
  z: { label: '/z/', bp: [6500, 3500], gain: 0.45, voiced: true },
  sh: { label: '/ʃ/', bp: [3200, 2200], gain: 0.55, voiced: false },
  zh: { label: '/ʒ/', bp: [3200, 2200], gain: 0.50, voiced: true },
  f: { label: '/f/', bp: [3000, 5000], gain: 0.20, voiced: false },
  v: { label: '/v/', bp: [3000, 5000], gain: 0.18, voiced: true },
  th: { label: '/θ/', bp: [4200, 5000], gain: 0.13, voiced: false },
  dh: { label: '/ð/', bp: [4200, 5000], gain: 0.12, voiced: true },
};

const VOWEL_A = [730, 1090, 2440];
const VOWEL_I = [270, 2290, 3010];
const FORMANT_BW = [90, 110, 160];
const FORMANT_GAIN = [1, 0.6, 0.35];

// 1/h^1.2 per harmonic, precomputed once: Math.pow in the per-sample
// harmonic loop dominated fixture synthesis (and is far slower inside
// Jest's vm realm, which made the fricative suites look hung). Values are
// the exact doubles Math.pow(h, 1.2) returns, so fixtures are bit-identical.
const HARMONIC_AMP = Array.from({ length: 129 }, (_, h) => (h === 0 ? 0 : 1 / Math.pow(h, 1.2)));

/** Harmonic complex (band-limited sawtooth) through 3 formant bandpasses. */
// Vowel synthesis is seed-independent (the PRNG is only handed back to the
// caller), and the same (length, f0, formants) segment recurs across most
// fixtures — cache it. Cached signals are read-only for callers (they copy
// samples into the fixture buffer), so results stay bit-identical.
const vowelSegmentCache = new Map();

function vowelSegment(n, f0, formants, seed) {
  const rand = S.prng(seed);
  const cacheKey = `${n}|${f0}|${formants.join(',')}`;
  const cached = vowelSegmentCache.get(cacheKey);
  if (cached) return { signal: cached, rand };
  const src = new Float32Array(n);
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = f0 * (1 + 0.03 * Math.sin(2 * Math.PI * 3.1 * t));
    phase += f / SR;
    if (phase >= 1) phase -= 1;
    const H = Math.floor(7000 / f);
    let v = 0;
    for (let h = 1; h <= H; h++) v += Math.sin(2 * Math.PI * h * phase) * HARMONIC_AMP[h];
    src[i] = v * 0.35;
  }
  const out = new Float32Array(n);
  formants.forEach((fc, k) => {
    const c = bandpass(fc, FORMANT_BW[k]);
    const y = applyBiquad(src, c);
    for (let i = 0; i < n; i++) out[i] += y[i] * FORMANT_GAIN[k];
  });
  vowelSegmentCache.set(cacheKey, out);
  return { signal: out, rand };
}

/** Shaped fricative noise (optionally with low-frequency voicing). */
function fricativeSegment(n, phoneme, f0, seed) {
  const p = PHONEMES[phoneme];
  const rand = S.prng(seed);
  const noise = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let u = 0;
    while (u === 0) u = rand();
    noise[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  }
  const shaped = applyBiquad(noise, bandpass(p.bp[0], p.bp[1]));
  // 10 ms raised-cosine onset/offset ramps (no clicks).
  const ramp = Math.round(0.01 * SR);
  for (let i = 0; i < ramp; i++) {
    const w = 0.5 * (1 - Math.cos(Math.PI * i / ramp));
    shaped[i] *= w;
    shaped[n - 1 - i] *= w;
  }
  if (p.voiced) {
    // Voicing: low-frequency harmonic complex at 0.25x the noise level.
    let phase = 0;
    for (let i = 0; i < n; i++) {
      phase += f0 / SR;
      if (phase >= 1) phase -= 1;
      let v = 0;
      for (let h = 1; h <= 4; h++) v += Math.sin(2 * Math.PI * h * phase) / h;
      shaped[i] += v * 0.09;
    }
  }
  return shaped;
}

function rmsOver(x, from, to) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

/**
 * Build one VCV speech fixture.
 * Timeline (2.4 s): 0.10-0.70 vowel A, 0.70-0.88 fricative, 0.88-1.50 vowel
 * I, 1.50-1.68 fricative, 1.68-2.30 vowel A. Two fricative tokens.
 */
function buildSpeechFixture(phoneme, level, f0, seed) {
  const p = PHONEMES[phoneme];
  const n = Math.round(DUR * SR);
  const clean = new Float32Array(n);
  const fricMask = new Uint8Array(n);
  const speechMask = new Uint8Array(n);
  const segments = [
    { from: 0.10, to: 0.70, kind: 'vowel', formants: VOWEL_A },
    { from: 0.70, to: 0.88, kind: 'fric' },
    { from: 0.88, to: 1.50, kind: 'vowel', formants: VOWEL_I },
    { from: 1.50, to: 1.68, kind: 'fric' },
    { from: 1.68, to: 2.30, kind: 'vowel', formants: VOWEL_A },
  ];
  // Vowel RMS target first (fricative level is relative to it).
  const vowelDb = level === 'loud' ? -12 : -32;
  const vowelTarget = Math.pow(10, vowelDb / 20);
  for (const seg of segments) {
    const from = Math.round(seg.from * SR);
    const to = Math.round(seg.to * SR);
    if (seg.kind === 'vowel') {
      const { signal } = vowelSegment(to - from, f0, seg.formants, seed + from);
      // Scale this vowel segment to the target RMS.
      const r = rmsOver(signal, 0, signal.length);
      const g = r > 0 ? vowelTarget / r : 0;
      for (let i = from; i < to; i++) {
        clean[i] += signal[i - from] * g;
        speechMask[i] = 1;
      }
    } else {
      const shaped = fricativeSegment(to - from, phoneme, f0, seed + from);
      const r = rmsOver(shaped, 0, shaped.length);
      const g = r > 0 ? (vowelTarget * p.gain) / r : 0;
      for (let i = from; i < to; i++) {
        clean[i] += shaped[i - from] * g;
        fricMask[i] = 1;
        speechMask[i] = 1;
      }
    }
  }
  // 5 ms crossfade-free joins are fine: segments abut at zero crossings of
  // the ramps (fricative ramps start/end at 0; vowel onsets are low).
  const { mix } = S.mixAtSnr(clean, S.whiteNoise(n, seed + 999), 5, speechMask);
  return {
    id: `${phoneme}-${level}-f${f0}`,
    phoneme,
    phonemeLabel: p.label,
    level,
    f0,
    kind: 'speech',
    position: 'vcv',
    clean,
    mix,
    fricMask,
    speechMask,
    fricSamples: [Math.round(0.70 * SR), Math.round(0.88 * SR)],
  };
}

/**
 * Build one single-token position fixture: the fricative is word-initial
 * (after leading silence, vowel follows), post-pause (vowel, 400 ms
 * silence, fricative, vowel), or recording-start (fricative at sample 0,
 * vowel follows). The preceding vowel is >300 ms back or absent, so the
 * existing guard's past-vowel context cannot fire — only a following
 * vowel can confirm these. One token per fixture keeps the annotated
 * fricative mask exactly the token under test.
 * Timelines (2.4 s):
 *   word-initial:    silence 0-0.10, fric 0.10-0.28, vowel 0.28-1.50
 *   post-pause:      vowel 0.10-0.70, silence 0.70-1.10, fric 1.10-1.28, vowel 1.28-1.90
 *   recording-start: fric 0.00-0.18, vowel 0.18-0.80
 */
function buildPositionFixture(phoneme, level, f0, position, seed) {
  const p = PHONEMES[phoneme];
  const n = Math.round(DUR * SR);
  const clean = new Float32Array(n);
  const fricMask = new Uint8Array(n);
  const speechMask = new Uint8Array(n);
  const vowelDb = level === 'loud' ? -12 : -32;
  const vowelTarget = Math.pow(10, vowelDb / 20);
  let fricFrom;
  let fricTo;
  let segments;
  if (position === 'word-initial') {
    fricFrom = 0.10;
    fricTo = 0.28;
    segments = [
      { from: 0.10, to: 0.28, kind: 'fric' },
      { from: 0.28, to: 1.50, kind: 'vowel', formants: VOWEL_A },
    ];
  } else if (position === 'post-pause') {
    fricFrom = 1.10;
    fricTo = 1.28;
    segments = [
      { from: 0.10, to: 0.70, kind: 'vowel', formants: VOWEL_A },
      { from: 1.10, to: 1.28, kind: 'fric' },
      { from: 1.28, to: 1.90, kind: 'vowel', formants: VOWEL_I },
    ];
  } else if (position === 'recording-start') {
    fricFrom = 0.00;
    fricTo = 0.18;
    segments = [
      { from: 0.00, to: 0.18, kind: 'fric' },
      { from: 0.18, to: 0.80, kind: 'vowel', formants: VOWEL_A },
    ];
  } else {
    throw new Error(`unknown position ${position}`);
  }
  for (const seg of segments) {
    const from = Math.round(seg.from * SR);
    const to = Math.round(seg.to * SR);
    if (seg.kind === 'vowel') {
      const { signal } = vowelSegment(to - from, f0, seg.formants, seed + from);
      const r = rmsOver(signal, 0, signal.length);
      const g = r > 0 ? vowelTarget / r : 0;
      for (let i = from; i < to; i++) {
        clean[i] += signal[i - from] * g;
        speechMask[i] = 1;
      }
    } else {
      const shaped = fricativeSegment(to - from, phoneme, f0, seed + from);
      const r = rmsOver(shaped, 0, shaped.length);
      const g = r > 0 ? (vowelTarget * p.gain) / r : 0;
      for (let i = from; i < to; i++) {
        clean[i] += shaped[i - from] * g;
        fricMask[i] = 1;
        speechMask[i] = 1;
      }
    }
  }
  const { mix } = S.mixAtSnr(clean, S.whiteNoise(n, seed + 999), 5, speechMask);
  return {
    id: `${phoneme}-${level}-f${f0}-${position}`,
    phoneme,
    phonemeLabel: p.label,
    level,
    f0,
    kind: 'speech',
    position,
    clean,
    mix,
    fricMask,
    speechMask,
    fricSamples: [Math.round(fricFrom * SR), Math.round(fricTo * SR)],
  };
}

/** Non-speech controls: same HF energy, no vowel context, no onsets. */
function buildControlFixture(kind, seed) {
  const n = Math.round(DUR * SR);
  const rand = S.prng(seed);
  let clean;
  let band = [3500, 9000];
  if (kind === 'hiss-s') {
    const noise = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let u = 0;
      while (u === 0) u = rand();
      noise[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    }
    clean = applyBiquad(noise, bandpass(6500, 3500));
    // Gate to 0.60 s in the middle (a hiss event, no speech around it).
    const from = Math.round(0.9 * SR);
    const to = Math.round(1.5 * SR);
    const gated = new Float32Array(n);
    for (let i = from; i < to; i++) gated[i] = clean[i];
    clean = gated;
  } else if (kind === 'hiss-flat') {
    clean = S.whiteNoise(n, seed);
    const from = Math.round(0.9 * SR);
    const to = Math.round(1.5 * SR);
    const gated = new Float32Array(n);
    for (let i = from; i < to; i++) gated[i] = clean[i] * 0.3;
    clean = gated;
    band = [1000, 9000];
  } else if (kind === 'hf-stationary') {
    // Constant 4-8 kHz noise for the whole fixture: no onset at all.
    const noise = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let u = 0;
      while (u === 0) u = rand();
      noise[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    }
    clean = applyBiquad(noise, bandpass(6000, 4000));
    band = [3500, 9000];
  } else { // 'white-burst'
    clean = S.whiteNoise(n, seed);
    const from = Math.round(0.9 * SR);
    const to = Math.round(1.5 * SR);
    const gated = new Float32Array(n);
    for (let i = from; i < to; i++) gated[i] = clean[i] * 0.5;
    clean = gated;
    band = [1000, 12000];
  }
  S.normalizeRms(clean, -20);
  const mask = new Uint8Array(n);
  const from = Math.round(0.9 * SR);
  const to = kind === 'hf-stationary' ? n : Math.round(1.5 * SR);
  for (let i = from; i < to; i++) mask[i] = 1;
  // Controls are measured against their own mix (input): the "clean" is
  // the control signal itself; the mix adds nothing (the control IS the
  // noise to suppress). Attenuation = out vs in on the mask.
  return {
    id: `control-${kind}`,
    phoneme: kind,
    phonemeLabel: kind,
    level: 'control',
    f0: 0,
    kind: 'control',
    position: 'control',
    clean,
    mix: clean.slice(),
    fricMask: mask,
    speechMask: mask,
    controlBand: band,
    fricSamples: [from, to],
  };
}

/** False-positive control for the future-vowel path: an /s/-shaped hiss
 * (0.60 s, same bandpass as hiss-s) immediately before a vowel. A guard
 * that confirms fricatives from a following vowel must NOT protect this:
 * the HF event has been running ~600 ms — far longer than any fricative —
 * so the HF-run cap must block it even though a vowel follows. */
function buildHissBeforeVowelControl(seed) {
  const n = Math.round(DUR * SR);
  const rand = S.prng(seed);
  const noise = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let u = 0;
    while (u === 0) u = rand();
    noise[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  }
  const hiss = applyBiquad(noise, bandpass(6500, 3500));
  const clean = new Float32Array(n);
  const hissFrom = Math.round(0.50 * SR);
  const hissTo = Math.round(1.10 * SR);
  for (let i = hissFrom; i < hissTo; i++) clean[i] += hiss[i];
  S.normalizeRms(clean, -20);
  // Vowel after the hiss (loud, f0 150) — the following-vowel bait.
  const { signal } = vowelSegment(Math.round(0.60 * SR), 150, VOWEL_A, seed + 7);
  const vowelTarget = Math.pow(10, -12 / 20);
  const r = rmsOver(signal, 0, signal.length);
  const g = r > 0 ? vowelTarget / r : 0;
  const vowelFrom = Math.round(1.10 * SR);
  for (let i = 0; i < signal.length; i++) clean[vowelFrom + i] += signal[i] * g;
  const mask = new Uint8Array(n);
  for (let i = hissFrom; i < hissTo; i++) mask[i] = 1;
  return {
    id: 'control-hiss-before-vowel',
    phoneme: 'hiss-before-vowel',
    phonemeLabel: 'hiss-before-vowel',
    level: 'control',
    f0: 0,
    kind: 'control',
    position: 'control',
    clean,
    mix: clean.slice(),
    fricMask: mask,
    speechMask: mask,
    controlBand: [3500, 9000],
    fricSamples: [hissFrom, hissTo],
  };
}

/** One-frame-dip control (LM Arena P2 on merged #979): the same /s/-shaped
 * hiss before a vowel, but with exactly one STFT frame's worth of the hiss
 * replaced by low-frequency noise centred at 0.90 s. That frame's hfRatio
 * drops below the 0.75 strong threshold, which resets BOTH run counters
 * (fricHfRunFrames and futureHfRun): a frame just after the dip then has
 * a short past run and a short future run (the hiss ends at the vowel),
 * so it may fire even though it sits in the middle of a 600 ms hiss.
 * The dip is one hop (1024 samples) of LF noise at the hiss's RMS — a
 * spectral dip, not a level dip. Neighbouring frames see the dip only at
 * their Hann window edges, so (to be confirmed by measurement) exactly
 * one frame dips. MEASURED 2026-12-01 (probe /tmp/dip-probe.cjs, seed
 * 4101): the guard DOES fire — the dip frame itself fires at 0.50
 * (its own hfRatio 0.517 > LO with a zeroed run and a vowel ahead) and
 * the 8 frames after the dip fire at 1.00 (past run reset, future run
 * 7..0, vowel in range), while the pre-dip hiss stays blocked
 * (conf 0.00, total run 20 > 17). So a one-frame dropout lets the guard
 * protect ~180 ms of hiss tail. NOT wired into any test (it would fail)
 * and NOT fixed here: the fix is a smoothed run counter / hysteresis,
 * a behavior change for a follow-up PR. This builder is kept so that
 * follow-up starts from the measured fixture. */
function buildHissOneFrameDipControl(seed) {
  const HOP = 1024;
  const n = Math.round(DUR * SR);
  const rand = S.prng(seed);
  const noise = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let u = 0;
    while (u === 0) u = rand();
    noise[i] = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
  }
  const hiss = applyBiquad(noise, bandpass(6500, 3500));
  const clean = new Float32Array(n);
  const hissFrom = Math.round(0.50 * SR);
  const hissTo = Math.round(1.10 * SR);
  for (let i = hissFrom; i < hissTo; i++) clean[i] += hiss[i];
  // One-frame dip: one hop of low-frequency noise centred at 0.90 s.
  // One-pole lowpass (a = 0.1, cutoff ~750 Hz at 48 kHz): the dip frame
  // is LF-dominated, so its hfRatio collapses while its level stays at
  // the hiss's RMS.
  const dipCentre = Math.round(0.90 * SR);
  const dipFrom = dipCentre - HOP / 2;
  const dipTo = dipCentre + HOP / 2;
  const dip = new Float32Array(dipTo - dipFrom);
  let lp = 0;
  for (let i = 0; i < dip.length; i++) {
    let u = 0;
    while (u === 0) u = rand();
    const w = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
    lp += 0.1 * (w - lp);
    dip[i] = lp;
  }
  const hissRms = rmsOver(clean, dipFrom, dipTo);
  const dipRms = rmsOver(dip, 0, dip.length);
  const g = dipRms > 0 ? hissRms / dipRms : 0;
  for (let i = dipFrom; i < dipTo; i++) clean[i] = dip[i - dipFrom] * g;
  S.normalizeRms(clean, -20);
  // Vowel after the hiss (loud, f0 150) — the following-vowel bait.
  const { signal } = vowelSegment(Math.round(0.60 * SR), 150, VOWEL_A, seed + 7);
  const vowelTarget = Math.pow(10, -12 / 20);
  const r = rmsOver(signal, 0, signal.length);
  const gv = r > 0 ? vowelTarget / r : 0;
  const vowelFrom = Math.round(1.10 * SR);
  for (let i = 0; i < signal.length; i++) clean[vowelFrom + i] += signal[i] * gv;
  const mask = new Uint8Array(n);
  for (let i = hissFrom; i < hissTo; i++) mask[i] = 1;
  return {
    id: 'control-hiss-one-frame-dip',
    phoneme: 'hiss-one-frame-dip',
    phonemeLabel: 'hiss-one-frame-dip',
    level: 'control',
    f0: 0,
    kind: 'control',
    position: 'control',
    clean,
    mix: clean.slice(),
    fricMask: mask,
    speechMask: mask,
    controlBand: [3500, 9000],
    fricSamples: [hissFrom, hissTo],
    dipSamples: [dipFrom, dipTo],
  };
}

/** False-positive control for the future-vowel path, weak-HF edition:
 * flat white noise (hfRatio ~0.59-0.71 — WEAK, below the 0.75 strong
 * threshold) for 0.60 s immediately before a vowel. The HF-run cap counts
 * only STRONG frames, so a weak event like this borrows the
 * future-vowel confirmation: the guard fires on it even though it is
 * steady background noise, not a fricative.
 *
 * Nit 1 (ChatGPT on PR #979): the two cap tightenings that could block
 * it were both tried and REJECTED with measurements (see
 * dsp02-nit-fixes-2026-12-01.md). Counting weak frames in the run blocks
 * this control but collapses post-pause protection (processor confidence
 * 1.00 -> 0.08 on every post-pause fixture, including /s/); lowering the
 * strong threshold to 0.65 changes nothing (the control still fires at
 * 1.00, because its hfRatio sits mostly below 0.65). Weak steady noise
 * and a weak fricative after a noisy pause measure the same hfRatio
 * range, so no cap tweak can separate them in the guard's feature space.
 * This control therefore pins the BOUNDED residual, not a fix: the
 * borrowing is contained to the 350 ms lookahead window before the vowel
 * (processor test) and costs 1.00 dB of suppression on this control
 * (worker test, bound 3 dB) — the same class as the design's accepted
 * post-vocalic noise protection. A structural fix (e.g. an HF-onset
 * detector) is future work, not a cap tweak. */
function buildWeakNoiseBeforeVowelControl(seed) {
  const n = Math.round(DUR * SR);
  const noise = S.whiteNoise(n, seed);
  const clean = new Float32Array(n);
  const noiseFrom = Math.round(0.50 * SR);
  const noiseTo = Math.round(1.10 * SR);
  for (let i = noiseFrom; i < noiseTo; i++) clean[i] += noise[i];
  S.normalizeRms(clean, -20);
  // Vowel after the noise (loud, f0 150) — the following-vowel bait.
  const { signal } = vowelSegment(Math.round(0.60 * SR), 150, VOWEL_A, seed + 7);
  const vowelTarget = Math.pow(10, -12 / 20);
  const r = rmsOver(signal, 0, signal.length);
  const g = r > 0 ? vowelTarget / r : 0;
  const vowelFrom = Math.round(1.10 * SR);
  for (let i = 0; i < signal.length; i++) clean[vowelFrom + i] += signal[i] * g;
  const mask = new Uint8Array(n);
  for (let i = noiseFrom; i < noiseTo; i++) mask[i] = 1;
  return {
    id: 'control-weak-noise-before-vowel',
    phoneme: 'weak-noise-before-vowel',
    phonemeLabel: 'weak-noise-before-vowel',
    level: 'control',
    f0: 0,
    kind: 'control',
    position: 'control',
    clean,
    mix: clean.slice(),
    fricMask: mask,
    speechMask: mask,
    controlBand: [1000, 9000],
    fricSamples: [noiseFrom, noiseTo],
  };
}

/**
 * Boundary-sweep fixture (nit 3, ChatGPT on PR #979; batch-size fix,
 * follow-up to #979): a 12 s signal of /s/ loud tokens (180 ms fricative
 * + 320 ms vowel, >= 400 ms silence gap between tokens so the past-vowel
 * path can never confirm a token). One token — the boundary token —
 * straddles the worker's first batch boundary: its fricative ends
 * exactly where the next batch starts, so only the cross-batch
 * lookahead can confirm its tail frames.
 *
 * The boundary is DERIVED, not assumed: the caller passes the runtime
 * batch size in frames (`boundaryFrame`, from the worker's own
 * effectiveBatchFrames via the quality harness — see
 * mlworker-node.cjs `batchFramesFor`). The fixture maps it into real
 * time through the worker's frame geometry: worker frame f covers
 * [f*hop − pad, f*hop − pad + N), hop = 1024, pad = N − hop = 3072,
 * N = 4096 (the worker reflection-pads by N − hop), so frame f's
 * CENTRE is f*hop − pad + N/2. The boundary token's fricative ends
 * exactly at the centre of the first frame of the next batch
 * (boundaryFrame*hop − pad + N/2). The centre is the honest anchor,
 * not the frame start: the guard reads a frame's whole spectrum, and
 * at the frame start the vowel's first half would still sit inside
 * batch 1's last frames' windows. At the centre, the most vowel any
 * batch-1 frame's window holds is 25% (frame boundaryFrame−1), which
 * cannot read as a vowel frame — so no fricative frame can fire
 * without nextMags. Passing the wrong batch size silently de-fangs
 * the test — this fixture previously hardcoded 192 while the real
 * batch size was 384, so the "boundary" token sat entirely inside
 * the first batch and the test passed with the lookahead disabled
 * (PR #979 round 16, Issue A) — so a missing/invalid boundaryFrame
 * throws instead of building a grid that tests nothing. (The first
 * version of this fix anchored on the frame start,
 * boundaryFrame*hop − pad, which is 2 frames early; the nextMags-null
 * mutation check is the arbiter, not this comment.)
 *
 * Token slots sit on a 0.90 s grid centred on the boundary token
 * (fricative end == boundary time), keeping >= 400 ms of silence
 * between tokens. Returns the signal plus one mask per token and the
 * boundary frame it was built for.
 */
function buildBoundarySweepFixture(seed = 9101, boundaryFrame) {
  if (!Number.isInteger(boundaryFrame) || boundaryFrame <= 0) {
    throw new Error(
      '[fricative-fixtures] buildBoundarySweepFixture requires the runtime batch size in frames (boundaryFrame) — see mlworker-node.cjs batchFramesFor; refusing to build a sweep against an assumed boundary.',
    );
  }
  const HOP = 1024;
  const N = 4096;
  const PAD = N - HOP; // the worker's reflection pad, in samples
  const dur = 12.0;
  const n = Math.round(dur * SR);
  const clean = new Float32Array(n);
  const speechMask = new Uint8Array(n);
  const vowelTarget = Math.pow(10, -12 / 20);
  const p = PHONEMES.s;
  // The boundary token's fricative ends exactly at the CENTRE of the
  // first frame of the next batch (see the doc comment above): the
  // vowel's first sample is that centre, so its fricative frames are
  // all in batch 1 and its vowel frames all in batch 2.
  const boundarySample = boundaryFrame * HOP - PAD + N / 2;
  const boundarySec = boundarySample / SR;
  const boundaryFricFrom = boundarySec - 0.18;
  const starts = [];
  for (let k = -20; k <= 20; k++) {
    const s = boundaryFricFrom + k * 0.90;
    if (s >= 0.10 && s <= 11.50) starts.push({ start: s, boundary: k === 0 });
  }
  const tokens = [];
  for (let i = 0; i < starts.length; i++) {
    const fricFrom = starts[i].start;
    const fricTo = fricFrom + 0.18;
    const vowelTo = fricTo + 0.32;
    const fric = fricativeSegment(Math.round(0.18 * SR), 's', 150, seed + i * 31);
    const rf = rmsOver(fric, 0, fric.length);
    const gf = rf > 0 ? (vowelTarget * p.gain) / rf : 0;
    const fricMask = new Uint8Array(n);
    for (let j = Math.round(fricFrom * SR); j < Math.round(fricTo * SR); j++) {
      clean[j] += fric[j - Math.round(fricFrom * SR)] * gf;
      fricMask[j] = 1;
      speechMask[j] = 1;
    }
    const { signal } = vowelSegment(Math.round(0.32 * SR), 150, VOWEL_A, seed + i * 31 + 7);
    const rv = rmsOver(signal, 0, signal.length);
    const gv = rv > 0 ? vowelTarget / rv : 0;
    for (let j = Math.round(fricTo * SR); j < Math.round(vowelTo * SR); j++) {
      clean[j] += signal[j - Math.round(fricTo * SR)] * gv;
      speechMask[j] = 1;
    }
    tokens.push({
      id: `sweep-token-${i}`,
      fricMask,
      fricSamples: [Math.round(fricFrom * SR), Math.round(fricTo * SR)],
      boundary: starts[i].boundary,
    });
  }
  const { mix } = S.mixAtSnr(clean, S.whiteNoise(n, seed + 999), 5, speechMask);
  return {
    id: 'boundary-sweep-s-loud',
    phoneme: 's',
    phonemeLabel: '/s/',
    level: 'loud',
    f0: 150,
    kind: 'speech',
    position: 'sweep',
    clean,
    mix,
    speechMask,
    tokens,
    boundaryFrame,
  };
}

let cachedFixtures = null;

// Synthesis is plain numeric loops, which run >10x slower inside Jest's
// vm realm than in plain Node (measured Dec 26: 33.7 s vs 2.1 s for the
// set) — three suites building it twice each made full Jest look hung.
// So the set is synthesized once in a plain-Node child process and cached
// on disk (keyed by this file + signals.cjs content); suites then just
// read it back. Any cache failure falls back to in-process synthesis.
// VIP_FIXTURES_NO_CACHE=1 disables the disk cache.
const FIXTURE_ARRAY_FIELDS = [
  ['clean', Float32Array], ['mix', Float32Array],
  ['fricMask', Uint8Array], ['speechMask', Uint8Array],
];

function fixtureCacheFile() {
  const crypto = require('crypto');
  const os = require('os');
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(__filename));
  h.update(fs.readFileSync(path.join(__dirname, 'lib', 'signals.cjs')));
  return path.join(os.tmpdir(), `vip-fricative-fixtures-${h.digest('hex').slice(0, 16)}.bin`);
}

function writeFixtureCache(file, fixtures) {
  const meta = fixtures.map((f) => ({
    id: f.id, phoneme: f.phoneme, phonemeLabel: f.phonemeLabel, level: f.level,
    f0: f.f0, kind: f.kind, position: f.position, fricSamples: f.fricSamples,
    lengths: FIXTURE_ARRAY_FIELDS.map(([k]) => f[k].length),
  }));
  const header = Buffer.from(JSON.stringify(meta), 'utf8');
  const parts = [Buffer.alloc(4), header];
  parts[0].writeUInt32LE(header.length, 0);
  for (const f of fixtures) {
    for (const [k] of FIXTURE_ARRAY_FIELDS) {
      parts.push(Buffer.from(f[k].buffer, f[k].byteOffset, f[k].byteLength));
    }
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, Buffer.concat(parts));
  try { fs.renameSync(tmp, file); } catch { try { fs.unlinkSync(tmp); } catch { /* raced */ } }
}

function readFixtureCache(file) {
  const buf = fs.readFileSync(file);
  const headerLen = buf.readUInt32LE(0);
  const meta = JSON.parse(buf.toString('utf8', 4, 4 + headerLen));
  let off = 4 + headerLen;
  return meta.map((m) => {
    const f = { ...m };
    delete f.lengths;
    FIXTURE_ARRAY_FIELDS.forEach(([k, Type], i) => {
      const len = m.lengths[i];
      const bytes = len * Type.BYTES_PER_ELEMENT;
      // Copy out of the file buffer so arrays own their storage.
      f[k] = new Type(buf.buffer.slice(buf.byteOffset + off, buf.byteOffset + off + bytes));
      off += bytes;
    });
    return f;
  });
}

function buildFricativeFixtures() {
  // Memoized: suites build the set once per describe block, and synthesis
  // is the expensive part. Callers treat fixtures as read-only (the worker
  // harness copies channel data before processing).
  if (cachedFixtures) return cachedFixtures;
  if (!process.env.VIP_FIXTURES_NO_CACHE && !process.env.VIP_FIXTURES_CHILD) {
    try {
      const file = fixtureCacheFile();
      if (!fs.existsSync(file)) {
        const { spawnSync } = require('child_process');
        const script = `process.env.VIP_FIXTURES_CHILD='1';`
          + `const m=require(${JSON.stringify(__filename)});`
          + `m.__writeFixtureCache(${JSON.stringify(file)});`;
        spawnSync(process.execPath, ['-e', script], { stdio: 'inherit', timeout: 120000 });
      }
      if (fs.existsSync(file)) {
        cachedFixtures = readFixtureCache(file);
        return cachedFixtures;
      }
    } catch { /* fall through to in-process synthesis */ }
  }
  const fixtures = [];
  let seed = 4101;
  for (const phoneme of Object.keys(PHONEMES)) {
    for (const level of ['quiet', 'loud']) {
      fixtures.push(buildSpeechFixture(phoneme, level, 150, seed));
      seed += 17;
    }
  }
  // Extra voices on the loud sibilants (the defect stratum).
  for (const phoneme of ['s', 'sh']) {
    for (const f0 of [110, 210]) {
      fixtures.push(buildSpeechFixture(phoneme, 'loud', f0, seed));
      seed += 17;
    }
  }
  // Word-initial / post-pause / recording-start: one token per fixture,
  // all 8 phonemes x both levels, f0 150. The preceding vowel is >300 ms
  // back or absent, so only a following vowel can confirm these.
  for (const position of ['word-initial', 'post-pause', 'recording-start']) {
    for (const phoneme of Object.keys(PHONEMES)) {
      for (const level of ['quiet', 'loud']) {
        fixtures.push(buildPositionFixture(phoneme, level, 150, position, seed));
        seed += 17;
      }
    }
  }
  for (const kind of ['hiss-s', 'hiss-flat', 'hf-stationary', 'white-burst']) {
    fixtures.push(buildControlFixture(kind, seed));
    seed += 17;
  }
  fixtures.push(buildHissBeforeVowelControl(seed));
  seed += 17;
  fixtures.push(buildWeakNoiseBeforeVowelControl(seed));
  cachedFixtures = fixtures;
  return fixtures;
}

if (require.main === module) {
  const fixtures = buildFricativeFixtures();
  if (process.argv.includes('--list')) {
    for (const f of fixtures) {
      console.log(`${f.id}  ${f.kind}  ${f.phonemeLabel}  ${f.level}  f0=${f.f0}`);
    }
    console.log(`${fixtures.length} fixtures`);
  }
  const jsonIdx = process.argv.indexOf('--json');
  if (jsonIdx >= 0) {
    const out = {
      generatedAt: new Date().toISOString(),
      sampleRate: SR,
      durationSec: DUR,
      fixtures: fixtures.map((f) => ({
        id: f.id, phoneme: f.phoneme, level: f.level, f0: f.f0, kind: f.kind,
        fricSamples: f.fricSamples,
      })),
    };
    fs.writeFileSync(process.argv[jsonIdx + 1], `${JSON.stringify(out, null, 2)}\n`);
    console.log(`wrote ${process.argv[jsonIdx + 1]} (${fixtures.length} fixtures)`);
  }
}

module.exports = {
  buildFricativeFixtures, buildBoundarySweepFixture, buildHissOneFrameDipControl, PHONEMES, SR, DUR,
  __writeFixtureCache: (file) => writeFixtureCache(file, buildFricativeFixtures()),
};
