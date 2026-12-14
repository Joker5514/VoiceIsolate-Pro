/**
 * VoiceIsolate Pro — Classical Feature Extractor (Layer 1: Core)
 *
 * Frame-level and global DSP features for full-audio analysis.
 * Pure module: no DOM, no Web Audio, no I/O.
 */
'use strict';

export const DEFAULT_FRAME_SEC = 0.025;
export const DEFAULT_HOP_SEC = 0.01;

/**
 * @param {Float32Array} samples mono
 * @returns {{ rms: number, peak: number, rmsDb: number, peakDb: number }}
 */
export function globalLevels(samples) {
  if (!samples || samples.length === 0) {
    return { rms: 0, peak: 0, rmsDb: -120, peakDb: -120 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    sumSq += samples[i] * samples[i];
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  return {
    rms,
    peak,
    rmsDb: 20 * Math.log10(rms + 1e-12),
    peakDb: 20 * Math.log10(peak + 1e-12),
  };
}

/**
 * Zero-crossing rate in [0, 0.5].
 * @param {Float32Array} frame
 */
export function zeroCrossingRate(frame) {
  if (!frame || frame.length < 2) return 0;
  let zc = 0;
  for (let i = 1; i < frame.length; i++) {
    if ((frame[i] >= 0) !== (frame[i - 1] >= 0)) zc++;
  }
  return zc / (2 * frame.length);
}

/**
 * Simple real FFT magnitude (radix-2 Cooley–Tukey, power-of-two n).
 * Returns length n/2+1 magnitudes.
 * @param {Float32Array} frame
 * @returns {Float32Array}
 */
function spectrumInto(frame, re, im, mag) {
  re.fill(0);
  im.fill(0);
  const nFrame = frame.length;
  for (let i = 0; i < nFrame; i++) re[i] = frame[i];
  fftInPlace(re, im);
  const half = mag.length;
  for (let k = 0; k < half; k++) mag[k] = Math.hypot(re[k], im[k]);
  return mag;
}

export function magnitudeSpectrum(frame) {
  const n = nextPow2(frame.length);
  const re = new Float32Array(n);
  const im = new Float32Array(n);
  const half = (n >> 1) + 1;
  const mag = new Float32Array(half);
  return spectrumInto(frame, re, im, mag);
}

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return Math.max(p, 32);
}

function fftInPlace(re, im) {
  const n = re.length;
  // bit reverse
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wlenRe = Math.cos(ang);
    const wlenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const uRe = re[i + j];
        const uIm = im[i + j];
        const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
        const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
        re[i + j] = uRe + vRe;
        im[i + j] = uIm + vIm;
        re[i + j + half] = uRe - vRe;
        im[i + j + half] = uIm - vIm;
        const nwRe = wRe * wlenRe - wIm * wlenIm;
        wIm = wRe * wlenIm + wIm * wlenRe;
        wRe = nwRe;
      }
    }
  }
}

/**
 * Spectral shape features from a magnitude spectrum.
 * @param {Float32Array} mag
 * @param {number} sampleRate
 */
export function spectralShape(mag, sampleRate) {
  const n = mag.length;
  if (!n) {
    return {
      centroid: 0, flatness: 0, rolloff: 0, bandwidth: 0, fluxPrev: null,
    };
  }
  let sum = 0;
  let weighted = 0;
  let logSum = 0;
  for (let k = 0; k < n; k++) {
    const m = mag[k] + 1e-12;
    sum += m;
    weighted += m * k;
    logSum += Math.log(m);
  }
  const centroidBin = sum > 0 ? weighted / sum : 0;
  const binHz = sampleRate / (2 * (n - 1 || 1));
  const centroid = centroidBin * binHz;

  const geo = Math.exp(logSum / n);
  const arith = sum / n;
  const flatness = arith > 0 ? Math.min(1, geo / arith) : 0;

  // 85% energy rolloff
  const target = sum * 0.85;
  let acc = 0;
  let rollBin = n - 1;
  for (let k = 0; k < n; k++) {
    acc += mag[k];
    if (acc >= target) { rollBin = k; break; }
  }
  const rolloff = rollBin * binHz;

  // Bandwidth around centroid
  let bw = 0;
  for (let k = 0; k < n; k++) {
    const d = k - centroidBin;
    bw += mag[k] * d * d;
  }
  const bandwidth = Math.sqrt(bw / (sum + 1e-12)) * binHz;

  return { centroid, flatness, rolloff, bandwidth, binHz };
}

