'use strict';
/**
 * whisper-in-club-regression.test.js — QA lane 5/5, 2026-12-22.
 *
 * Drop-in target: tests/whisper-in-club-regression.test.js (Jest, node env,
 * CommonJS like tests/hybrid-route.test.js). Also runnable standalone:
 *   node whisper-in-club-regression.test.js
 * Standalone mode resolves src/ from ../../voiceisolate-100/repo when the
 * in-repo relative path is absent; in-repo it uses ../src/... unchanged.
 *
 * WHAT THIS PROVES / DOES NOT PROVE
 * - Synthetic, deterministic fixtures only. No model is executed here.
 * - `oracleCascade` is an ideal-ratio-mask UPPER BOUND using the known
 *   speech/bed stems. It validates the SI-SDR harness, the SNR ladder and
 *   the cascade ordering claim ("stage2 must not undo stage1 on an
 *   instrumental bed"). It is NOT evidence HTD/GTCRN/DFN3 achieve these
 *   numbers. When a real worker lands, replace oracleCascade's output with
 *   worker stems and keep the same thresholds as a regression floor
 *   (re-baseline once, with measured numbers, in the PR that wires it).
 * - Routing assertions run the REAL src/core/HybridRoute.js.
 * - Sung-bed case encodes the target-speaker limit: a generic
 *   "keep speech-band harmonics" separator cannot tell a whispered target
 *   from a sung bed in the same band. Any claim of whisper recovery over a
 *   sung bed needs target-speaker conditioning (enrollment), not a bigger
 *   separator. This test asserts the ceiling, not a pass.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function loadSrc(rel) {
  const candidates = [
    path.join(__dirname, '..', rel), // dropped into tests/
    path.join(__dirname, '..', '..', 'voiceisolate-100', 'repo', rel), // qa/ standalone
  ];
  for (const c of candidates) if (fs.existsSync(c)) return require(c);
  throw new Error(`cannot resolve ${rel} from ${__dirname}`);
}
const { analyzeHybridRoute } = loadSrc('src/core/HybridRoute.js');
const { DEFAULT_ML_MODEL_IDS } = loadSrc('src/core/ml-defaults.js');
const { HTD11K } = loadSrc('src/core/Htd11kSeparator.js');

const SR = 48000;
const DUR = 2; // seconds
const N = SR * DUR;

/* ---------------- deterministic PRNG ---------------- */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000 * 2 - 1;
  };
}

/* ---------------- synthetic sources ---------------- */
/** Whisper-like target: aperiodic (noise) bursts, syllable envelope, no f0. */
function whisperLike(seed = 7) {
  const rand = rng(seed);
  const out = new Float32Array(N);
  let lp = 0;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const syllable = Math.max(0, Math.sin(2 * Math.PI * 3.1 * t)) ** 2; // ~3 syl/s
    const phrase = (t % 1.0) < 0.72 ? 1 : 0.05; // pauses between phrases
    lp += 0.18 * (rand() - lp); // crude band-limiting (whisper = shaped noise)
    out[i] = lp * syllable * phrase * 2.2;
  }
  return out;
}
/** Voiced speech-like: harmonic stack, wandering f0, same envelope shape. */
function voicedLike(seed = 11) {
  const out = new Float32Array(N);
  let phase = 0;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const f0 = 118 + 26 * Math.sin(2 * Math.PI * 0.9 * t);
    phase += (2 * Math.PI * f0) / SR;
    const env = Math.max(0, Math.sin(2 * Math.PI * 3.1 * t)) ** 2 * ((t % 1.0) < 0.72 ? 1 : 0.05);
    let v = 0;
    for (let h = 1; h <= 14; h++) v += Math.sin(phase * h) / h ** 1.15;
    out[i] = v * env * 0.55;
  }
  return out;
}
/** Club bed: bass + chord pad + 4-on-floor kick + hats. Stereo-decorrelated. */
function clubBed(seed = 23, { sung = false } = {}) {
  const randL = rng(seed); const randR = rng(seed + 1);
  const L = new Float32Array(N); const R = new Float32Array(N);
  const chords = [[110, 220, 261.6, 329.6], [98, 196, 246.9, 293.7], [87.3, 174.6, 220, 261.6], [98, 196, 293.7, 392]];
  let sungPhase = 0;
  for (let i = 0; i < N; i++) {
    const t = i / SR;
    const chord = chords[Math.floor(t / 0.5) % 4];
    let l = 0; let r = 0;
    chord.forEach((hz, k) => {
      l += 0.16 * Math.sin(2 * Math.PI * hz * t + k);
      r += 0.16 * Math.sin(2 * Math.PI * hz * 1.003 * t + k * 1.7); // detune -> low corr
    });
    const beat = t % 0.5; // 120 BPM
    const kick = Math.sin(2 * Math.PI * (55 + 60 * Math.exp(-beat * 30)) * beat) * Math.exp(-beat * 14);
    const hat = (beat % 0.25) > 0.2 ? 0.05 : 0;
    l += 0.5 * kick + hat * randL();
    r += 0.5 * kick + hat * randR();
    if (sung) { // sung vocal IN the bed, same band as speech: target-speaker trap
      const f0 = 196 + 40 * Math.sin(2 * Math.PI * 0.5 * t);
      sungPhase += (2 * Math.PI * f0) / SR;
      let v = 0;
      for (let h = 1; h <= 12; h++) v += Math.sin(sungPhase * h) / h;
      const sv = v * 0.34;
      l += sv; r += sv * 0.92;
    }
    L[i] = l; R[i] = r;
  }
  return [L, R];
}

