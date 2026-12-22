/**
 * WhisperHunterAI — listen→process spectral separation engine
 * 100% local · no cloud · single-pass STFT compatible
 */
'use strict';

function sigmoid(x) {
  return 1 / (1 + Math.exp(-x));
}

// Hardening helpers: a single NaN/Infinity from a slider, worker, or corrupt
// sample must never poison the noise PSD or turn a whole stem into NaNs.
function _finite(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function _clamp01(v, fallback = 0) {
  return Math.max(0, Math.min(1, _finite(v, fallback)));
}
function _pow2Fft(v, fallback = 4096) {
  const n = _finite(v, fallback);
  const clamped = Math.max(256, Math.min(16384, n));
  return 2 ** Math.round(Math.log2(clamped));
}
function _sample(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Map UI 0–100 to sigmoid DSP param centered at 50 */
export function mapWhisperUi(uiValue) {
  const ui = Math.max(0, Math.min(100, Number.isNaN(Number(uiValue)) ? 0 : Number(uiValue)));
  return sigmoid((ui - 50) / 15);
}

/** Detect runtime shell: desktop Electron, native Android, or browser */
export function detectWhisperPlatform() {
  if (typeof globalThis !== 'undefined' && globalThis.vipDesktop?.openFile) return 'desktop';
  const cap = typeof window !== 'undefined' ? window.Capacitor : null;
  if (cap?.isNativePlatform?.()) {
    const p = cap.getPlatform?.() || 'web';
    if (p === 'android') return 'android';
    if (p === 'ios') return 'ios';
  }
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
  if (/Android/i.test(ua)) return 'android';
  return 'browser';
}

/** Platform-tuned WhisperHunter limits (desktop / browser / Android WebView) */
export function getWhisperPlatformProfile(platform = detectWhisperPlatform()) {
  switch (platform) {
    case 'android':
      return {
        platform: 'android',
        maxChunks: 6,
        timeoutMs: 4000,
        chunkYieldMs: 4,
        mlEnabled: true,
        forensicCap: 1,
        minPasses: 1,
      };
    case 'ios':
      return {
        platform: 'ios',
        maxChunks: 6,
        timeoutMs: 4000,
        chunkYieldMs: 2,
        mlEnabled: true,
        forensicCap: 1,
        minPasses: 1,
      };
    case 'desktop':
      return {
        platform: 'desktop',
        maxChunks: 12,
        timeoutMs: 3500,
        chunkYieldMs: 0,
        mlEnabled: true,
        forensicCap: 1,
        minPasses: 1,
      };
    default:
      return {
        platform: 'browser',
        maxChunks: 10,
        timeoutMs: 3500,
        chunkYieldMs: 0,
        mlEnabled: true,
        forensicCap: 1,
        minPasses: 1,
      };
  }
}

/** Create or resync the global WhisperHunter instance for the active sample rate */
export function ensureWhisperHunterInstance(fftSize = 4096, sampleRate = 48000) {
  const sr = Math.max(8000, Math.min(192000, _finite(sampleRate, 48000)));
  const bins = _pow2Fft(fftSize);
  if (typeof window === 'undefined') {
    return new WhisperHunterAI(bins, sr);
  }
  const existing = window._vipWhisperHunter;
  if (existing && existing.sampleRate === sr && existing.fftSize === bins) {
    return existing;
  }
  const hunter = new WhisperHunterAI(bins, sr);
  window._vipWhisperHunter = hunter;
  return hunter;
}

/** Heuristic voice mask when ML worker is unavailable (offline-safe fallback) */
export function buildHeuristicMask(envProfile, halfBins = 2049) {
  halfBins = Math.max(1, Math.min(65537, Math.floor(_finite(halfBins, 2049))));
  const env = envProfile || {};
  const speech = _clamp01(env.speechPresence ?? env.voiceRatio, 0.3);
  const music = _clamp01(env.musicRatio, 0.2);
  // Stronger mid-band (formants) when speech dominates; suppress bass when music-heavy.
  const base = 0.32 + speech * 0.42;
  const voiceStart = Math.floor(halfBins * 0.06);
  const voiceEnd = Math.floor(halfBins * 0.48);
  const formantCore = Math.floor(halfBins * 0.12);
  const formantHi = Math.floor(halfBins * 0.32);
  const masks = new Array(halfBins);
  for (let i = 0; i < halfBins; i++) {
    let voiceWeight = 0.55;
    if (i >= voiceStart && i <= voiceEnd) voiceWeight = 1.05;
    if (i >= formantCore && i <= formantHi) voiceWeight = 1.28;
    // Soft-kill sub-bass when club/music dominates.
    if (i < Math.floor(halfBins * 0.04)) voiceWeight *= (1 - music * 0.55);
    // Soften extreme highs (hiss) slightly.
    if (i > Math.floor(halfBins * 0.55)) voiceWeight *= 0.82;
    masks[i] = Math.min(0.96, Math.max(0.04, base * voiceWeight));
  }
  return masks;
}

function _goertzelPower(data, offset, len, sampleRate, targetHz) {
  const k = Math.round(0.5 + (len * targetHz) / sampleRate);
  const w = (2 * Math.PI * k) / len;
  const cosine = Math.cos(w);
  const coeff = 2 * cosine;
  let q0 = 0;
  let q1 = 0;
  let q2 = 0;
  for (let i = 0; i < len; i++) {
    const s = _sample(data[offset + i]);
    q0 = coeff * q1 - q2 + s;
    q2 = q1;
    q1 = q0;
  }
  const real = q1 - q2 * cosine;
  const imag = q2 * Math.sin(w);
  return (real * real + imag * imag) / Math.max(1, len);
}

/** Hann-windowed radix-2 FFT magnitude spectrum (worklet/test safe, no imports) */
function _frameMagnitude(data, offset, fftSize, halfN, _sampleRate = 48000) {
  const re = new Float32Array(fftSize);
  const im = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) {
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / fftSize));
    re[i] = _sample(data[offset + i]) * w;
  }

  let j = 0;
  for (let i = 0; i < fftSize; i++) {
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
    let m = fftSize >> 1;
    while (m >= 1 && j >= m) { j -= m; m >>= 1; }
    j += m;
  }

  for (let size = 2; size <= fftSize; size <<= 1) {
    const half = size >> 1;
    const step = (2 * Math.PI) / size;
    for (let i = 0; i < fftSize; i += size) {
      for (let k = 0; k < half; k++) {
        const angle = step * k;
        const wr = Math.cos(angle);
        const wi = -Math.sin(angle);
        const a = i + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }

  const mag = new Float32Array(halfN);
  for (let k = 0; k < halfN; k++) {
    mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k] + 1e-18);
  }
  return mag;
}