/**
 * Spectral flux vs previous magnitude frame (L1 of positive diffs).
 * @param {Float32Array} mag
 * @param {Float32Array|null} prev
 */
export function spectralFlux(mag, prev) {
  if (!prev || prev.length !== mag.length) return 0;
  let f = 0;
  for (let k = 0; k < mag.length; k++) {
    const d = mag[k] - prev[k];
    if (d > 0) f += d;
  }
  return f / mag.length;
}

/**
 * Speech-band energy ratio (300–3400 Hz) vs total.
 * @param {Float32Array} mag
 * @param {number} sampleRate
 */
export function speechBandRatio(mag, sampleRate) {
  const n = mag.length;
  if (!n) return 0;
  const binHz = sampleRate / (2 * (n - 1 || 1));
  let speech = 0;
  let total = 0;
  for (let k = 0; k < n; k++) {
    const hz = k * binHz;
    const e = mag[k] * mag[k];
    total += e;
    if (hz >= 300 && hz <= 3400) speech += e;
  }
  return total > 0 ? speech / total : 0;
}

/**
 * Harmonicity heuristic: ratio of energy near integer multiples of a
 * dominant fundamental estimate in the pitch range.
 * @param {Float32Array} mag
 * @param {number} sampleRate
 */
export function harmonicityScore(mag, sampleRate) {
  const n = mag.length;
  if (n < 8) return 0;
  const binHz = sampleRate / (2 * (n - 1 || 1));
  // Find peak in 80–400 Hz as f0 candidate
  let bestK = 1;
  let bestM = 0;
  const kLo = Math.max(1, Math.floor(80 / binHz));
  const kHi = Math.min(n - 1, Math.ceil(400 / binHz));
  for (let k = kLo; k <= kHi; k++) {
    if (mag[k] > bestM) { bestM = mag[k]; bestK = k; }
  }
  if (bestM < 1e-9) return 0;
  const f0 = bestK * binHz;
  let harm = 0;
  let total = 0;
  for (let h = 1; h <= 6; h++) {
    const hz = f0 * h;
    const k = Math.round(hz / binHz);
    if (k < 1 || k >= n) continue;
    // ±1 bin
    for (let d = -1; d <= 1; d++) {
      const kk = k + d;
      if (kk > 0 && kk < n) harm += mag[kk];
    }
  }
  for (let k = 1; k < n; k++) total += mag[k];
  return total > 0 ? Math.min(1, harm / total) : 0;
}

/**
 * Hum detection: relative energy at 50/60 Hz and harmonics.
 * @param {Float32Array} mag
 * @param {number} sampleRate
 */
export function detectHum(mag, sampleRate) {
  const binHz = sampleRate / (2 * (mag.length - 1 || 1));
  const scoreAt = (base) => {
    let s = 0;
    for (let h = 1; h <= 5; h++) {
      const k = Math.round((base * h) / binHz);
      if (k > 0 && k < mag.length) s += mag[k];
    }
    return s;
  };
  let total = 0;
  for (let k = 1; k < mag.length; k++) total += mag[k];
  const s50 = scoreAt(50);
  const s60 = scoreAt(60);
  const best = Math.max(s50, s60);
  const strength = total > 0 ? best / total : 0;
  return {
    present: strength > 0.08,
    freq: s60 >= s50 ? 60 : 50,
    strength: Math.min(1, strength * 4),
  };
}