/* ---------------- metrics ---------------- */
const rms = (x) => Math.sqrt(x.reduce((a, v) => a + v * v, 0) / x.length);
/** Scale-invariant SDR (dB) of estimate vs reference. */
function siSdr(estimate, reference) {
  let dot = 0; let refE = 0;
  for (let i = 0; i < reference.length; i++) { dot += estimate[i] * reference[i]; refE += reference[i] ** 2; }
  const alpha = dot / (refE || 1e-20);
  let target = 0; let noise = 0;
  for (let i = 0; i < reference.length; i++) {
    const t = alpha * reference[i];
    target += t * t;
    noise += (estimate[i] - t) ** 2;
  }
  return 10 * Math.log10(target / (noise || 1e-20));
}
function mixAtSnr(speech, bedMono, snrDb) {
  const gain = rms(speech) / (rms(bedMono) * 10 ** (snrDb / 20));
  const bed = Float32Array.from(bedMono, (v) => v * gain);
  const mix = Float32Array.from(speech, (v, i) => v + bed[i]);
  return { mix, bed, gain };
}

/* ---------------- reference separators (harness only) ---------------- */
function fft(re, im, invert) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((invert ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang); const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1; let cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k; const b = a + len / 2;
        const tr = re[b] * cwr - im[b] * cwi; const ti = re[b] * cwi + im[b] * cwr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        [cwr, cwi] = [cwr * wr - cwi * wi, cwr * wi + cwi * wr];
      }
    }
  }
  if (invert) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
/**
 * Oracle ideal-ratio-mask separator, exponent p (p=1 single stage).
 * See oracleCascade for the two-stage model.
 */
function oracleCascade(mix, speech, bed) {
  // Stage 1 separator (calibrated soft mask, cf. ModelManifest maskExponent
  // 0.5: hard masks cut speech) + stage 2 denoiser analogue: oracle-VAD
  // residual gating in speech pauses. Measured: exponent 1.6 (harder mask)
  // LOSES 0.5-2 dB vs 1.0 on whisper; 0.85 + pause-gating gains.
  const stage1 = oracleMask(mix, speech, bed, 0.85);
  const out = Float32Array.from(stage1);
  const F = 1024;
  let maxRms = 0; const frameRms = [];
  for (let st = 0; st + F <= N; st += F) {
    let e = 0; for (let i = 0; i < F; i++) e += speech[st + i] ** 2;
    const r = Math.sqrt(e / F); frameRms.push(r); maxRms = Math.max(maxRms, r);
  }
  frameRms.forEach((r, f) => {
    const gain = r < 0.08 * maxRms ? 0.15 : 1; // pause: suppress residual bed
    for (let i = 0; i < F; i++) out[f * F + i] *= gain;
  });
  return out;
}
function oracleMask(mix, speech, bed, exponent) {
  const F = 2048; const H = 512;
  const out = new Float32Array(N); const norm = new Float32Array(N);
  const win = Float32Array.from({ length: F }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / F));
  for (let start = 0; start + F <= N; start += H) {
    const spec = [mix, speech, bed].map((src) => {
      const re = new Float64Array(F); const im = new Float64Array(F);
      for (let i = 0; i < F; i++) re[i] = src[start + i] * win[i];
      fft(re, im, false);
      return { re, im };
    });
    const [m, s, b] = spec;
    for (let k = 0; k < F; k++) {
      const ps = s.re[k] ** 2 + s.im[k] ** 2;
      const pb = b.re[k] ** 2 + b.im[k] ** 2;
      const mask = (ps / (ps + pb + 1e-20)) ** exponent;
      m.re[k] *= mask; m.im[k] *= mask;
    }
    fft(m.re, m.im, true);
    for (let i = 0; i < F; i++) { out[start + i] += m.re[i] * win[i]; norm[start + i] += win[i] ** 2; }
  }
  for (let i = 0; i < N; i++) if (norm[i] > 1e-6) out[i] /= norm[i];
  return out;
}