function _bandEnergyGoertzel(data, offset, len, sampleRate, freqs) {
  let sum = 0;
  for (let fi = 0; fi < freqs.length; fi++) {
    sum += _goertzelPower(data, offset, len, sampleRate, freqs[fi]);
  }
  return sum / freqs.length;
}

/** Multi-frame spectral analysis for WhisperHunter environment profiling */
export function analyzeAcousticEnvironment(buffer) {
  if (!buffer || !buffer.getChannelData) {
    return { rt60: 400, dominantNoise: 'crowd', noiseFloor: -40, speechPresence: 0.5, voiceRatio: 0.3, musicRatio: 0.2 };
  }
  const sr = Math.max(8000, Math.min(192000, _finite(buffer.sampleRate, 48000)));
  let data;
  try { data = buffer.getChannelData(0); } catch (_) { data = null; }
  if (!data || !data.length) {
    return { rt60: 400, dominantNoise: 'crowd', noiseFloor: -40, speechPresence: 0.5, voiceRatio: 0.3, musicRatio: 0.2 };
  }
  const analyzeLen = Math.min(data.length, Math.floor(sr * 1.5));
  const FFT = 2048;
  const hop = FFT / 2;
  const maxFrames = 8;
  const bassFreqs = [60, 90, 120];
  const midFreqs = [400, 800, 1500, 2200];
  const highFreqs = [3500, 5000, 7000];
  const voiceFreqs = [300, 500, 800, 1200, 1800, 2600, 3200];

  let bass = 0;
  let mid = 0;
  let high = 0;
  let voice = 0;
  let frames = 0;
  for (let off = 0; off + FFT <= analyzeLen && frames < maxFrames; off += hop * 2) {
    bass += _bandEnergyGoertzel(data, off, FFT, sr, bassFreqs);
    mid += _bandEnergyGoertzel(data, off, FFT, sr, midFreqs);
    high += _bandEnergyGoertzel(data, off, FFT, sr, highFreqs);
    voice += _bandEnergyGoertzel(data, off, FFT, sr, voiceFreqs);
    frames++;
  }
  if (frames > 0) {
    bass /= frames;
    mid /= frames;
    high /= frames;
    voice /= frames;
  }
  const total = bass + mid + high + voice + 1e-12;

  let rms = 0;
  for (let i = 0; i < analyzeLen; i++) { const v = _sample(data[i]); rms += v * v; }
  rms = Math.sqrt(rms / Math.max(1, analyzeLen));
  const noiseFloor = 20 * Math.log10(rms + 1e-12);

  let rt60 = 400;
  let peak = 0;
  let peakIdx = 0;
  for (let i = 0; i < analyzeLen; i++) {
    const a = Math.abs(_sample(data[i]));
    if (a > peak) { peak = a; peakIdx = i; }
  }
  const thresh = peak * 0.01;
  for (let i = peakIdx; i < analyzeLen; i++) {
    if (Math.abs(_sample(data[i])) < thresh) {
      rt60 = ((i - peakIdx) / sr) * 1000;
      break;
    }
  }

  const voiceRatio = voice / (total + 1e-12);
  const musicRatio = bass / (mid + bass + 1e-12);
  const speechPresence = Math.min(1, voiceRatio * 2.2);

  let dominantNoise = 'crowd';
  if (musicRatio > 0.55 && bass > mid * 0.9) dominantNoise = 'music';
  else if (mid > bass * 1.15) dominantNoise = 'crowd';
  else if (rt60 < 200) dominantNoise = 'hum';
  else if (high > mid * 0.45) dominantNoise = 'traffic';

  return {
    rt60: Math.round(rt60),
    dominantNoise,
    noiseFloor,
    speechPresence,
    voiceRatio,
    musicRatio,
  };
}

