// GENERATED classic-worker wrapper from src/core/InaSegmenter.js — do not hand-edit DSP here.
'use strict';
(function(scope){
'use strict';
/**
 * InaSegmenter.js — inaSpeechSegmenter "smn" (speech/music/noise) gate.
 *
 * Gate-only semantics: this module NEVER deletes, attenuates, or separates
 * audio. It only reports what fraction of the analyzed audio looks like
 * speech / music / noise so a router (HybridRoute) can ALLOW or VETO a
 * music-separation lane (HTD). It can never force HTD on, and it never
 * overrides HybridRoute's mono rule (mono NEVER auto-routes to HTD).
 *
 * Model: ina-foss/inaSpeechSegmenter `keras_speech_music_noise_cnn.hdf5`
 * (MIT, Copyright (c) 2018 Ina / David Doukhan), converted to ONNX
 * (`ina_smn.onnx`, see convert_smn_to_onnx.py). Upstream ships Keras HDF5,
 * not ONNX. Same-origin only: load the .onnx from the app origin
 * (CSP connect-src 'self').
 *
 * Contract (verified against upstream source + the HDF5 model_config):
 *   audio    16 kHz mono float32 (resampled here from any rate)
 *   features SIDEKIT-style log-mel: 25 ms Hann window, 10 ms shift,
 *            pre-emphasis 0.97 (per frame, after framing), 512-pt FFT,
 *            24 HTK-mel triangular filters 100–8000 Hz, natural log;
 *            the smn net consumes the first 21 bands
 *   patches  68 frames x 21 bands (680 ms context), step 2 frames (20 ms),
 *            per-patch mean/std normalization, edge patches replicated
 *   input    'input'  float32 [batch, 68, 21]
 *   output   'output' float32 [batch, 3] softmax, order [speech, music, noise]
 *   labels   singing voice -> music; speech over music/noise -> speech
 *            (upstream README semantics)
 *   post     energy gate (mean log-energy + log(0.03), Viterbi-smoothed)
 *            marks 'noEnergy'; 3-class Viterbi (switch cost 80*ln10,
 *            upstream diag_trans_exp(80)) smooths labels inside energy runs
 *
 * No dependencies. The ONNX session is injected so this file runs in a
 * worker, the main thread, or Node tests with a fake session:
 *
 *   const seg = new InaSegmenter({
 *     createSession: async (model) => ort.InferenceSession.create(model, opts),
 *     Tensor: ort.Tensor,
 *     model: '/app/models/ina_smn.onnx', // same-origin URL or Uint8Array
 *   });
 *   const gate = await seg.analyze(channelData, sampleRate);
 *   // gate.htdGate: 'allow' | 'veto' | 'abstain'
 */

const INA_CLASSES = Object.freeze(['speech', 'music', 'noise']);
const INA_SAMPLE_RATE = 16000;
const INA_PATCH_FRAMES = 68;
const INA_MEL_BANDS = 21; // of 24 computed; smn nmel=21 upstream
const INA_FRAME_SEC = 0.02; // patch step: 2 x 10 ms

const MEL_TOTAL = 24;
const WIN = 400; // 25 ms @16k
const SHIFT = 160; // 10 ms @16k
const NFFT = 512;
const PREEMPH = 0.97;

/* ---------------- resampling ---------------- */

/**
 * Windowed-sinc resample mono audio to 16 kHz. Bounded and allocation-light;
 * identity (copy-free view semantics: returns input) when already 16 kHz.
 * @param {Float32Array} mono
 * @param {number} sampleRate
 * @returns {Float32Array}
 */
function resampleTo16k(mono, sampleRate) {
  if (!mono?.length) return new Float32Array(0);
  if (sampleRate === INA_SAMPLE_RATE) return mono;
  const ratio = INA_SAMPLE_RATE / sampleRate;
  const outLen = Math.max(1, Math.floor(mono.length * ratio));
  const out = new Float32Array(outLen);
  const cutoff = Math.min(1, ratio) * 0.92;
  const half = 16; // sinc half-width in input samples
  const span = Math.ceil(half / cutoff);
  // Phase-quantized kernel cache: weights depend only on the fractional
  // part of the center, so 256 cached kernels replace per-tap trig.
  const kernels = new Map();
  const kernelFor = (frac) => {
    const key = Math.round(frac * 256);
    let k = kernels.get(key);
    if (!k) {
      k = new Float64Array(2 * span + 1);
      for (let d = -span; d <= span; d++) {
        const x = (d - key / 256) * cutoff;
        const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
        k[d + span] = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / half));
      }
      kernels.set(key, k);
    }
    return k;
  };
  for (let i = 0; i < outLen; i++) {
    const center = i / ratio;
    const base = Math.floor(center);
    const k = kernelFor(center - base);
    let acc = 0, norm = 0;
    const lo = Math.max(-span, -base), hi = Math.min(span, mono.length - 1 - base);
    for (let d = lo; d <= hi; d++) {
      const w = k[d + span];
      acc += mono[base + d] * w; norm += w;
    }
    out[i] = norm ? acc / norm : 0;
  }
  return out;
}