/**
 * File-level mains hum: a narrow, steady tone at 50 or 60 Hz (and harmonics).
 *
 * detectHum() above sums five ~23 Hz-wide bins of a 25 ms frame, so any bass,
 * kick or rumble scores as "hum". Here the signal is decimated to ~3 kHz and
 * each 1 s block is probed with Goertzel filters (1 Hz resolution) at
 * f0·h (h = 1..4) against neighbours f ± 4/8 Hz. A block is hum-positive for
 * f0 when the candidate carries at least SHARE_MIN of the block energy and
 * either: the fundamental stands >= 10 dB above its neighbours and at least
 * one harmonic >= 6 dB, or the fundamental alone >= 20 dB, or a lone 2nd
 * harmonic (100/120 Hz) is a tight (>= 20 dB vs every 1 Hz neighbour in
 * ±8 Hz) and level-stable (quarter-second power within 6 dB) peak. The
 * energy floor stops a ratio of two empty bins (leakage from a nearby
 * non-mains tone) from looking like a 50/60 Hz fundamental. Strength is the
 * share of audible blocks that are hum-positive; present needs half of them.
 * Long files are sampled at up to 120 evenly spaced blocks.
 *
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @returns {{ present: boolean, freq: number, strength: number, blocks: number }}
 */
export function detectMainsHum(mono, sampleRate) {
  const D = Math.max(1, Math.floor(sampleRate / 3000));
  const fs = sampleRate / D;
  const m = Math.floor(mono.length / D);
  const dec = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    let acc = 0;
    const o = i * D;
    for (let k = 0; k < D; k++) acc += mono[o + k];
    dec[i] = acc / D;
  }
  const B = Math.floor(fs); // 1 s blocks
  const nBlocks = Math.floor(m / B);
  // A real partial is a few percent of block energy; empty-bin leakage is ~1e-17.
  const SHARE_MIN = 0.02;
  const goertzel = (off, f, len = B) => {
    const w = (2 * Math.PI * f) / fs;
    const c = 2 * Math.cos(w);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < len; i++) {
      const s0 = dec[off + i] + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - c * s1 * s2;
  };
  const shareOf = (p, blockE) => p / (blockE * B * B + 1e-20);
  const ratioDb = (off, f) => {
    const p = goertzel(off, f);
    const nb = (goertzel(off, f - 8) + goertzel(off, f - 4) + goertzel(off, f + 4) + goertzel(off, f + 8)) / 4;
    return 10 * Math.log10((p + 1e-20) / (nb + 1e-20));
  };
  // Tightness vs every 1 Hz bin in ±8 Hz: a warble's Bessel sidebands
  // (e.g. 115/125 Hz) sit between the old ±4/8 Hz neighbours.
  const tightDb = (off, f) => {
    const p = goertzel(off, f);
    let maxNb = 0;
    for (let d = 1; d <= 8; d++) {
      maxNb = Math.max(maxNb, goertzel(off, f - d), goertzel(off, f + d));
    }
    return 10 * Math.log10((p + 1e-20) / (maxNb + 1e-20));
  };
  const levelStable = (off, f) => {
    const sub = Math.floor(B / 4);
    let minP = Infinity;
    let maxP = 0;
    for (let q = 0; q < 4; q++) {
      const p = goertzel(off + q * sub, f, sub);
      if (p < minP) minP = p;
      if (p > maxP) maxP = p;
    }
    return 10 * Math.log10((maxP + 1e-20) / (minP + 1e-20)) <= 6;
  };
  const votes = { 50: 0, 60: 0 };
  let audible = 0;
  // Long files: probe at most 120 evenly spaced blocks (bounded cost).
  const probe = Math.min(nBlocks, 120);
  for (let j = 0; j < probe; j++) {
    const off = Math.floor((j * nBlocks) / probe) * B;
    let e = 0;
    for (let i = 0; i < B; i++) e += dec[off + i] * dec[off + i];
    const blockE = e / B;
    if (blockE < 1e-10) continue; // digital silence (< -100 dBFS): no evidence either way
    audible++;
    for (const f0 of [50, 60]) {
      const p1 = goertzel(off, f0);
      const r1 = ratioDb(off, f0);
      let harm = 0;
      for (let h = 2; h <= 4; h++) {
        const ph = goertzel(off, f0 * h);
        if (ratioDb(off, f0 * h) >= 6 && shareOf(ph, blockE) >= SHARE_MIN) harm++;
      }
      const series = shareOf(p1, blockE) >= SHARE_MIN && ((r1 >= 10 && harm >= 1) || r1 >= 20);
      const p2 = goertzel(off, f0 * 2);
      const loneSecond = shareOf(p2, blockE) >= SHARE_MIN
        && tightDb(off, f0 * 2) >= 20
        && levelStable(off, f0 * 2);
      if (series || loneSecond) votes[f0]++;
    }
  }
  const best = votes[60] >= votes[50] ? 60 : 50;
  const strength = audible ? votes[best] / audible : 0;
  return { present: audible > 0 && strength >= 0.5, freq: best, strength, blocks: audible };
}