/** Aggregate ML mask confidence from per-bin mask values */
export function maskConfidence(masks) {
  if (!masks || !masks.length) return 0.35;
  let sum = 0;
  let voiceSum = 0;
  let voiceCount = 0;
  const voiceStart = Math.floor(masks.length * 0.08);
  const voiceEnd = Math.floor(masks.length * 0.45);
  for (let i = 0; i < masks.length; i++) {
    const v = Math.max(0, Math.min(1, Number(masks[i]) || 0));
    sum += v;
    if (i >= voiceStart && i <= voiceEnd) {
      voiceSum += v;
      voiceCount++;
    }
  }
  const globalAvg = sum / masks.length;
  const voiceAvg = voiceCount > 0 ? voiceSum / voiceCount : globalAvg;
  return voiceAvg * 0.7 + globalAvg * 0.3;
}

/** Chunked BSRNN mask inference across the file (local worker) */
export async function chunkedMaskInference(audioBuffer, worker, options = {}) {
  const masks = [];
  if (!audioBuffer || !worker || options.mlEnabled === false) return masks;
  if (typeof audioBuffer.getChannelData !== 'function') return masks;

  const data = audioBuffer.getChannelData(0);
  if (!data || !data.length) return masks;

  if (typeof worker.addEventListener !== 'function'
    || typeof worker.removeEventListener !== 'function'
    || typeof worker.postMessage !== 'function') return masks;
  const sr = Math.max(8000, Math.min(192000, _finite(audioBuffer.sampleRate, 48000)));
  const FFT = _pow2Fft(options.fftSize);
  const halfN = FFT / 2 + 1;
  const hop = Math.max(1, Math.floor(_finite(options.hop, Math.floor(FFT / 2))));
  const maxChunks = Math.max(1, Math.min(64, Math.floor(_finite(options.maxChunks, 12))));
  const timeoutMs = Math.max(500, Math.min(30000, _finite(options.timeoutMs, 6000)));
  const chunkYieldMs = Math.max(0, Math.min(1000, _finite(options.chunkYieldMs, 0)));
  const callIdBase = options.callIdBase || 0;

  const positions = [];
  for (let off = 0; off + FFT <= data.length && positions.length < maxChunks; off += hop * 4) {
    positions.push(off);
  }
  if (!positions.length && data.length >= FFT / 4) positions.push(0);

  for (let ci = 0; ci < positions.length; ci++) {
    if (chunkYieldMs > 0 && ci > 0) {
      await new Promise((resolve) => setTimeout(resolve, chunkYieldMs));
    }
    const off = positions[ci];
    const mag = _frameMagnitude(data, off, FFT, halfN, sr);
    const id = callIdBase + ci + 1;
    try {
      const fallbackMask = () => buildHeuristicMask(options.envProfile, halfN);
      const result = await new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          worker.removeEventListener('message', handler);
          if (timer) clearTimeout(timer);
          resolve(value);
        };
        const handler = (ev) => {
          // ml-worker replies {type:'mask', id, mask} (older builds omitted
          // the id); this handler previously waited for 'maskResult', which
          // the worker never sends, so every chunk burned the full timeout
          // and fell back to the raw magnitude as a fake mask.
          if (!ev.data) return;
          if (ev.data.type === 'error' && (ev.data.id === undefined || ev.data.id === id)) {
            finish(fallbackMask());
          } else if ((ev.data.type === 'mask' || ev.data.type === 'maskResult')
            && (ev.data.id === undefined || ev.data.id === id)) {
            finish(ev.data.mask || fallbackMask());
          }
        };
        worker.addEventListener('message', handler);
        const magClone = mag.slice();
        try {
          worker.postMessage(
            { type: 'infer', model: 'bsrnn', mag: magClone.buffer, id },
            [magClone.buffer]
          );
        } catch (_postErr) {
          finish(fallbackMask());
          return;
        }
        if (!settled) timer = setTimeout(() => finish(fallbackMask()), timeoutMs);
      });
      // Sanitize worker output: clamp to [0,1], pad/truncate to halfN so a
      // malformed mask can never shift bin alignment or inject NaN gains.
      const raw = (result instanceof Float32Array || Array.isArray(result)) ? result : fallbackMask();
      for (let i = 0; i < halfN; i++) masks.push(_clamp01(raw[i], 0.3));
    } catch (_) {
      let peak = 0;
      for (let i = 0; i < halfN; i++) if (mag[i] > peak) peak = mag[i];
      for (let i = 0; i < halfN; i++) masks.push(mag[i] / (peak + 1e-9));
    }
  }
  return masks;
}