/** Downmix channels to mono (mean). Single channel passes through. */
function downmixMono(channelData) {
  const chans = (channelData || []).filter((c) => c?.length);
  if (!chans.length) return new Float32Array(0);
  if (chans.length === 1) return chans[0];
  const n = Math.min(...chans.map((c) => c.length));
  const out = new Float32Array(n);
  for (const c of chans) for (let i = 0; i < n; i++) out[i] += c[i] / chans.length;
  return out;
}

/* ---------------- mel features (SIDEKIT contract, reimplemented) ---------------- */

function hz2mel(f) { return 2595 * Math.log10(1 + f / 700); }
function mel2hz(z) { return 700 * (10 ** (z / 2595) - 1); }

/** Triangular HTK-mel filterbank [24][257], upstream trfbank() geometry. */
function melFilterbank() {
  const nfilt = MEL_TOTAL, lowfreq = 100, maxfreq = 8000, fs = INA_SAMPLE_RATE;
  const freqs = new Float64Array(nfilt + 2);
  const lowMel = hz2mel(lowfreq), maxMel = hz2mel(maxfreq);
  const step = (maxMel - lowMel) / (nfilt + 1);
  for (let i = 0; i < nfilt + 2; i++) freqs[i] = mel2hz(lowMel + i * step);
  const bins = NFFT / 2 + 1;
  const fbank = Array.from({ length: nfilt }, () => new Float64Array(bins));
  for (let i = 0; i < nfilt; i++) {
    const low = freqs[i], cen = freqs[i + 1], hi = freqs[i + 2];
    const height = 2 / (hi - low);
    const lidStart = Math.floor((low * NFFT) / fs) + 1;
    const lidEnd = Math.floor((cen * NFFT) / fs); // inclusive
    for (let b = lidStart; b <= lidEnd && b < bins; b++) {
      fbank[i][b] = (height / (cen - low)) * ((b / NFFT) * fs - low);
    }
    const ridStart = Math.floor((cen * NFFT) / fs) + 1;
    const ridEnd = Math.min(Math.floor((hi * NFFT) / fs) + 1, NFFT); // arange end, exclusive; last dropped upstream
    for (let b = ridStart; b < ridEnd - 1 && b < bins; b++) {
      fbank[i][b] = (height / (hi - cen)) * (hi - (b / NFFT) * fs);
    }
  }
  return fbank;
}

const FBANK = melFilterbank();
const HANN = (() => { // numpy.hanning: symmetric, zero endpoints
  const w = new Float64Array(WIN);
  for (let i = 0; i < WIN; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WIN - 1));
  return w;
})();

function fftPower(frame, re, im, power) {
  re.fill(0); im.fill(0);
  for (let i = 0; i < WIN; i++) re[i] = frame[i] * HANN[i];
  for (let i = 1, j = 0; i < NFFT; i++) {
    let bit = NFFT >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= NFFT; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < NFFT; i += len) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cwr - im[b] * cwi, ti = re[b] * cwi + im[b] * cwr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        [cwr, cwi] = [cwr * wr - cwi * wi, cwr * wi + cwi * wr];
      }
    }
  }
  for (let b = 0; b <= NFFT / 2; b++) power[b] = re[b] * re[b] + im[b] * im[b];
}

/**
 * Log-mel spectrogram + log-energy for 16 kHz mono audio.
 * Short audio (<68 frames, upstream's 720 ms robustness floor) is padded by
 * replicating the minimum mspec row, exactly as upstream _media2feats does.
 * @returns {{mspec: Float32Array, frames: number, bands: 24, logEnergy: Float64Array, difflen: number}}
 *   mspec is row-major [frames][24]; logEnergy is per 10 ms frame (unpadded).
 */