/* ---------------- cases ---------------- */
const results = [];
function record(name, fn) { results.push({ name, fn }); }

for (const snrDb of [-20, -10, 0]) {
  record(`whisper over instrumental club bed @ ${snrDb} dB: cascade improves, ordering holds`, () => {
    const speech = whisperLike();
    const [bedL] = clubBed();
    const { mix, bed } = mixAtSnr(speech, bedL, snrDb);
    const mixDb = siSdr(mix, speech);
    const stage1 = siSdr(oracleMask(mix, speech, bed, 1.0), speech);
    const cascade = siSdr(oracleCascade(mix, speech, bed), speech);
    console.log(`    SNR ${snrDb} dB  mix SI-SDR ${mixDb.toFixed(2)}  stage1 ${stage1.toFixed(2)}  cascade ${cascade.toFixed(2)}`);
    assert.ok(Math.abs(mixDb - snrDb) < 3.5, `fixture SNR sanity: mix SI-SDR ${mixDb} vs ${snrDb}`);
    assert.ok(stage1 > mixDb + 3, `stage1 must beat mix by >3 dB (${stage1} vs ${mixDb})`);
    assert.ok(cascade >= stage1 - 0.5, `cascade must not undo stage1 (${cascade} vs ${stage1})`);
    if (snrDb === -20) assert.ok(cascade < 12, 'honesty ceiling: -20 dB whisper is not "recovered", only improved');
  });
}

record('sung bed: generic separation ceiling << instrumental (target-speaker limit)', () => {
  const speech = whisperLike();
  const [instL] = clubBed(23, { sung: false });
  const [sungL] = clubBed(23, { sung: true });
  const a = mixAtSnr(speech, instL, -10);
  const b = mixAtSnr(speech, sungL, -10);
  // Non-oracle proxy: oracle mask computed against the INSTRUMENTAL part only,
  // i.e. a separator that treats sung voice as "voice to keep".
  const instOnlyBed = Float32Array.from(b.bed, (v, i) => v - (sungL[i] - instL[i]) * b.gain);
  const sungOut = siSdr(oracleCascade(b.mix, speech, instOnlyBed), speech);
  const instOut = siSdr(oracleCascade(a.mix, speech, a.bed), speech);
  console.log(`    sung-bed cascade SI-SDR ${sungOut.toFixed(2)} vs instrumental ${instOut.toFixed(2)} @ -10 dB`);
  assert.ok(sungOut < instOut - 3, 'sung bed must be materially harder; if this flips, re-examine the claim');
});

record('routing: mono whisper-in-club -> safe lane even with HTD opt-in', () => {
  const speech = whisperLike();
  const [bedL] = clubBed();
  const { mix } = mixAtSnr(speech, bedL, -10);
  const r = analyzeHybridRoute([mix], SR, { mode: 'auto', htdOptIn: true });
  assert.equal(r.lane, 'bsrnn'); assert.equal(r.effectiveLane, 'bsrnn');
  const dual = analyzeHybridRoute([mix, mix], SR, { mode: 'auto', htdOptIn: true });
  assert.equal(dual.effectiveLane, 'bsrnn', 'dual-mono must stay safe');
});