/**
 * Periodicity (voicing strength) in [0, 1]: the peak normalized
 * cross-correlation (NCCF, Talkin's RAPT) of the LPC residual over pitch lags
 * 75–500 Hz, on a ~2 kHz decimated copy of the signal (40 ms window).
 *
 * Whisper is speech with NO periodic glottal excitation, so voicing has to be
 * measured on the excitation, not on the raw waveform: a narrow formant
 * resonance rings for ~1/(pi*B) s, so a raw autocorrelation of whispered
 * (noise-excited) formants peaks at 0.4-0.6 inside the pitch-lag range and
 * looks half-voiced. Inverse-filtering with an order-(fs/1000+2) LPC model
 * first removes the formant envelope (Markel 1972, SIFT); what is left is a
 * pulse train for voiced speech (NCCF near 1) and white noise for whisper or
 * background (NCCF well below Praat's 0.45 voicing threshold).
 *
 * @param {Float32Array} dec decimated mono (see decimateForPitch)
 * @param {number} fsd decimated rate
 * @param {number} start first decimated sample of the frame
 * @param {number} win correlation window length (decimated samples)
 */
export function periodicityScore(dec, fsd, start, win) {
  const order = 4; // SIFT: order-4 LPC on the ~2 kHz, <= 900 Hz band
  const lo = Math.max(2, Math.floor(fsd / 500));
  let hi = Math.ceil(fsd / 75);
  if (start < order || win < 16) return 0;
  if (start + win + hi > dec.length) hi = dec.length - start - win;
  if (hi <= lo) return 0;
  // LPC (autocorrelation method, Hann-weighted analysis window).
  const r = new Float64Array(order + 1);
  const xw = new Float64Array(win);
  for (let i = 0; i < win; i++) xw[i] = dec[start + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * (i + 0.5)) / win));
  for (let k = 0; k <= order; k++) {
    let acc = 0;
    for (let i = k; i < win; i++) acc += xw[i] * xw[i - k];
    r[k] = acc;
  }
  if (r[0] < 1e-14) return 0;
  r[0] *= 1 + 1e-9; // white-noise correction keeps Levinson stable
  const a = new Float64Array(order + 1);
  const tmp = new Float64Array(order + 1);
  a[0] = 1;
  let err = r[0];
  for (let i = 1; i <= order; i++) {
    let acc = r[i];
    for (let j = 1; j < i; j++) acc += a[j] * r[i - j];
    const k = -acc / err;
    for (let j = 1; j < i; j++) tmp[j] = a[j] + k * a[i - j];
    for (let j = 1; j < i; j++) a[j] = tmp[j];
    a[i] = k;
    err *= 1 - k * k;
    if (err <= 0) return 0;
  }
  // Residual over [start, start + win + hi).
  const len = win + hi;
  const e = new Float64Array(len);
  for (let n = 0; n < len; n++) {
    let acc = dec[start + n];
    for (let k = 1; k <= order; k++) acc += a[k] * dec[start + n - k];
    e[n] = acc;
  }
  const pre = new Float64Array(len + 1);
  for (let n = 0; n < len; n++) pre[n + 1] = pre[n] + e[n] * e[n];
  const e0 = pre[win];
  if (e0 < 1e-16) return 0;
  const nccf = new Float64Array(hi + 2);
  for (let L = Math.max(1, lo - 1); L <= hi; L++) {
    let c = 0;
    for (let n = 0; n < win; n++) c += e[n] * e[n + L];
    nccf[L] = c / (Math.sqrt(e0 * (pre[win + L] - pre[L])) + 1e-20);
  }
  let best = 0;
  for (let L = lo; L <= hi; L++) {
    let v = nccf[L];
    // Parabolic interpolation: a period between two lags at ~2 kHz.
    if (L > lo && L < hi && v >= nccf[L - 1] && v >= nccf[L + 1]) {
      const den = nccf[L - 1] - 2 * v + nccf[L + 1];
      if (den < 0) v -= ((nccf[L - 1] - nccf[L + 1]) ** 2) / (8 * den);
    }
    if (v > best) best = v;
  }
  return Math.max(0, Math.min(1, best));
}