function extractMelFeatures(mono16k) {
  const n = mono16k?.length || 0;
  const frames = n >= WIN ? Math.floor((n - WIN) / SHIFT) + 1 : 0;
  const logEnergy = new Float64Array(frames);
  let mspec = new Float32Array(frames * MEL_TOTAL);
  const frame = new Float64Array(WIN);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT), power = new Float64Array(NFFT / 2 + 1);
  for (let t = 0; t < frames; t++) {
    const off = t * SHIFT;
    let prev = mono16k[off];
    let energy = 0;
    for (let i = 0; i < WIN; i++) {
      const cur = mono16k[off + i];
      frame[i] = cur - PREEMPH * (i === 0 ? cur : prev); // upstream: first sample vs itself
      prev = cur;
      energy += frame[i] * frame[i];
    }
    logEnergy[t] = Math.log(energy); // -Infinity for digital silence, as upstream
    fftPower(frame, re, im, power);
    for (let m = 0; m < MEL_TOTAL; m++) {
      const fb = FBANK[m];
      let acc = 0;
      for (let b = 0; b < power.length; b++) if (fb[b]) acc += power[b] * fb[b];
      mspec[t * MEL_TOTAL + m] = Math.log(acc); // -Infinity possible; handled in patches
    }
  }
  // Deviation from upstream, deliberate: exact digital silence makes
  // log-mel -Infinity, which NaNs every 680 ms patch touching it (upstream
  // then substitutes a uniform posterior). Broadcast audio never hits exact
  // zero; edited/camera audio can. Floor at 30 nats (~130 dB) below the
  // loudest bin so gated speech still classifies instead of abstaining.
  let maxMspec = -Infinity;
  for (const v of mspec) if (Number.isFinite(v) && v > maxMspec) maxMspec = v;
  if (Number.isFinite(maxMspec)) {
    const floor = maxMspec - 30;
    for (let i = 0; i < mspec.length; i++) if (!(mspec[i] >= floor)) mspec[i] = floor;
  } else {
    mspec.fill(0); // pure digital silence: energy gate marks it noEnergy anyway
  }
  let difflen = 0;
  if (frames > 0 && frames < INA_PATCH_FRAMES) {
    difflen = INA_PATCH_FRAMES - frames;
    let min = Infinity;
    for (const v of mspec) if (Number.isFinite(v) && v < min) min = v;
    if (!Number.isFinite(min)) min = 0;
    const padded = new Float32Array(INA_PATCH_FRAMES * MEL_TOTAL);
    padded.set(mspec);
    padded.fill(min, mspec.length);
    mspec = padded;
  }
  return { mspec, frames: Math.max(frames, frames ? INA_PATCH_FRAMES : 0), bands: MEL_TOTAL, logEnergy, difflen };
}

/**
 * Build normalized [68,21] patches at 20 ms step with replicated edge
 * patches (upstream _get_patches). Output count = ceil(frames/2) for
 * unpadded input, so patch i is centered near t = i*0.02 s.
 * @returns {{patches: Float32Array, count: number, finite: Uint8Array}}
 */
function buildPatches(mspec, frames) {
  const W = INA_PATCH_FRAMES, H = INA_MEL_BANDS, step = 2;
  if (!frames || frames < W) return { patches: new Float32Array(0), count: 0, finite: new Uint8Array(0) };
  const raw = Math.floor((frames - W) / step) + 1;
  const lfill = Math.floor(W / (2 * step)); // 17
  const rfill = lfill - 1 + (frames % 2);
  const count = raw + lfill + rfill;
  const patches = new Float32Array(count * W * H);
  const finite = new Uint8Array(count).fill(1);
  const writePatch = (dst, srcStartFrame) => {
    let sum = 0, sumsq = 0, ok = true;
    const base = dst * W * H;
    for (let r = 0; r < W; r++) {
      const src = (srcStartFrame + r) * MEL_TOTAL;
      for (let c = 0; c < H; c++) {
        const v = mspec[src + c];
        patches[base + r * H + c] = v;
        if (!Number.isFinite(v)) ok = false;
        sum += v; sumsq += v * v;
      }
    }
    const mean = sum / (W * H);
    const std = Math.sqrt(Math.max(0, sumsq / (W * H) - mean * mean));
    if (!ok || !Number.isFinite(mean) || !(std > 0)) {
      finite[dst] = 0;
      patches.fill(0, base, base + W * H); // posterior overridden to uniform later
      return;
    }
    for (let i = 0; i < W * H; i++) patches[base + i] = (patches[base + i] - mean) / std;
  };
  for (let i = 0; i < raw; i++) writePatch(lfill + i, i * step);
  for (let i = 0; i < lfill; i++) { // replicate first patch
    patches.copyWithin(i * W * H, lfill * W * H, (lfill + 1) * W * H);
    finite[i] = finite[lfill];
  }
  for (let i = 0; i < rfill; i++) { // replicate last patch
    const dst = lfill + raw + i;
    patches.copyWithin(dst * W * H, (lfill + raw - 1) * W * H, (lfill + raw) * W * H);
    finite[dst] = finite[lfill + raw - 1];
  }
  return { patches, count, finite };
}