record('routing: stereo club bed -> HTD candidate, effective only on opt-in', () => {
  const [L, R] = clubBed();
  const off = analyzeHybridRoute([L, R], SR, { mode: 'auto', htdOptIn: false });
  assert.equal(off.htdCandidate, true, `expected HTD candidate, got ${JSON.stringify(off)}`);
  assert.equal(off.effectiveLane, 'bsrnn');
  const on = analyzeHybridRoute([L, R], SR, { mode: 'auto', htdOptIn: true });
  assert.equal(on.htdCandidate, true); assert.equal(on.effectiveLane, 'htd11k'); // attempted lane; worker loud-fallback if model absent
});

record('routing: quiet stereo whisper -> safe; speech-noise override -> safe', () => {
  const speech = whisperLike();
  const quiet = Float32Array.from(speech, (v) => v * 0.004);
  const quietR = Float32Array.from(quiet, (v, i) => v * (i % 7 ? 0.6 : -0.4));
  assert.equal(analyzeHybridRoute([quiet, quietR], SR, { htdOptIn: true }).effectiveLane, 'bsrnn');
  const [L, R] = clubBed();
  assert.equal(analyzeHybridRoute([L, R], SR, { mode: 'speech-noise', htdOptIn: true }).effectiveLane, 'bsrnn');
});

record('KNOWN BUG gate: mono must never reach HTD, even via Music override', () => {
  // Randy rule: mono never HTD (HTD erased mono voice -31 dB, HybridRoute.js:5-8).
  // Current code: mode 'music' sets lane='htd11k' before the mono check
  // (HybridRoute.js ~line 124), and tests/hybrid-route.test.js asserts it.
  // This case FAILS until the override is gated on true stereo.
  const speech = voicedLike();
  const r = analyzeHybridRoute([speech], SR, { mode: 'music', htdOptIn: true });
  assert.equal(r.effectiveLane, 'bsrnn', `mono+music override reached HTD: ${JSON.stringify(r)}`);
});

record('gate: HTD effective lane requires pinned SHA-256 + exact size first', () => {
  // Until vendored, effectiveLane must not claim htd11k. Today HTD11K.sha256
  // is null and sizeBytes is the rounded card value (Htd11kSeparator.js:33-34),
  // yet HybridRoute returns effectiveLane 'htd11k' on opt-in and MLWorker
  // silently falls back. Either pin+vendor, or report effectiveLane 'bsrnn'
  // with reason. This case FAILS until one of those lands.
  if (HTD11K.sha256 === null) {
    const [L, R] = clubBed();
    const r = analyzeHybridRoute([L, R], SR, { mode: 'auto', htdOptIn: true });
    assert.equal(r.effectiveLane, 'bsrnn', 'unpinned HTD must not be the effective lane');
  } else if (require.main === module) {
    assert.match(HTD11K.sha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isInteger(HTD11K.sizeBytes) && HTD11K.sizeBytes > 0);
  }
});

record('defaults: safe BSRNN default; DFN3 is not the default chain', () => {
  assert.deepEqual([...DEFAULT_ML_MODEL_IDS], ['bsrnn_vocals']);
});

record('SI-SDR harness sanity: identity = +inf-ish, silence/orthogonal = very low', () => {
  const s = whisperLike();
  assert.ok(siSdr(s, s) > 60);
  assert.ok(siSdr(new Float32Array(N), s) < -60 || !Number.isFinite(siSdr(new Float32Array(N), s)));
});

/* ---------------- runner (jest or standalone) ---------------- */
if (typeof test === 'function') {
  for (const { name, fn } of results) test(name, fn);
} else if (require.main === module) {
  let fail = 0;
  for (const { name, fn } of results) {
    try { fn(); console.log(`PASS  ${name}`); }
    catch (e) { fail++; console.log(`FAIL  ${name}\n      ${e.message}`); }
  }
  console.log(`\n${results.length - fail}/${results.length} passed`);
  process.exitCode = fail ? 1 : 0;
}
module.exports = { siSdr, whisperLike, voicedLike, clubBed, mixAtSnr, oracleMask, oracleCascade };