export class WhisperHunterAI {
  constructor(fftSize = 4096, sampleRate = 48000) {
    this.fftSize = _pow2Fft(fftSize);
    this.sampleRate = Math.max(8000, Math.min(192000, _finite(sampleRate, 48000)));
    this.halfBins = this.fftSize / 2 + 1;
    this.noiseFloor = 0;
    this.noisePsd = new Float32Array(this.halfBins);
    this._alpha = 0.90;
    this._speechAlpha = 0.985;
    this._f0Est = 180;
    this._binHz = sampleRate / fftSize;
    // Broader band catches whispered fricatives (~200–5.5 kHz).
    this._voiceLo = Math.min(this.halfBins - 1, Math.round(200 / this._binHz));
    this._voiceHi = Math.min(this.halfBins - 1, Math.round(5500 / this._binHz));
    this._formantLo = Math.min(this.halfBins - 1, Math.round(400 / this._binHz));
    this._formantHi = Math.min(this.halfBins - 1, Math.round(3200 / this._binHz));
    this._epsilon = 1e-10;
    this._prevVad = 0;
    this._hangover = 0;
  }

  reset() {
    this.noiseFloor = 0;
    this.noisePsd.fill(0);
    this._f0Est = 180;
    this._prevVad = 0;
    this._hangover = 0;
  }

  /** Seed noise PSD from quiet frames at the start of a buffer (between forensic passes) */
  seedNoiseFromAudio(data, sampleRate = this.sampleRate) {
    if (!data || !data.length) return 0;
    const sr = Math.max(8000, Math.min(192000, _finite(sampleRate, this.sampleRate)));
    if (sr !== this.sampleRate) {
      this.sampleRate = sr;
      this._binHz = sr / this.fftSize;
      this._voiceLo = Math.round(200 / this._binHz);
      this._voiceHi = Math.round(5500 / this._binHz);
      this._formantLo = Math.round(400 / this._binHz);
      this._formantHi = Math.round(3200 / this._binHz);
    }
    const FFT = this.fftSize;
    const halfN = this.halfBins;
    const hop = FFT / 2;
    const analyzeLen = Math.min(data.length, Math.floor(sr * 1.5));
    let seeded = 0;
    for (let off = 0; off + FFT <= analyzeLen; off += hop) {
      const mags = _frameMagnitude(data, off, FFT, halfN, sr);
      let energy = 0;
      for (let k = 0; k < halfN; k++) energy += mags[k] * mags[k];
      energy /= halfN;
      if (!Number.isFinite(energy)) continue;
      if (energy < this.noiseFloor * 2.5 || this.noiseFloor === 0) {
        this.noiseFloor = this._alpha * this.noiseFloor + (1 - this._alpha) * energy;
        for (let k = 0; k < halfN; k++) {
          this.noisePsd[k] = this._alpha * this.noisePsd[k] + (1 - this._alpha) * mags[k] * mags[k];
        }
        seeded++;
      }
    }
    return seeded;
  }