/* ---------------- Viterbi + energy gate ---------------- */

/** Generic Viterbi decode. emission: Float64Array [T][K] log-probs; transition: [K][K]. */
function viterbiDecode(emission, T, K, transition) {
  const states = new Int32Array(T);
  if (!T) return states;
  let prev = new Float64Array(K);
  for (let k = 0; k < K; k++) prev[k] = emission[k] - Math.log(K);
  const back = new Int32Array(T * K);
  for (let t = 1; t < T; t++) {
    const cur = new Float64Array(K);
    for (let j = 0; j < K; j++) {
      let best = -Infinity, arg = 0;
      for (let i = 0; i < K; i++) {
        const v = prev[i] + transition[i * K + j];
        if (v > best) { best = v; arg = i; }
      }
      cur[j] = emission[t * K + j] + best;
      back[t * K + j] = arg;
    }
    prev = cur;
  }
  let last = 0;
  for (let k = 1; k < K; k++) if (prev[k] > prev[last]) last = k;
  states[T - 1] = last;
  for (let t = T - 1; t > 0; t--) states[t - 1] = back[t * K + states[t]];
  return states;
}

/**
 * Upstream energy activity on the 20 ms grid: threshold = mean finite
 * log-energy + log(energyRatio), Viterbi-smoothed at 10 ms, then [::2].
 * @returns {Uint8Array} 1 = energy, 0 = noEnergy, length ceil(logEnergy.length/2)
 */
function energyActivity(logEnergy, energyRatio = 0.03) {
  const T = logEnergy?.length || 0;
  const out = new Uint8Array(Math.ceil(T / 2));
  if (!T) return out;
  let sum = 0, n = 0;
  for (const v of logEnergy) if (Number.isFinite(v)) { sum += v; n++; }
  if (!n) return out; // all silence
  const threshold = sum / n + Math.log(energyRatio);
  const eps = 1e-10;
  const emission = new Float64Array(T * 2);
  for (let t = 0; t < T; t++) {
    const active = logEnergy[t] > threshold ? 1 : 0;
    emission[t * 2] = Math.log(active ? eps : 1 - eps);
    emission[t * 2 + 1] = Math.log(active ? 1 - eps : eps);
  }
  const cost = -150 * Math.log(10);
  const transition = new Float64Array([ -5, cost, cost, 0 ]); // log_trans_exp(150, cost0=-5)
  const states = viterbiDecode(emission, T, 2, transition);
  for (let i = 0; i < out.length; i++) out[i] = states[i * 2];
  return out;
}

/* ---------------- aggregation + gate ---------------- */

/**
 * Aggregate per-patch posteriors into fractions/segments.
 * @param {Float32Array} posteriors [count][3] speech/music/noise
 * @param {Uint8Array} energy [count] 1=energy 0=noEnergy
 * @param {number} startSec absolute time of patch 0
 */