/**
 * Anti-aliased integer decimation: Hann-windowed sinc low-pass at 0.45 x the
 * new rate, evaluated only at the kept samples.
 * decimateForPitch() lands at ~2 kHz (pass band <= 900 Hz), the SIFT pitch
 * band (Markel 1972): voiced harmonics dominate there, and the LPC inverse
 * filter does not amplify noise in the weak 1-4 kHz inter-formant bands.
 * @returns {{ dec: Float32Array, fsd: number, factor: number }}
 */
function decimateStage(mono, sampleRate, target, taps) {
  const factor = Math.max(1, Math.floor(sampleRate / target));
  const fsd = sampleRate / factor;
  if (factor === 1) return { dec: mono, fsd, factor };
  const half = (taps - 1) / 2;
  const fc = (0.45 * fsd) / sampleRate; // cycles/sample
  const h = new Float64Array(taps);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const m = i - half;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    h[i] = sinc * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (taps - 1)));
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  const m = Math.floor(mono.length / factor);
  const dec = new Float32Array(m);
  for (let j = 0; j < m; j++) {
    const c = j * factor;
    let acc = 0;
    for (let i = 0; i < taps; i++) {
      const idx = c + i - half;
      if (idx >= 0 && idx < mono.length) acc += h[i] * mono[idx];
    }
    dec[j] = acc;
  }
  return { dec, fsd, factor };
}

export function decimateForPitch(mono, sampleRate) {
  // Two stages (to ~8 kHz, then ~2 kHz) so each FIR stays short and sharp.
  const a = decimateStage(mono, sampleRate, 8000, 33);
  const b = decimateStage(a.dec, a.fsd, 2000, 65);
  return { dec: b.dec, fsd: b.fsd, factor: a.factor * b.factor };
}

/**
 * Voiced / unvoiced heuristic from ZCR + harmonicity + speech ratio.
 */
export function voicedUnvoicedScore({ zcr, harmonicity, speechRatio }) {
  const voiced = Math.max(0, Math.min(1,
    0.45 * harmonicity + 0.35 * speechRatio + 0.2 * (1 - Math.min(1, zcr * 4)),
  ));
  return { voiced, unvoiced: 1 - voiced };
}

/**
 * Extract per-frame feature series from mono audio.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @param {object} [opts]
 */