  _trackF0(mags) {
    const binHz = this._binHz;
    const f0Lo = Math.max(1, Math.round(80 / binHz));
    const f0Hi = Math.min(this.halfBins - 1, Math.round(420 / binHz));
    let peak = 0;
    let peakBin = 0;
    for (let k = f0Lo; k <= f0Hi; k++) {
      if (mags[k] > peak) { peak = mags[k]; peakBin = k; }
    }
    if (peak > 1e-8) {
      const f0 = peakBin * binHz;
      this._f0Est = 0.82 * this._f0Est + 0.18 * f0;
    }
  }

  /**
   * Process one STFT frame in-place on complex spectrum.
   * @returns {number} vad flag 0|1
   */
  processFrame(re, im, params = {}) {
    if (!re || !im || re.length < this.halfBins || im.length < this.halfBins) return 0;
    if (!Number.isFinite(this.noiseFloor)) this.reset();
    const halfN = this.halfBins;
    const p = params || {};
    const pClarity = _clamp01(p.clarity, 0.5);
    const pSensitive = _clamp01(p.sensitivity, 0.5);
    const pThreshold = _clamp01(p.threshold, 0.5);
    const pHarmonic = _clamp01(p.harmonic, 0);

    let energy = 0;
    let voiceEnergy = 0;
    let formantEnergy = 0;
    let geoSum = 0;
    let arithSum = 0;
    const mags = new Float32Array(halfN);

    for (let k = 0; k < halfN; k++) {
      const mag = Math.hypot(_sample(re[k]), _sample(im[k]));
      mags[k] = mag;
      const pow = mag * mag;
      energy += pow;
      if (k >= this._voiceLo && k <= this._voiceHi) {
        voiceEnergy += pow;
        arithSum += mag;
        geoSum += Math.log(mag + 1e-12);
      }
      if (k >= this._formantLo && k <= this._formantHi) formantEnergy += pow;
    }
    energy /= halfN;
    const voiceRatio = voiceEnergy / (energy * halfN + this._epsilon);
    const formantRatio = formantEnergy / (voiceEnergy + this._epsilon);
    const voiceBins = Math.max(1, this._voiceHi - this._voiceLo);
    const flatness = arithSum > 1e-12
      ? Math.exp(geoSum / voiceBins) / (arithSum / voiceBins + 1e-12)
      : 1;

    // Adaptive VAD: lower energy gate for whispers, hangover to keep phrase tails.
    const thetaE = Math.max(this.noiseFloor * (0.35 + 0.45 * pSensitive), 1e-13);
    const voiceGate = 0.08 + 0.18 * (1 - pSensitive);
    const flatGate = 0.48 + 0.16 * pSensitive;
    const formantGate = 0.18 + 0.12 * pSensitive;
    let vad = (energy > thetaE * 0.04)
      && (voiceRatio > voiceGate)
      && (flatness < flatGate || formantRatio > formantGate) ? 1 : 0;

    // Hangover: keep gate open ~3 frames after speech to avoid chopping whispers.
    if (vad) {
      this._hangover = 3;
    } else if (this._hangover > 0) {
      this._hangover -= 1;
      vad = 1;
    }
    this._prevVad = vad;

    const alpha = vad ? this._speechAlpha : this._alpha;
    if (vad === 0) {
      this.noiseFloor = alpha * this.noiseFloor + (1 - alpha) * energy;
      for (let k = 0; k < halfN; k++) {
        this.noisePsd[k] = alpha * this.noisePsd[k] + (1 - alpha) * mags[k] * mags[k];
      }
      // Gate noise-only frames down; returning them untouched left every
      // pause between whispered phrases at full noise level.
      const gate = Math.max(0.03, pClarity * 0.12);
      for (let k = 0; k < halfN; k++) { re[k] *= gate; im[k] *= gate; }
      return 0;
    }

    this._trackF0(mags);

    // Soft Wiener + formant emphasis — clearer whispers without musical noise.
    const wStr = 0.85 + 1.9 * pThreshold;
    const oversub = 1.05 + 2.4 * pThreshold;
    const minGain = Math.max(0.06, pClarity * 0.42);
    const binHz = this._binHz;

    for (let k = 0; k < halfN; k++) {
      const sigPow = mags[k] * mags[k];
      const noisePow = this.noisePsd[k] + this._epsilon;
      const snrNum = Math.max(0, sigPow - oversub * noisePow);
      const wiener = snrNum / (sigPow + 0.015 * noisePow);
      let gain = Math.pow(Math.max(0, wiener), wStr);

      const inVoice = k >= this._voiceLo && k <= this._voiceHi;
      const inFormant = k >= this._formantLo && k <= this._formantHi;
      const outBandWeight = inVoice ? 1 : 0.22 + 0.28 * (1 - pThreshold);
      gain = Math.max(minGain * outBandWeight, gain);

      if (inFormant && voiceRatio > 0.12) {
        gain = Math.min(2.1, gain * (1 + 0.28 * pClarity));
      } else if (inVoice && voiceRatio > 0.18) {
        gain = Math.min(1.85, gain * (1 + 0.18 * pClarity));
      }

      // Spectral floor tilt: protect low formants for whispered vowels.
      if (k < this._formantLo && k > 0) {
        gain = Math.max(gain, minGain * 0.55);
      }

      gain = Math.max(0, Math.min(2.5, _finite(gain, minGain)));
      re[k] = _sample(re[k]) * gain;
      im[k] = _sample(im[k]) * gain;
    }

    if (pHarmonic > 0.06) {
      const maxH = pHarmonic > 0.4 ? 8 : 6;
      for (let h = 1; h <= maxH; h++) {
        const kh = Math.round((h * this._f0Est) / binHz);
        for (let dk = -1; dk <= 1; dk++) {
          const k = kh + dk;
          if (k > 0 && k < halfN) {
            const boost = 1 + (pHarmonic * 0.48) / h;
            re[k] *= boost;
            im[k] *= boost;
          }
        }
      }
    }

    return 1;
  }