function aggregatePosteriors(posteriors, energy, startSec = 0) {
  const count = energy.length;
  const labels = new Array(count).fill('noEnergy');
  // 3-class Viterbi inside each contiguous energy run (upstream per-segment).
  const switchCost = -80 * Math.log(10); // diag_trans_exp(80, 3)
  const transition = new Float64Array(9).fill(switchCost);
  transition[0] = transition[4] = transition[8] = 0;
  let t = 0;
  while (t < count) {
    if (!energy[t]) { t++; continue; }
    let end = t;
    while (end < count && energy[end]) end++;
    const len = end - t;
    const emission = new Float64Array(len * 3);
    for (let i = 0; i < len; i++) {
      for (let k = 0; k < 3; k++) {
        emission[i * 3 + k] = Math.log(Math.max(posteriors[(t + i) * 3 + k], 1e-12));
      }
    }
    const states = viterbiDecode(emission, len, 3, transition);
    for (let i = 0; i < len; i++) labels[t + i] = INA_CLASSES[states[i]];
    t = end;
  }
  const counts = { speech: 0, music: 0, noise: 0, noEnergy: 0 };
  const meanPosterior = [0, 0, 0];
  let energyFrames = 0;
  for (let i = 0; i < count; i++) {
    counts[labels[i]]++;
    if (energy[i]) {
      energyFrames++;
      for (let k = 0; k < 3; k++) meanPosterior[k] += posteriors[i * 3 + k];
    }
  }
  if (energyFrames) for (let k = 0; k < 3; k++) meanPosterior[k] /= energyFrames;
  const frac = (v) => (count ? +(v / count).toFixed(4) : 0);
  const segments = [];
  for (let i = 0; i < count;) {
    let j = i + 1;
    while (j < count && labels[j] === labels[i]) j++;
    segments.push({
      label: labels[i],
      startSec: +(startSec + i * INA_FRAME_SEC).toFixed(3),
      endSec: +(startSec + j * INA_FRAME_SEC).toFixed(3),
    });
    i = j;
  }
  return {
    frames: count,
    durationSec: +(count * INA_FRAME_SEC).toFixed(3),
    fractions: {
      speech: frac(counts.speech), music: frac(counts.music),
      noise: frac(counts.noise), noEnergy: frac(counts.noEnergy),
    },
    meanPosterior: {
      speech: +meanPosterior[0].toFixed(4),
      music: +meanPosterior[1].toFixed(4),
      noise: +meanPosterior[2].toFixed(4),
    },
    segments,
  };
}

/**
 * Gate decision. Thresholds are a starting proposal — calibrate on real
 * files before trusting 'allow'. 'veto'/'abstain' both mean: safe BSRNN lane.
 * This can only ever *permit* an HTD candidacy HybridRoute already found;
 * it never creates one and never overrides the mono rule.
 */
function decideGate(stats, options = {}) {
  const allowMusic = options.allowMusicFraction ?? 0.5;
  const maxSpeechForAllow = options.maxSpeechFractionForAllow ?? 0.35;
  const f = stats?.fractions || { speech: 0, music: 0, noise: 0, noEnergy: 1 };
  if (!stats?.frames || f.noEnergy >= 0.9) {
    return { htdGate: 'abstain', reason: 'ina: no usable energy, safe lane' };
  }
  if (f.music >= allowMusic && f.speech <= maxSpeechForAllow) {
    return { htdGate: 'allow', reason: `ina: music ${(f.music * 100).toFixed(0)}% of analyzed audio` };
  }
  if (f.speech + f.noise >= 0.6 || f.music < 0.25) {
    return { htdGate: 'veto', reason: `ina: speech/noise dominant (music ${(f.music * 100).toFixed(0)}%), safe lane` };
  }
  return { htdGate: 'abstain', reason: 'ina: mixed content, safe lane' };
}

/* ---------------- segmenter ---------------- */

class InaSegmenter {
  /**
   * @param {{createSession: Function, Tensor: Function, model: any,
   *          batchSize?: number, energyRatio?: number}} deps
   *   createSession(model) -> Promise<session with run(feeds)>
   *   model: same-origin URL string or Uint8Array of ina_smn.onnx
   */
  constructor({ createSession, Tensor, model, batchSize = 256, energyRatio = 0.03 } = {}) {
    if (typeof createSession !== 'function' || typeof Tensor !== 'function') {
      throw new TypeError('InaSegmenter: inject { createSession, Tensor, model }');
    }
    this.createSession = createSession;
    this.Tensor = Tensor;
    this.model = model;
    this.batchSize = batchSize;
    this.energyRatio = energyRatio;
    this.session = null;
  }

  async init() {
    if (!this.session) this.session = await this.createSession(this.model);
    return this.session;
  }

  /** Run the net over normalized patches. @returns {Promise<Float32Array>} [count][3] */
  async predictPatches(patches, count, finite) {
    await this.init();
    const out = new Float32Array(count * 3);
    const patchSize = INA_PATCH_FRAMES * INA_MEL_BANDS;
    for (let start = 0; start < count; start += this.batchSize) {
      const batch = Math.min(this.batchSize, count - start);
      const input = new this.Tensor('float32',
        patches.subarray(start * patchSize, (start + batch) * patchSize),
        [batch, INA_PATCH_FRAMES, INA_MEL_BANDS]);
      const result = await this.session.run({ input });
      const data = result.output?.data ?? result[this.session.outputNames?.[0]]?.data;
      if (!data || data.length < batch * 3) throw new Error('InaSegmenter: bad model output');
      out.set(data.subarray(0, batch * 3), start * 3);
    }
    for (let i = 0; i < count; i++) {
      if (finite && !finite[i]) { out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = 1 / 3; }
    }
    return out;
  }