export function featureGeometry(sampleRate, opts = {}) {
  const frameSec = opts.frameSec ?? DEFAULT_FRAME_SEC;
  const hopSec = opts.hopSec ?? DEFAULT_HOP_SEC;
  const frameLen = Math.max(32, Math.round(frameSec * sampleRate));
  const hop = Math.max(16, Math.round(hopSec * sampleRate));
  return { frameSec, hopSec, frameLen, hop };
}

/**
 * Resumable feature pass. Scratch FFT buffers stay with the pass so a long
 * file does not allocate a new spectrum on every frame. `advanceFeaturePass`
 * writes the same frame records as a single `extractFrameFeatures` call.
 */
export function createFeaturePass(mono, sampleRate, opts = {}) {
  const geo = featureGeometry(sampleRate, opts);
  const n = nextPow2(geo.frameLen);
  const half = (n >> 1) + 1;
  const pitch = decimateForPitch(mono, sampleRate);
  return {
    mono,
    sampleRate,
    ...geo,
    pitch,
    // 40 ms: three periods of the 75 Hz pitch floor (Boersma 1993 / Praat).
    pitchWin: Math.max(16, Math.round(0.04 * pitch.fsd)),
    frames: [],
    start: 0,
    prevMag: null,
    re: new Float32Array(n),
    im: new Float32Array(n),
    magA: new Float32Array(half),
    magB: new Float32Array(half),
    useA: true,
    done: false,
    result: null,
  };
}

export function advanceFeaturePass(pass, maxFrames = 256) {
  if (pass.done) return pass;
  const { mono, sampleRate, frameLen, hop, re, im } = pass;
  const limit = Math.max(1, maxFrames | 0);
  let produced = 0;
  while (produced < limit && pass.start + frameLen <= mono.length) {
    const start = pass.start;
    const frame = mono.subarray(start, start + frameLen);
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < frame.length; i++) {
      sumSq += frame[i] * frame[i];
      const a = Math.abs(frame[i]);
      if (a > peak) peak = a;
    }
    const rms = Math.sqrt(sumSq / frame.length);
    const zcr = zeroCrossingRate(frame);
    const mag = pass.useA ? pass.magA : pass.magB;
    spectrumInto(frame, re, im, mag);
    const shape = spectralShape(mag, sampleRate);
    const flux = spectralFlux(mag, pass.prevMag);
    const speechRatio = speechBandRatio(mag, sampleRate);
    const harmonicity = harmonicityScore(mag, sampleRate);
    const hum = detectHum(mag, sampleRate);
    const vu = voicedUnvoicedScore({ zcr, harmonicity, speechRatio });
    const periodicity = periodicityScore(
      pass.pitch.dec, pass.pitch.fsd,
      Math.floor((start + frameLen / 2) / pass.pitch.factor - pass.pitchWin / 2), pass.pitchWin,
    );
    pass.frames.push({
      t: start / sampleRate,
      rms,
      peak,
      rmsDb: 20 * Math.log10(rms + 1e-12),
      zcr,
      centroid: shape.centroid,
      flatness: shape.flatness,
      rolloff: shape.rolloff,
      bandwidth: shape.bandwidth,
      flux,
      speechRatio,
      harmonicity,
      humStrength: hum.strength,
      humFreq: hum.freq,
      voiced: vu.voiced,
      periodicity,
    });
    pass.prevMag = mag;
    pass.useA = !pass.useA;
    pass.start = start + hop;
    produced++;
  }
  if (pass.start + frameLen > mono.length) {
    pass.result = finalizeFeaturePass(pass);
    pass.done = true;
  }
  return pass;
}