  processMagnitudes(mag, pha, params) {
    if (!mag || !pha) return 0;
    const halfN = Math.min(mag.length, pha.length, this.halfBins);
    const re = new Float32Array(this.halfBins);
    const im = new Float32Array(this.halfBins);
    for (let k = 0; k < halfN; k++) {
      const m = Math.max(0, _finite(mag[k], 0));
      const ph = _finite(pha[k], 0);
      re[k] = m * Math.cos(ph);
      im[k] = m * Math.sin(ph);
    }
    const vad = this.processFrame(re, im, params);
    for (let k = 0; k < halfN; k++) {
      mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    }
    return vad;
  }
}

if (typeof window !== 'undefined') {
  window.WhisperHunterAI = WhisperHunterAI;
  window.mapWhisperUi = mapWhisperUi;
  window.analyzeAcousticEnvironment = analyzeAcousticEnvironment;
  window.chunkedMaskInference = chunkedMaskInference;
  window.maskConfidence = maskConfidence;
  window.detectWhisperPlatform = detectWhisperPlatform;
  window.getWhisperPlatformProfile = getWhisperPlatformProfile;
  window.ensureWhisperHunterInstance = ensureWhisperHunterInstance;
  window.buildHeuristicMask = buildHeuristicMask;
}
/** AUD-002: CSS-visible != non-zero box on mobile. Guard layout, defer via RO. */
export function ensureWhisperHunterLayout(el, RO = globalThis.ResizeObserver) {
  if (!el?.getBoundingClientRect) return false;
  const fix = () => { const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) { el.dataset.layoutOk = '1'; return true; }
    el.style.minHeight = el.style.minHeight || '44px'; el.style.minWidth = el.style.minWidth || '120px';
    el.dataset.layoutOk = '0'; return false; };
  if (fix()) return true;
  if (typeof RO === 'function') { const ro = new RO(() => { if (fix()) ro.disconnect(); }); ro.observe(el); }
  return false;
}
if (typeof document !== 'undefined') {
  const boot = () => ensureWhisperHunterLayout(document.getElementById('btn-whisper-hunter'));
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
}