  /**
   * Analyze channel data and return the gate verdict. Long files are
   * sampled in evenly spaced windows so import/Process never scans a whole
   * long file (mirrors HybridRoute's bounded analysis).
   * @param {Float32Array[]} channelData
   * @param {number} sampleRate
   * @param {{maxWindows?: number, windowSec?: number, gate?: object}} [options]
   * @returns {Promise<{available: boolean, htdGate: string, reason: string,
   *   fractions: object, meanPosterior: object, segments: Array,
   *   analyzedSec: number, windows: Array}>}
   */
  async analyze(channelData, sampleRate = 48000, options = {}) {
    const mono = downmixMono(channelData);
    const durationSec = sampleRate ? mono.length / sampleRate : 0;
    // Bounded by default: ~12 s analyzed. Measured single-thread WASM in
    // Node: ~5.3 ms/patch, 50 patches/s => ~3.2 s for the default budget.
    // WebGPU / threaded WASM in-browser should be faster (unmeasured here).
    const windowSec = options.windowSec ?? 4;
    const maxWindows = options.maxWindows ?? 3;
    const windows = [];
    if (durationSec <= windowSec * maxWindows) {
      windows.push({ startSec: 0, endSec: durationSec });
    } else {
      for (let i = 0; i < maxWindows; i++) {
        const center = (durationSec * (i + 0.5)) / maxWindows;
        windows.push({
          startSec: Math.max(0, center - windowSec / 2),
          endSec: Math.min(durationSec, center + windowSec / 2),
        });
      }
    }
    const perWindow = [];
    let totalFrames = 0;
    const weighted = { speech: 0, music: 0, noise: 0, noEnergy: 0 };
    const weightedPost = [0, 0, 0];
    let energyFramesTotal = 0;
    for (const win of windows) {
      const slice = mono.subarray(
        Math.floor(win.startSec * sampleRate), Math.ceil(win.endSec * sampleRate));
      const mono16k = resampleTo16k(slice, sampleRate);
      const { mspec, frames, logEnergy, difflen } = extractMelFeatures(mono16k);
      if (!frames) continue;
      const { patches, count, finite } = buildPatches(mspec, frames);
      let useCount = count;
      if (difflen > 0) useCount = Math.max(0, count - Math.floor(difflen / 2)); // upstream trim
      const posteriors = await this.predictPatches(patches, count, finite);
      const energyFull = energyActivity(logEnergy, this.energyRatio);
      const energy = new Uint8Array(useCount);
      energy.set(energyFull.subarray(0, Math.min(useCount, energyFull.length)));
      const stats = aggregatePosteriors(
        posteriors.subarray(0, useCount * 3), energy, win.startSec);
      perWindow.push({ ...win, ...stats });
      totalFrames += stats.frames;
      for (const k of Object.keys(weighted)) weighted[k] += stats.fractions[k] * stats.frames;
      const ef = stats.frames * (1 - stats.fractions.noEnergy);
      energyFramesTotal += ef;
      weightedPost[0] += stats.meanPosterior.speech * ef;
      weightedPost[1] += stats.meanPosterior.music * ef;
      weightedPost[2] += stats.meanPosterior.noise * ef;
    }
    const fractions = {};
    for (const k of Object.keys(weighted)) {
      fractions[k] = totalFrames ? +(weighted[k] / totalFrames).toFixed(4) : 0;
    }
    const meanPosterior = {
      speech: energyFramesTotal ? +(weightedPost[0] / energyFramesTotal).toFixed(4) : 0,
      music: energyFramesTotal ? +(weightedPost[1] / energyFramesTotal).toFixed(4) : 0,
      noise: energyFramesTotal ? +(weightedPost[2] / energyFramesTotal).toFixed(4) : 0,
    };
    const combined = { frames: totalFrames, fractions, meanPosterior };
    const { htdGate, reason } = decideGate(combined, options.gate);
    return {
      available: totalFrames > 0,
      htdGate, reason, fractions, meanPosterior,
      segments: perWindow.flatMap((w) => w.segments),
      analyzedSec: +(totalFrames * INA_FRAME_SEC).toFixed(2),
      windows: perWindow.map(({ startSec, endSec, fractions: f }) => ({ startSec, endSec, fractions: f })),
    };
  }
}



scope.vipIna={InaSegmenter,decideGate};
})(typeof self!=='undefined'?self:globalThis);