function finalizeFeaturePass(pass) {
  const { frames, mono, frameSec, hopSec } = pass;

  // Noise floor estimate: percentile of low-energy frames (also the frame
  // classifier's silence reference, so it is left as is).
  const rmsSorted = frames.map((f) => f.rms).sort((a, b) => a - b);
  const p10 = rmsSorted[Math.floor(rmsSorted.length * 0.1)] || 0;
  const noiseFloor = p10;
  const signalRms = globalLevels(mono).rms;
  // Digital silence (below -120 dBFS) is not a noise floor for the SNR: one
  // silent intro made p10 = 0 and the SNR read +215 dB, hiding the noise from
  // every recommendation. Use the audible frames' p10 when it sits well below
  // their p90 (quiet frames exist); otherwise there is no measurable floor
  // and the SNR caps at 60 dB.
  let snrFloor = p10;
  if (p10 <= 1e-6) {
    const audible = rmsSorted.filter((r) => r > 1e-6);
    const q10 = audible[Math.floor(audible.length * 0.1)] || 0;
    const q90 = audible[Math.floor(audible.length * 0.9)] || 0;
    snrFloor = q10 < 0.3 * q90 ? q10 : 0;
  }
  const snrRaw = 20 * Math.log10((signalRms + 1e-12) / (snrFloor + 1e-12));
  const snrDb = snrFloor > 0 ? snrRaw : Math.min(snrRaw, 60);

  // Reverb / decay estimate: average decay of RMS after high-flux onsets
  let decaySum = 0;
  let decayN = 0;
  for (let i = 1; i < frames.length - 5; i++) {
    // Every high-flux frame. This used to also require flux > 2x a stale
    // `prevFlux` left over from the file's LAST frame, so a loud final 100 ms
    // zeroed the estimate; a quiet ending reduced it to this same rule, which
    // the downstream reverb thresholds (0.3-0.45) were set against.
    if (frames[i].flux > 0.01) {
      const r0 = frames[i].rms + 1e-12;
      const r1 = frames[i + 4].rms + 1e-12;
      decaySum += Math.max(0, Math.log(r0 / r1));
      decayN++;
    }
  }
  const reverbEstimate = decayN > 0 ? Math.min(1, decaySum / decayN / 2) : 0;

  // File-level hum: a steady narrow tone, not the per-frame low-bin energy.
  // The per-frame score (5 wide bins near 50/60 Hz) is only kept when the
  // file really carries hum; otherwise bass, kicks and rumble labelled frames
  // "hum" ahead of "music" (FullAnalysis.classifyFrame).
  const mains = detectMainsHum(mono, pass.sampleRate);
  if (!mains.present) {
    for (const f of frames) f.humStrength = 0;
  }
  const humStrength = mains.present ? mains.strength : 0;
  const humFreq = mains.freq;

  return {
    frames,
    frameSec,
    hopSec,
    noiseFloor,
    snrDb,
    reverbEstimate,
    humProfile: {
      present: mains.present,
      freq: humFreq,
      strength: Math.min(1, humStrength),
    },
    global: globalLevels(mono),
  };
}

export function extractFrameFeatures(mono, sampleRate, opts = {}) {
  const pass = createFeaturePass(mono, sampleRate, opts);
  while (!pass.done) advanceFeaturePass(pass, 1024);
  return pass.result;
}

/**
 * Downmix multi-channel to mono.
 * @param {Float32Array[]} channels
 */
export function downmixToMono(channels) {
  if (!channels || channels.length === 0) return new Float32Array(0);
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  const inv = 1 / channels.length;
  for (let ch = 0; ch < channels.length; ch++) {
    const c = channels[ch];
    for (let i = 0; i < n; i++) out[i] += c[i] * inv;
  }
  return out;
}

export default {
  globalLevels,
  zeroCrossingRate,
  magnitudeSpectrum,
  spectralShape,
  spectralFlux,
  speechBandRatio,
  harmonicityScore,
  detectHum,
  detectMainsHum,
  voicedUnvoicedScore,
  periodicityScore,
  decimateForPitch,
  extractFrameFeatures,
  downmixToMono,
};
