/* ============================================
   VoiceIsolate Pro v25.0.2 — DSPCore
   Threads from Space v13 · Pure DSP Math
   STFT/iSTFT · Biquad · Spectral · ERB
   Adaptive Wiener · Harmonic v2 · Noise Class
   ============================================ */

'use strict';

function vipWavEncoder() {
  if (typeof globalThis !== 'undefined' && globalThis.VIPWavEncoder) return globalThis.VIPWavEncoder;
  if (typeof require === 'function' && typeof process !== 'undefined' && process.cwd) {
    var fs = require('fs');
    var path = require('path');
    var file = path.join(process.cwd(), 'src/core/wav-encoder-impl.js');
    (new Function(fs.readFileSync(file, 'utf8')))();
    if (globalThis.VIPWavEncoder) return globalThis.VIPWavEncoder;
  }
  throw new Error('[VIP] WAV encoder module was not loaded');
}

/**
 * Per-bin adaptive noise floor tracker using a minimum statistics approach
 * (Martin 2001). Maintains a rolling minimum over a configurable window of
 * past noise-magnitude estimates and updates only during VAD-inactive frames.
 */
/**
 * AdaptiveNoiseFloor: used by applyAdaptiveWiener()
 * Tracks minimum statistics. Designed for offline Creator Mode
 * and Forensic Mode where latency is acceptable.
 */
class AdaptiveNoiseFloor {
  /**
   * @param {number} numBins      - Number of FFT bins (fftSize/2 + 1)
   * @param {number} smoothingMs  - Noise-floor smoothing time constant in ms
   * @param {number} hopSize      - Hop size in samples
   * @param {number} sampleRate   - Sample rate in Hz
   */
  constructor(numBins, smoothingMs = 200, hopSize = 1024, sampleRate = 48000) {
    this.numBins = numBins;
    // Per-bin smoothed noise magnitude estimate
    this.noiseEst = new Float32Array(numBins);
    // Rolling minimum window: 5 sub-windows (Martin 2001 §3.2)
    this._windowCount = 5;
    this._subWinLen = Math.max(
      1,
      Math.round((smoothingMs / 1000) * (sampleRate / hopSize) / this._windowCount)
    );
    this._minStore = Array.from({ length: this._windowCount }, () => new Float32Array(numBins).fill(Infinity));
    this._tmpMin = new Float32Array(numBins).fill(Infinity);
    this._subFrameIdx = 0;
    this._subWinIdx = 0;
    // Smoothing coefficient (IIR one-pole)
    const smoothFrames = Math.max(1, Math.round((smoothingMs / 1000) * (sampleRate / hopSize)));
    this.alpha = Math.exp(-1 / smoothFrames);
    this._initialized = false;
  }

  /**
   * Update the noise floor estimate with a new magnitude frame.
   * Only call this during VAD-inactive (silence) frames.
   * @param {Float32Array} mag - Magnitude spectrum for the current frame
   */
  update(mag) {
    if (!this._initialized) {
      this.noiseEst.set(mag);
      for (const w of this._minStore) w.set(mag);
      this._tmpMin.set(mag);
      this._initialized = true;
      return;
    }

    for (let k = 0; k < this.numBins; k++) {
      // Smooth current magnitude into running estimate
      this.noiseEst[k] = this.alpha * this.noiseEst[k] + (1 - this.alpha) * mag[k];
      // Update rolling minimum
      if (this.noiseEst[k] < this._tmpMin[k]) this._tmpMin[k] = this.noiseEst[k];
    }

    this._subFrameIdx++;
    if (this._subFrameIdx >= this._subWinLen) {
      // Rotate sub-windows
      this._minStore[this._subWinIdx].set(this._tmpMin);
      this._subWinIdx = (this._subWinIdx + 1) % this._windowCount;
      // Reset tmp min for next sub-window
      this._tmpMin.fill(Infinity);
      for (let k = 0; k < this.numBins; k++) {
        this._tmpMin[k] = this.noiseEst[k];
      }
      this._subFrameIdx = 0;
    }
  }

  /**
   * Return the current per-bin minimum noise floor estimate.
   * @param {Float32Array} [out] - Optional pre-allocated output buffer (length >= numBins).
   *   Pass a reusable buffer to avoid per-call allocation in hot loops.
   * @returns {Float32Array}
   */
  getFloor(out = null) {
    const floor = out || new Float32Array(this.numBins);
    floor.fill(Infinity);
    for (const w of this._minStore) {
      for (let k = 0; k < this.numBins; k++) {
        if (w[k] < floor[k]) floor[k] = w[k];
      }
    }
    // Clamp Infinity (uninitialized) to 0
    for (let k = 0; k < this.numBins; k++) {
      if (!isFinite(floor[k])) floor[k] = 0;
    }
    return floor;
  }

  /** Reset all state (e.g. between files) */
  reset() {
    this.noiseEst.fill(0);
    for (const w of this._minStore) w.fill(Infinity);
    this._tmpMin.fill(Infinity);
    this._subFrameIdx = 0;
    this._subWinIdx = 0;
    this._initialized = false;
  }
}

// Wiener suppression gain in [beta, 1]. Pure attenuation — never amplifies.
// Frequency-dependent boosting belongs in a separate post-stage (see voice mask),
// not baked into the Wiener gain, where >1 multipliers re-introduce noise and clip.
function wienerFilter(noiseMag, signalMag, params = {}) {
  const alphaRaw = Number.isFinite(params.noiseOverSubtract) ? params.noiseOverSubtract : 1.5; // moderate over-subtraction — balances audible NR vs. hollow voice
  const betaRaw = Number.isFinite(params.spectralFloor) ? params.spectralFloor : 0.008;        // -42 dB floor — suppresses residual noise without musical artifacts
  const alpha = Math.max(1e-6, alphaRaw);
  const beta = Math.min(1.0, Math.max(0.0, betaRaw));

  const noisePow = noiseMag * noiseMag;
  const sigPow = signalMag * signalMag;
  const snr = sigPow / (alpha * noisePow + 1e-10);

  // Wiener-style suppression curve, single-power (not squared). Squaring produced
  // double the attenuation in dB and created spectral holes / chirping artifacts.
  const gain = snr / (snr + 1.0);
  return Math.max(beta, Math.min(1.0, gain));
}

// Voice frequency mask — gentle bandpass weighting.
// Brick-wall cuts (0.0 sub-bass, 0.05 high-band) made output sound like a
// telephone line. Use a smooth weighting that preserves naturalness while
// favouring the 200 Hz–5 kHz speech intelligibility range.
function getVoiceMaskGain(binIndex, sampleRate, fftSize) {
  const freq = binIndex * sampleRate / fftSize;

  if (freq < 40)   return 0.30;        // very low: rumble — attenuate, don't kill
  if (freq < 80)   return 0.60;        // bass / male fundamentals
  if (freq < 200)  return 0.90;        // voice fundamentals: keep nearly full
  if (freq <= 4000) return 1.0;        // CORE VOICE BAND
  if (freq <= 6000) return 0.88;       // sibilants / presence
  if (freq <= 8000) return 0.55;       // upper presence — was 0.75, let HF noise through
  if (freq <= 10000) return 0.28;      // air band — cut whistle / musical-noise ring
  return 0.12;                         // ultra-high: strong attenuate (anti-whistle)
}

/**
 * Pure DSP math library. No Web Audio API dependency.
 * - Forward/inverse STFT with Hann windowing
 * - Biquad filter implementation (Direct Form II)
 * - Cascaded notch chains, parametric EQ
 * - Spectral noise subtraction (Wiener-MMSE)
 * - Adaptive Wiener filter (per-bin, Martin 2001 minimum statistics)
 * - 32 ERB band spectral gate
 * - Temporal smoothing, harmonic enhancement v2 (SBR + formant + breathiness)
 * - Dereverberation, de-essing, de-clicking
 * - LUFS measurement, true-peak limiting, dither
 * - Lightweight spectral noise classifier
 */
/**
 * One macrotask checkpoint for the async STFT fallback yield. On a page,
 * MessageChannel is not clamped in hidden tabs the way setTimeout(0) is
 * (~1 s), so a backgrounded fallback keeps running. Elsewhere (workers, Node)
 * a plain timer is used: a live port would keep Node's event loop alive.
 */
function macrotaskYield() {
  if (typeof document !== 'undefined' && typeof MessageChannel === 'function') {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
      ch.port2.postMessage(0);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const DSPCore = {

  // ===== CONSTANTS =====
  FRAME_SIZE: 4096,
  HOP_SIZE: 1024,
  SAMPLE_RATE: 48000,

  // Full-spectrum STFT retains mag and phase for every frame. 192 MiB of
  // float32 payload (mag + phase, not JS object headers) is checked before
  // those arrays are allocated. Longer files use processChunked(), which
  // keeps one chunk of spectra plus the PCM overlap-add buffers.
  // Assumption: halfN = fftSize/2+1, 4 bytes × 2 arrays, no extra copies.
  MAX_STFT_SPECTRUM_BYTES: 192 * 1024 * 1024,

  // ===== WINDOWING =====

  // Cache for hannWindow — keyed by N so identical sizes are only computed once.
  _hannCache: new Map(),

  /**
   * Generate PERIODIC Hann window of given length (required for COLA at 75% overlap).
   * Formula must stay bit-identical to src/core/stft-math.js periodicHann (audit F-01).
   * w[i] = 0.5 * (1 - cos(2π i / N))  — never use (N-1) denominator.
   */
  hannWindow(N) {
    if (this._hannCache.has(N)) return this._hannCache.get(N);
    const w = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      w[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / N));
    }
    this._hannCache.set(N, w);
    return w;
  },

  /**
   * Reflect pad used by synthesis. Matches src/core/stft-math.js
   * paddedFrameCount: extend by fftSize−hopSize on both sides so every sample
   * sits under a full set of windows. hop >= fftSize is analysis-only
   * (the static spectrogram asks for one non-overlapping window) and stays
   * on the historic whole-window count.
   */
  _edgePad(fftSize, hopSize) {
    return (Number.isInteger(hopSize) && hopSize >= 1 && hopSize < fftSize)
      ? (fftSize - hopSize)
      : 0;
  },

  _analysisFrames(length, fftSize, hopSize, padOverride) {
    const naturalPad = length > 0 ? this._edgePad(fftSize, hopSize) : 0;
    // Explicit 0 keeps historic whole-window framing. Untagged synthesis
    // must not invent the edge pad; callers that want it pass pad metadata.
    const pad = padOverride === 0 ? 0 : naturalPad;
    if (pad > 0) {
      return { frameCount: Math.floor((length - 1 + pad) / hopSize) + 1, pad };
    }
    const frameCount = length >= fftSize
      ? Math.floor((length - fftSize) / hopSize) + 1
      : 0;
    return { frameCount, pad: 0 };
  },

  /** Odd reflection about the nearest edge sample. Same formula as paddedSample. */
  _reflectSample(data, idx) {
    const len = data.length;
    if (idx >= 0 && idx < len) return data[idx];
    if (len <= 1) return len ? data[0] : 0;
    const period = 2 * (len - 1);
    let m = idx % period;
    if (m < 0) m += period;
    const mirrored = data[m < len ? m : period - m];
    return 2 * data[idx < 0 ? 0 : len - 1] - mirrored;
  },

  _fillWindowed(data, offset, fftSize, window, real) {
    const len = data.length;
    if (offset >= 0 && offset + fftSize <= len) {
      for (let i = 0; i < fftSize; i++) real[i] = data[offset + i] * window[i];
      return;
    }
    for (let i = 0; i < fftSize; i++) {
      const idx = offset + i;
      const s = (idx >= 0 && idx < len) ? data[idx] : this._reflectSample(data, idx);
      real[i] = s * window[i];
    }
  },

  _tagFrames(mag, inputLength, pad) {
    mag.inputLength = inputLength;
    mag.pad = pad;
  },

  _resolveOutputLength(mag, frameCount, fftSize, hopSize, outputLength) {
    if (outputLength > 0) return outputLength;
    if (mag && Number.isFinite(mag.inputLength) && mag.inputLength >= 0 && Number.isFinite(mag.pad)) {
      return mag.inputLength;
    }
    if (frameCount <= 0) return 0;
    return (frameCount - 1) * hopSize + fftSize;
  },

  _untaggedPadWarned: false,

  _resolvePadOverride(opts) {
    if (!opts || typeof opts !== 'object') return undefined;
    if (opts.pad === 0 || opts.padded === false) return 0;
    return undefined;
  },

  _synthesisPad(mag, fftSize, hopSize) {
    if (mag && Number.isFinite(mag.pad)) return mag.pad;
    // Untagged frames do not silently assume edge-padded geometry.
    if (!this._untaggedPadWarned) {
      this._untaggedPadWarned = true;
      if (typeof console !== 'undefined' && typeof console.warn === 'function') {
        console.warn('[DSPCore] inverse STFT: magnitude frames have no pad metadata; using pad=0. Tag frames via forwardSTFT or set mag.pad explicitly.');
      }
    }
    void fftSize;
    void hopSize;
    return 0;
  },

  _olaAdd(output, windowSum, real, window, windowSq, offset) {
    const len = output.length;
    const n0 = offset < 0 ? -offset : 0;
    const n1 = Math.min(window.length, len - offset);
    for (let i = n0; i < n1; i++) {
      output[offset + i] += real[i] * window[i];
      windowSum[offset + i] += windowSq[i];
    }
  },

  /**
   * Overlap-add normalisation.
   * output[i] = accumulated[i] / windowSum[i] when the sample is covered.
   * A half-peak floor is not applied — it attenuates real low-amplitude and
   * edge samples. Uncovered samples (window sum <= 1e-12) are set to 0.
   */
  _normalizeOla(output, windowSum) {
    const len = output.length;
    for (let i = 0; i < len; i++) {
      const w = windowSum[i];
      if (w > 1e-12) output[i] /= w;
      else output[i] = 0;
    }
  },

  spectrumPayloadBytes(frameCount, fftSize) {
    const frames = Math.max(0, frameCount | 0);
    const halfN = (fftSize >> 1) + 1;
    return frames * halfN * 8;
  },

  _assertSpectrumBudget(frameCount, fftSize, hopSize) {
    const bytes = this.spectrumPayloadBytes(frameCount, fftSize);
    if (bytes <= this.MAX_STFT_SPECTRUM_BYTES) return;
    const halfN = (fftSize >> 1) + 1;
    const bytesPerFrame = halfN * 8;
    const maxFrames = Math.floor(this.MAX_STFT_SPECTRUM_BYTES / Math.max(1, bytesPerFrame));
    const maxSamples = maxFrames > 0 ? Math.max(0, (maxFrames - 1) * hopSize + fftSize) : 0;
    throw new RangeError(
      `STFT would allocate ${bytes} bytes of spectra (limit ${this.MAX_STFT_SPECTRUM_BYTES} bytes, ` +
      `about ${maxSamples} samples at fft=${fftSize} hop=${hopSize}). ` +
      'Shorten the recording or use DSPCore.processChunked(), which keeps a bounded frame chunk.'
    );
  },

  // ===== STFT / iSTFT =====

  /**
   * Forward STFT: time-domain → magnitude + phase arrays
   * Single entry point for all spectral operations.
   * @param {Float32Array} data - input audio
   * @param {number} fftSize - FFT frame size (default 4096)
   * @param {number} hopSize - hop between frames (default 1024)
   * @returns {{ mag: Float32Array[], phase: Float32Array[], frameCount: number }}
   */
  forwardSTFT(data, fftSize = 4096, hopSize = 1024, opts) {
    if (!Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) {
      throw new RangeError(`forwardSTFT: fftSize must be a power of two >= 2 (got ${fftSize})`);
    }
    const window = this.hannWindow(fftSize);
    const halfN = fftSize / 2 + 1;
    // Edge-covering frames: start fftSize−hop before sample 0 and run past the
    // end (odd reflection), so the inverse overlap-add covers every sample.
    // opts.pad === 0 or opts.padded === false selects whole-window framing.
    // Clips with hop >= fftSize keep the historic whole-window count.
    const { frameCount, pad } = this._analysisFrames(data.length, fftSize, hopSize, this._resolvePadOverride(opts));
    this._assertSpectrumBudget(frameCount, fftSize, hopSize);
    const mag = [];
    const phase = [];

    // Reuse buffers across frames to reduce GC pressure.
    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);

    for (let f = 0; f < frameCount; f++) {
      const offset = f * hopSize - pad;
      imag.fill(0);
      this._fillWindowed(data, offset, fftSize, window, real);

      // SINGLE-PASS STFT BOUNDARY
      // Forward transform entry: all spectral stages operate in-place after this call.
      this._fft(real, imag, false);

      // Extract magnitude and phase for positive frequencies
      const m = new Float32Array(halfN);
      const p = new Float32Array(halfN);
      for (let k = 0; k < halfN; k++) {
        m[k] = Math.sqrt(real[k] * real[k] + imag[k] * imag[k]);
        p[k] = Math.atan2(imag[k], real[k]);
      }
      mag.push(m);
      phase.push(p);
    }

    this._tagFrames(mag, data.length, pad);
    return { mag, phase, frameCount, inputLength: data.length, pad };
  },

  /**
   * Async STFT — same single-pass math as forwardSTFT, but yields to the UI
   * every `yieldEvery` frames so long files do not freeze the browser tab.
   * @param {Float32Array} data
   * @param {number} [fftSize]
   * @param {number} [hopSize]
   * @param {{ yieldEvery?: number, onProgress?: (frac: number) => void, shouldAbort?: () => boolean }} [opts]
   * @returns {Promise<{ mag: Float32Array[], phase: Float32Array[], frameCount: number }>}
   */
  async forwardSTFTAsync(data, fftSize = 4096, hopSize = 1024, opts = {}) {
    if (!Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) {
      throw new RangeError(`forwardSTFTAsync: fftSize must be a power of two >= 2 (got ${fftSize})`);
    }
    const yieldEvery = Math.max(8, opts.yieldEvery || 48);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const shouldAbort = typeof opts.shouldAbort === 'function' ? opts.shouldAbort : null;
    const window = this.hannWindow(fftSize);
    const halfN = fftSize / 2 + 1;
    const { frameCount, pad } = this._analysisFrames(data.length, fftSize, hopSize, this._resolvePadOverride(opts));
    this._assertSpectrumBudget(frameCount, fftSize, hopSize);
    const mag = new Array(frameCount);
    const phase = new Array(frameCount);
    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);

    // opts.maybeYield (ui-yield createYieldBudget) yields only when its time
    // budget has elapsed; without it, fall back to a plain macrotask every
    // yieldEvery frames. Never await rAF here: it is 0 Hz in a hidden tab, so
    // the fallback stalled whenever the user switched away.
    const maybeYield = typeof opts.maybeYield === 'function' ? opts.maybeYield : null;
    const yieldUI = macrotaskYield;

    for (let f = 0; f < frameCount; f++) {
      if (shouldAbort && shouldAbort()) {
        const partialMag = mag.slice(0, f);
        const partialPhase = phase.slice(0, f);
        this._tagFrames(partialMag, data.length, pad);
        return { mag: partialMag, phase: partialPhase, frameCount: f, inputLength: data.length, pad };
      }
      const offset = f * hopSize - pad;
      imag.fill(0);
      this._fillWindowed(data, offset, fftSize, window, real);
      this._fft(real, imag, false);
      const m = new Float32Array(halfN);
      const p = new Float32Array(halfN);
      for (let k = 0; k < halfN; k++) {
        m[k] = Math.sqrt(real[k] * real[k] + imag[k] * imag[k]);
        p[k] = Math.atan2(imag[k], real[k]);
      }
      mag[f] = m;
      phase[f] = p;
      if (maybeYield) {
        if ((f & 7) === 7) {
          if (onProgress) onProgress(f / frameCount);
          await maybeYield();
        }
      } else if (f > 0 && (f % yieldEvery) === 0) {
        if (onProgress) onProgress(f / frameCount);
        await yieldUI();
      }
    }
    if (onProgress) onProgress(1);
    this._tagFrames(mag, data.length, pad);
    return { mag, phase, frameCount, inputLength: data.length, pad };
  },

  /**
   * Async inverse STFT with periodic UI yields (same OLA math as inverseSTFT).
   */
  async inverseSTFTAsync(mag, phase, fftSize = 4096, hopSize = 1024, outputLength = 0, opts = {}) {
    if (!Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) {
      throw new RangeError(`inverseSTFTAsync: fftSize must be a power of two >= 2 (got ${fftSize})`);
    }
    const yieldEvery = Math.max(8, opts.yieldEvery || 48);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const window = this.hannWindow(fftSize);
    const windowSq = this._hannSqCache(fftSize, window);
    const frameCount = mag.length;
    const halfN = fftSize / 2 + 1;
    const len = this._resolveOutputLength(mag, frameCount, fftSize, hopSize, outputLength);
    const pad = this._synthesisPad(mag, fftSize, hopSize);
    const output = new Float32Array(len);
    const windowSum = new Float32Array(len);
    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);

    // opts.maybeYield (ui-yield createYieldBudget) yields only when its time
    // budget has elapsed; without it, fall back to a plain macrotask every
    // yieldEvery frames. Never await rAF here: it is 0 Hz in a hidden tab, so
    // the fallback stalled whenever the user switched away.
    const maybeYield = typeof opts.maybeYield === 'function' ? opts.maybeYield : null;
    const yieldUI = macrotaskYield;

    for (let f = 0; f < frameCount; f++) {
      const offset = f * hopSize - pad;
      const magF = mag[f];
      const phaseF = phase[f];
      for (let k = 0; k < halfN; k++) {
        const rawM = magF[k];
        const m = (rawM >= 0 && rawM < Infinity) ? rawM : 0;
        const ph = phaseF[k];
        real[k] = m * Math.cos(ph);
        imag[k] = m * Math.sin(ph);
      }
      for (let k = halfN; k < fftSize; k++) {
        real[k] = real[fftSize - k];
        imag[k] = -imag[fftSize - k];
      }
      this._fft(real, imag, true);
      this._olaAdd(output, windowSum, real, window, windowSq, offset);
      if (maybeYield) {
        if ((f & 7) === 7) {
          if (onProgress) onProgress(f / frameCount);
          await maybeYield();
        }
      } else if (f > 0 && (f % yieldEvery) === 0) {
        if (onProgress) onProgress(f / frameCount);
        await yieldUI();
      }
    }
    this._normalizeOla(output, windowSum);
    if (onProgress) onProgress(1);
    return output;
  },

  /**
   * Inverse STFT: magnitude + phase → time-domain
   * Single exit point after all spectral operations.
   */
  inverseSTFT(mag, phase, fftSize = 4096, hopSize = 1024, outputLength = 0) {
    if (!Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) {
      throw new RangeError(`inverseSTFT: fftSize must be a power of two >= 2 (got ${fftSize})`);
    }
    const window = this.hannWindow(fftSize);
    const windowSq = this._hannSqCache(fftSize, window);
    const frameCount = mag.length;
    const halfN = fftSize / 2 + 1;
    const len = this._resolveOutputLength(mag, frameCount, fftSize, hopSize, outputLength);
    const pad = this._synthesisPad(mag, fftSize, hopSize);
    const output = new Float32Array(len);
    const windowSum = new Float32Array(len);

    // Reuse buffers across frames to avoid per-frame Float32Array allocation.
    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);

    for (let f = 0; f < frameCount; f++) {
      const offset = f * hopSize - pad;
      const magF = mag[f];
      const phaseF = phase[f];

      // Reconstruct complex spectrum (clear only used region)
      for (let k = 0; k < halfN; k++) {
        // Guard NaN/Inf/negative magnitudes — any corrupt bin becomes silence for that bin
        const rawM = magF[k];
        const m = (rawM >= 0 && rawM < Infinity) ? rawM : 0;
        const ph = phaseF[k];
        real[k] = m * Math.cos(ph);
        imag[k] = m * Math.sin(ph);
      }
      // Mirror for negative frequencies
      for (let k = halfN; k < fftSize; k++) {
        real[k] = real[fftSize - k];
        imag[k] = -imag[fftSize - k];
      }

      // SINGLE-PASS STFT BOUNDARY
      // Inverse transform exit: overlap-add reconstruction begins immediately after this call.
      this._fft(real, imag, true);

      // Overlap-add with synthesis window. Frames begin pad samples before
      // index 0; only the original [0, len) region is accumulated.
      this._olaAdd(output, windowSum, real, window, windowSq, offset);
    }

    // Padded framing already gives every sample its steady-state window² sum.
    // Dividing by that sum (not by max(sum, 0.5·peak)) keeps the file edges.
    this._normalizeOla(output, windowSum);

    return output;
  },

  /**
   * Bounded-frame STFT → optional in-place spectral edit → iSTFT.
   * The PCM overlap-add accumulators cover the whole file (required for a
   * deterministic result). Spectra are allocated for at most `chunkFrames`
   * frames and discarded after each chunk, including a short final chunk.
   * With no onChunk (or a frame-local edit), the result matches full
   * forwardSTFT + inverseSTFT for every chunk size.
   *
   * @param {Float32Array} data
   * @param {number} [fftSize]
   * @param {number} [hopSize]
   * @param {{ chunkFrames?: number, pad?: number, padded?: boolean, onChunk?: Function }} [opts]
   * @returns {Float32Array}
   */
  processChunked(data, fftSize = 4096, hopSize = 1024, opts = {}) {
    if (!Number.isInteger(fftSize) || fftSize < 2 || (fftSize & (fftSize - 1)) !== 0) {
      throw new RangeError(`processChunked: fftSize must be a power of two >= 2 (got ${fftSize})`);
    }
    const chunkFrames = Math.max(1, (opts.chunkFrames | 0) || 64);
    const { frameCount, pad } = this._analysisFrames(
      data.length, fftSize, hopSize, this._resolvePadOverride(opts)
    );
    const halfN = fftSize / 2 + 1;
    const len = data.length;
    const output = new Float32Array(len);
    const windowSum = new Float32Array(len);
    const window = this.hannWindow(fftSize);
    const windowSq = this._hannSqCache(fftSize, window);
    const onChunk = typeof opts.onChunk === 'function' ? opts.onChunk : null;
    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);

    for (let f0 = 0; f0 < frameCount; f0 += chunkFrames) {
      const n = Math.min(chunkFrames, frameCount - f0);
      const mag = new Array(n);
      const phase = new Array(n);
      for (let j = 0; j < n; j++) {
        const offset = (f0 + j) * hopSize - pad;
        imag.fill(0);
        this._fillWindowed(data, offset, fftSize, window, real);
        this._fft(real, imag, false);
        const m = new Float32Array(halfN);
        const p = new Float32Array(halfN);
        for (let k = 0; k < halfN; k++) {
          m[k] = Math.sqrt(real[k] * real[k] + imag[k] * imag[k]);
          p[k] = Math.atan2(imag[k], real[k]);
        }
        mag[j] = m;
        phase[j] = p;
      }
      this._tagFrames(mag, data.length, pad);
      mag.frameOffset = f0;
      if (onChunk) onChunk(mag, phase, { frameOffset: f0, frameCount, pad, fftSize, hopSize });

      for (let j = 0; j < n; j++) {
        const offset = (f0 + j) * hopSize - pad;
        const magF = mag[j];
        const phaseF = phase[j];
        for (let k = 0; k < halfN; k++) {
          const rawM = magF[k];
          const m = (rawM >= 0 && rawM < Infinity) ? rawM : 0;
          const ph = phaseF[k];
          real[k] = m * Math.cos(ph);
          imag[k] = m * Math.sin(ph);
        }
        for (let k = halfN; k < fftSize; k++) {
          real[k] = real[fftSize - k];
          imag[k] = -imag[fftSize - k];
        }
        this._fft(real, imag, true);
        this._olaAdd(output, windowSum, real, window, windowSq, offset);
      }
    }

    this._normalizeOla(output, windowSum);
    return output;
  },

  // Cache for window² arrays (used by iSTFT overlap-add normalisation).
  _hannSqCacheMap: new Map(),
  _hannSqCache(N, window) {
    let sq = this._hannSqCacheMap.get(N);
    if (sq) return sq;
    sq = new Float32Array(N);
    for (let i = 0; i < N; i++) sq[i] = window[i] * window[i];
    this._hannSqCacheMap.set(N, sq);
    return sq;
  },

  // Twiddle-factor cache keyed by signed size: +N for forward, -N for inverse.
  // Each entry stores precomputed cos/sin for the full half-table (N/2 bins),
  // allowing smaller butterfly stages to index via stride without recomputing trig.
  _twiddleCache: new Map(),

  _getTwiddles(N, inverse) {
    const key = inverse ? -N : N;
    let t = this._twiddleCache.get(key);
    if (t) return t;
    const half = N >> 1;
    const cosT = new Float32Array(half);
    const sinT = new Float32Array(half);
    const dir = inverse ? 1 : -1;
    const k0 = dir * 2 * Math.PI / N;
    for (let k = 0; k < half; k++) {
      const a = k0 * k;
      cosT[k] = Math.cos(a);
      sinT[k] = Math.sin(a);
    }
    t = { cosT, sinT };
    this._twiddleCache.set(key, t);
    return t;
  },

  /** Cooley-Tukey radix-2 FFT (in-place, cached twiddle tables) */
  _fft(real, imag, inverse) {
    const N = real.length;
    // Bit-reversal permutation (temp-swap avoids array-destructure allocation)
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        const tr = real[i]; real[i] = real[j]; real[j] = tr;
        const ti = imag[i]; imag[i] = imag[j]; imag[j] = ti;
      }
    }

    const { cosT, sinT } = this._getTwiddles(N, inverse);

    // Butterfly stages — table lookup replaces per-inner-iter rotation accumulator
    for (let len = 2; len <= N; len <<= 1) {
      const halfLen = len >> 1;
      const stride = N / len;
      for (let i = 0; i < N; i += len) {
        for (let j = 0; j < halfLen; j++) {
          const ti = j * stride;
          const wR = cosT[ti];
          const wI = sinT[ti];
          const ar = real[i + j + halfLen];
          const ai = imag[i + j + halfLen];
          const tR = wR * ar - wI * ai;
          const tI = wR * ai + wI * ar;
          real[i + j + halfLen] = real[i + j] - tR;
          imag[i + j + halfLen] = imag[i + j] - tI;
          real[i + j] += tR;
          imag[i + j] += tI;
        }
      }
    }

    if (inverse) {
      const inv = 1 / N;
      for (let i = 0; i < N; i++) { real[i] *= inv; imag[i] *= inv; }
    }
  },

  // ===== BIQUAD FILTERS =====

  /** Create biquad filter coefficients */
  biquadCoeffs(type, freq, Q, gain, sr) {
    const w0 = 2 * Math.PI * freq / sr;
    const alpha = Math.sin(w0) / (2 * Q);
    const A = Math.pow(10, gain / 40);
    let b0, b1, b2, a0, a1, a2;

    switch (type) {
      case 'highpass':
        b0 = (1 + Math.cos(w0)) / 2;
        b1 = -(1 + Math.cos(w0));
        b2 = b0;
        a0 = 1 + alpha;
        a1 = -2 * Math.cos(w0);
        a2 = 1 - alpha;
        break;

      case 'lowpass':
        b0 = (1 - Math.cos(w0)) / 2;
        b1 = 1 - Math.cos(w0);
        b2 = b0;
        a0 = 1 + alpha;
        a1 = -2 * Math.cos(w0);
        a2 = 1 - alpha;
        break;

      case 'notch':
        b0 = 1;
        b1 = -2 * Math.cos(w0);
        b2 = 1;
        a0 = 1 + alpha;
        a1 = -2 * Math.cos(w0);
        a2 = 1 - alpha;
        break;

      case 'peaking':
        b0 = 1 + alpha * A;
        b1 = -2 * Math.cos(w0);
        b2 = 1 - alpha * A;
        a0 = 1 + alpha / A;
        a1 = -2 * Math.cos(w0);
        a2 = 1 - alpha / A;
        break;

      case 'highshelf':
        b0 = A * ((A + 1) + (A - 1) * Math.cos(w0) + 2 * Math.sqrt(A) * alpha);
        b1 = -2 * A * ((A - 1) + (A + 1) * Math.cos(w0));
        b2 = A * ((A + 1) + (A - 1) * Math.cos(w0) - 2 * Math.sqrt(A) * alpha);
        a0 = (A + 1) - (A - 1) * Math.cos(w0) + 2 * Math.sqrt(A) * alpha;
        a1 = 2 * ((A - 1) - (A + 1) * Math.cos(w0));
        a2 = (A + 1) - (A - 1) * Math.cos(w0) - 2 * Math.sqrt(A) * alpha;
        break;

      default: // lowshelf
        b0 = A * ((A + 1) - (A - 1) * Math.cos(w0) + 2 * Math.sqrt(A) * alpha);
        b1 = 2 * A * ((A - 1) - (A + 1) * Math.cos(w0));
        b2 = A * ((A + 1) - (A - 1) * Math.cos(w0) - 2 * Math.sqrt(A) * alpha);
        a0 = (A + 1) + (A - 1) * Math.cos(w0) + 2 * Math.sqrt(A) * alpha;
        a1 = -2 * ((A - 1) + (A + 1) * Math.cos(w0));
        a2 = (A + 1) + (A - 1) * Math.cos(w0) - 2 * Math.sqrt(A) * alpha;
    }

    return { b0: b0/a0, b1: b1/a0, b2: b2/a0, a1: a1/a0, a2: a2/a0 };
  },

  /** Apply biquad filter (Direct Form II Transposed) in-place */
  biquadProcess(data, coeffs) {
    const { b0, b1, b2, a1, a2 } = coeffs;
    let z1 = 0, z2 = 0;
    for (let i = 0; i < data.length; i++) {
      const x = data[i];
      const y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      data[i] = y;
    }
    return data;
  },

  // ===== PASS 1: INPUT CONDITIONING =====

  /** S03: Remove DC offset with 2nd-order Butterworth HPF at 5Hz */
  removeDCOffset(data, sr) {
    const coeffs = this.biquadCoeffs('highpass', 5, 0.707, 0, sr);
    return this.biquadProcess(data, coeffs);
  },

  /** S04: Peak normalization to target dBFS */
  peakNormalize(data, targetDb) {
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const a = Math.abs(data[i]);
      if (a > peak) peak = a;
    }
    if (peak < 1e-10) return data;
    const targetLin = Math.pow(10, targetDb / 20);
    const gain = targetLin / peak;
    for (let i = 0; i < data.length; i++) data[i] *= gain;
    return data;
  },

  /**
   * Fallback-path input conditioning for one channel, in the shipped order:
   * DC removal → click repair → gate → de-ess → ~8 ms process-boundary fades.
   * One implementation for both callers: dsp-worker.js runs it off the main
   * thread, app.js runs it in place only when that worker is unavailable.
   * @param {Float32Array} data mutated in place where the stage allows
   * @param {object} p effective Engineer params
   * @param {number} sr
   * @returns {Float32Array}
   */
  conditionFallbackChannel(data, p, sr) {
    this.removeDCOffset(data, sr);
    this.removeClicks(data, p.clickSensitivity ?? 3);
    const gateThresh = p.gateThresh ?? -42;
    if (gateThresh > -80) {
      data = this.noiseGate(data, {
        threshold: gateThresh,
        range: p.gateRange ?? -60,
        attack: p.gateAttack ?? 5,
        release: p.gateRelease ?? 200,
        hold: p.gateHold ?? 50,
        lookahead: p.gateLookahead ?? 5,
      }, sr);
    }
    if ((p.deEssAmt ?? 0) > 0) this.deEss(data, p.deEssFreq ?? 6500, p.deEssAmt ?? 0, sr);
    const fadeN = Math.min(Math.floor(data.length / 4), Math.round(0.008 * sr));
    for (let i = 0; i < fadeN; i++) {
      const g = i / Math.max(1, fadeN);
      data[i] *= g;
      data[data.length - 1 - i] *= g;
    }
    return data;
  },

  /**
   * Fallback-path filters + EQ + dynamics for one channel (S22–S25): HP/LP,
   * 10-band peaking EQ, compressor or makeup gain, true-peak limiter.
   * Shared by app.js (in place) and dsp-worker.js ('eqDynamics').
   */
  eqDynamicsChannel(data, p, sr) {
    const DSP = this;

    // S22 high-pass / low-pass.
    const hpFreq = p.hpFreq ?? 20;
    if (hpFreq > 20) DSP.biquadProcess(data, DSP.biquadCoeffs('highpass', hpFreq, p.hpQ ?? 0.7, 0, sr));
    const lpFreq = p.lpFreq ?? 20000;
    if (lpFreq < 20000) DSP.biquadProcess(data, DSP.biquadCoeffs('lowpass', lpFreq, p.lpQ ?? 0.7, 0, sr));

    // S23 10-band parametric EQ.
    const eqBands = [
      ['eqSub', 40], ['eqBass', 120], ['eqWarmth', 300], ['eqBody', 700], ['eqLowMid', 1500],
      ['eqMid', 3000], ['eqPresence', 5000], ['eqClarity', 8000], ['eqAir', 13000], ['eqBrill', 18000],
    ].map(([id, freq]) => ({ freq, gain: p[id] ?? 0, Q: 1.0, type: 'peaking' }))
      .filter((b) => b.freq < sr / 2);
    DSP.parametricEQ(data, eqBands, sr);

    // S24 compressor (+ makeup gain).
    if ((p.compRatio ?? 1) > 1.01) {
      DSP.compress(data, {
        threshold: p.compThresh ?? -24,
        ratio: p.compRatio ?? 4,
        attack: p.compAttack ?? 10,
        release: p.compRelease ?? 150,
        knee: Math.max(0.5, p.compKnee ?? 6),
        makeup: p.compMakeup ?? 0,
      }, sr);
    } else if ((p.compMakeup ?? 0) > 0) {
      const g = Math.pow(10, (p.compMakeup ?? 0) / 20);
      for (let i = 0; i < data.length; i++) data[i] *= g;
    }

    // S25 limiter.
    DSP.truePeakLimit(data, p.limThresh ?? -1);
    return data;
  },

  // ===== PASS 2: TIME-DOMAIN CLEANUP =====

  /** S05: Noise gate with attack/release/hold/lookahead */
  noiseGate(data, params, sr) {
    const { threshold, range, attack, release, hold, lookahead } = params;
    const threshLin = Math.pow(10, threshold / 20);
    const rangeLin = Math.pow(10, range / 20);
    const attackCoeff = Math.exp(-1 / (attack * 0.001 * sr));
    const releaseCoeff = Math.exp(-1 / (release * 0.001 * sr));
    const holdSamples = Math.floor(hold * 0.001 * sr);
    const lookaheadSamples = Math.floor(lookahead * 0.001 * sr);

    let env = 0;
    let holdCounter = 0;

    // Apply with lookahead via delay
    const out = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) {
      const lookIdx = Math.min(i + lookaheadSamples, data.length - 1);
      const absVal = Math.abs(data[lookIdx]);

      let target;
      if (absVal > threshLin) {
        target = 1;
        holdCounter = holdSamples;
      } else if (holdCounter > 0) {
        target = 1;
        holdCounter--;
      } else {
        target = rangeLin;
      }

      const coeff = (target > env) ? (1 - attackCoeff) : (1 - releaseCoeff);
      env += coeff * (target - env);

      out[i] = data[i] * env;
    }
    return out;
  },

  /** S06: Cascaded notch filters for hum removal */
  cascadedNotch(data, frequencies, Q, sr) {
    for (const freq of frequencies) {
      const coeffs = this.biquadCoeffs('notch', freq, Q, 0, sr);
      this.biquadProcess(data, coeffs);
    }
    return data;
  },

  /**
   * S07: Click/pop removal via robust transient detection + smooth interpolation.
   *
   * Detection uses the median of |x| over a sliding window (robust to being
   * biased by the click itself, unlike the mean). A sample is flagged as a
   * click when its magnitude exceeds a sensitivity-scaled multiple of the
   * median AND exceeds an absolute floor. The floor scales with the signal's
   * global median, so quiet material can still have clicks detected while
   * true silence stays safe from spurious flags. Detection windows overlap
   * by 50 % so clicks straddling a boundary are still caught.
   *
   * Replacement uses 4-point cubic Hermite (Catmull–Rom) interpolation across
   * the nearest unflagged neighbours — this preserves both value and
   * first-derivative continuity across the gap, so the repair itself cannot
   * introduce a click.
   */
  removeClicks(data, sensitivity = 3) {
    const N = data.length;
    if (N < 8) return data;

    const blockSize = 128;
    const hop = blockSize >> 1;
    // Sensitivity 1..10 → K ≈ 15..6 (lower = more aggressive). Default 3 → K≈12.
    const K = Math.max(6, 18 - sensitivity * 2);
    // Cap run length so long speech peaks are never wholesale replaced.
    const MAX_RUN = 48;

    // Content-scaled absolute floor: use a cheap O(N) estimate of the global
    // |x| level (mean of |x|) as a proxy for signal strength, then anchor the
    // floor to that. Hard lower bound keeps true silence from false-flagging.
    let absSum = 0;
    for (let i = 0; i < N; i++) absSum += Math.abs(data[i]);
    const globalLevel = absSum / N;
    const ABS_FLOOR = Math.max(0.005, globalLevel * 0.5);

    // Also flag first-difference spikes (pops that are not peak-loud but jump).
    let dSum = 0;
    for (let i = 1; i < N; i++) dSum += Math.abs(data[i] - data[i - 1]);
    const dMean = dSum / Math.max(1, N - 1);
    const D_THRESH = Math.max(ABS_FLOOR * 2, dMean * (8 - Math.min(4, sensitivity)));

    const flagged = new Uint8Array(N);
    const tmp = new Float32Array(blockSize);
    const sortBuf = new Float32Array(blockSize);

    for (let b = 0; b < N; b += hop) {
      const end = Math.min(N, b + blockSize);
      const len = end - b;
      if (len < 4) break;
      for (let i = 0; i < len; i++) tmp[i] = Math.abs(data[b + i]);
      // Median via a small partial sort (blockSize is tiny). Reuse sortBuf to
      // avoid per-block allocation in the hot loop.
      sortBuf.set(tmp.subarray(0, len));
      const sub = sortBuf.subarray(0, len).sort();
      const median = sub[len >> 1];
      const thresh = Math.max(K * median, ABS_FLOOR);
      for (let i = 0; i < len; i++) {
        if (tmp[i] > thresh) flagged[b + i] = 1;
      }
    }
    for (let i = 1; i < N; i++) {
      if (Math.abs(data[i] - data[i - 1]) > D_THRESH) {
        flagged[i] = 1;
        flagged[i - 1] = 1;
      }
    }

    // Coalesce single-sample gaps so we treat short bursts as one click.
    for (let i = 1; i < N - 1; i++) {
      if (!flagged[i] && flagged[i - 1] && flagged[i + 1]) flagged[i] = 1;
    }

    // Replace flagged runs with Catmull–Rom cubic Hermite interpolation
    // between the nearest unflagged neighbours. Catmull–Rom is C¹-continuous
    // at the endpoints by construction, so no additional crossfade is needed
    // to avoid first-derivative jumps at the repair boundary.
    let i = 0;
    while (i < N) {
      if (!flagged[i]) { i++; continue; }
      let j = i;
      while (j < N && flagged[j] && (j - i) < MAX_RUN) j++;
      // Skip over-long runs (likely real signal, not a click).
      if ((j - i) >= MAX_RUN) {
        while (j < N && flagged[j]) j++;
        i = j;
        continue;
      }
      // Run is [i, j). Find outer support points for Catmull–Rom.
      const p1i = i - 1;                      // last good sample before run
      const p2i = j;                          // first good sample after run
      const p0i = p1i > 0 ? p1i - 1 : p1i;
      const p3i = p2i < N - 1 ? p2i + 1 : p2i;
      const p0 = p1i >= 0 ? data[p0i] : 0;
      const p1 = p1i >= 0 ? data[p1i] : 0;
      const p2 = p2i < N ? data[p2i] : 0;
      const p3 = p2i < N ? data[p3i] : 0;
      const span = Math.max(1, j - i + 1);
      for (let k = i; k < j; k++) {
        const t = (k - p1i) / span;          // 0..1 across the gap
        // Catmull–Rom basis (tension = 0.5)
        const t2 = t * t, t3 = t2 * t;
        const interp =
          0.5 * ((2 * p1) +
                 (-p0 + p2) * t +
                 (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
                 (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
        data[k] = Number.isFinite(interp) ? interp : 0;
      }
      i = j;
    }
    return data;
  },

  /**
   * S08: De-essing with dynamic compression on the sibilance band.
   *
   * The gain reduction is computed from a band-isolated sidechain, then passed
   * through a one-pole IIR envelope follower before being applied to the
   * signal. Unsmoothed sample-accurate gain steps (the previous behaviour)
   * produce a tick on every sibilant transient at typical sample rates; a
   * short attack / longer release envelope keeps the reduction audibly
   * transparent.
   */
  deEss(data, centerFreq, amount, sr) {
    if (amount <= 0) return data;
    // Band-isolate sibilance, compress, subtract excess
    const bpCoeffs = this.biquadCoeffs('peaking', centerFreq, 2, 12, sr);
    const sibilance = new Float32Array(data);
    this.biquadProcess(sibilance, bpCoeffs);

    const threshold = 0.1;
    const ratio = 1 + amount / 25; // 1:1 to 5:1
    const wet = amount / 100;
    const dry = 1 - wet;

    // 1-pole coefficients: ~1 ms attack, ~30 ms release.
    const aAtk = Math.exp(-1 / Math.max(1, sr * 0.001));
    const aRel = Math.exp(-1 / Math.max(1, sr * 0.030));
    let gainEnv = 1;

    for (let i = 0; i < data.length; i++) {
      const sAbs = Math.abs(sibilance[i]);
      let target = 1;
      if (sAbs > threshold) {
        const excess = sAbs - threshold;
        const reduced = threshold + excess / ratio;
        target = sAbs > 0 ? reduced / sAbs : 1;
      }
      // Fast attack when gain is dropping, slower release when recovering.
      const a = target < gainEnv ? aAtk : aRel;
      gainEnv = a * gainEnv + (1 - a) * target;
      data[i] *= dry + wet * gainEnv;
    }
    return data;
  },

  // ===== PASS 5: SPECTRAL OPERATIONS (IN-PLACE) =====

  wienerFilter(noiseMag, signalMag, params = {}) {
    return wienerFilter(noiseMag, signalMag, params);
  },

  getVoiceMaskGain(binIndex, sampleRate, fftSize) {
    return getVoiceMaskGain(binIndex, sampleRate, fftSize);
  },

  /**
   * S15: Wiener-MMSE spectral noise subtraction.
   * High bins use a higher gain floor so over-subtraction cannot leave thin
   * "musical noise" tones / high-pitch rings (classic spectral NR artifact).
   */
  wienerMMSE(mag, noiseProfile, amount, opts = {}) {
    const alpha = Math.min(1, Math.max(0, amount / 100));
    const halfN = mag[0]?.length || 1;
    const baseFloor = 0.02; // was 0.01 — less deep holes
    for (let f = 0; f < mag.length; f++) {
      const frame = mag[f];
      for (let k = 0; k < frame.length; k++) {
        const noise = noiseProfile ? (noiseProfile[k] || 0) : 0;
        const sigPower = frame[k] * frame[k];
        const noisePower = noise * noise * alpha;
        // Raise floor toward Nyquist so residual HF is suppressed gently, not chirped.
        const hf = k / halfN; // 0..1
        const floor = baseFloor + hf * hf * 0.12;
        const gain = Math.max(floor, 1 - noisePower / (sigPower + 1e-10));
        frame[k] *= gain;
      }
    }
    return mag;
  },

  /**
   * Kill thin high-pitch / whistle residuals left after aggressive NR or ML masks.
   * Median-ish peak clamp above `cutHz` + progressive rolloff to Nyquist.
   */
  deWhistle(mag, sampleRate, fftSize, opts = {}) {
    const cutHz = opts.cutHz ?? 7500;
    const rollHz = opts.rollHz ?? 11000;
    if (!mag?.length || !mag[0]) return mag;
    const halfN = mag[0].length;
    const binHz = sampleRate / fftSize;
    const cutBin = Math.max(1, Math.floor(cutHz / binHz));
    const rollBin = Math.min(halfN - 1, Math.floor(rollHz / binHz));
    for (let f = 0; f < mag.length; f++) {
      const frame = mag[f];
      // Local peak clamp: no bin above cut may exceed 1.6× mean of neighbors
      for (let k = cutBin; k < halfN; k++) {
        const k0 = Math.max(cutBin, k - 2);
        const k1 = Math.min(halfN - 1, k + 2);
        let sum = 0;
        let n = 0;
        for (let j = k0; j <= k1; j++) {
          if (j === k) continue;
          sum += frame[j];
          n += 1;
        }
        const neigh = n > 0 ? sum / n : frame[k];
        const cap = neigh * 1.55 + 1e-9;
        if (frame[k] > cap) frame[k] = cap;
        // Progressive HF rolloff
        if (k >= rollBin) {
          const t = (k - rollBin) / Math.max(1, halfN - 1 - rollBin);
          frame[k] *= Math.max(0.08, 1 - t * 0.92);
        } else if (k >= cutBin) {
          const t = (k - cutBin) / Math.max(1, rollBin - cutBin);
          frame[k] *= 1 - t * 0.35;
        }
      }
    }
    return mag;
  },

  /**
   * S15-alt: Per-bin adaptive Wiener filter (upgrade to wienerMMSE).
   * Uses a pre-computed AdaptiveNoiseFloor tracker's minimum-statistics
   * noise estimate and applies a Speech Presence Probability (SPP) weighting
   * to avoid over-suppression during voiced frames.
   *
   * @param {Float32Array[]} mag          - STFT magnitude frames (modified in-place)
   * @param {Float32Array[]} vadConf      - Per-frame VAD confidence [0..1]
   * @param {AdaptiveNoiseFloor} tracker  - Noise floor tracker (updated for silence frames)
   * @param {object} opts
   * @param {number} [opts.overSubtraction=1.2] - Over-subtraction factor α
   * @param {number} [opts.spectralFloor=0.001]  - Minimum gain floor (~-60 dB)
   * @returns {Float32Array[]} mag (in-place)
   */
  applyAdaptiveWiener(mag, vadConf, tracker, { overSubtraction = 1.2, spectralFloor = 0.001 } = {}) {
    const vadLen = vadConf ? vadConf.length : 0;
    // Single reusable buffer for getFloor() — avoids one allocation per frame.
    const floorBuf = new Float32Array(tracker.numBins);
    for (let f = 0; f < mag.length; f++) {
      const conf = vadLen > 0 ? (vadConf[Math.min(f, vadLen - 1)] || 0) : 0;
      const isSilence = conf < 0.3;

      if (isSilence) {
        tracker.update(mag[f]);
      }

      const floor = tracker.getFloor(floorBuf);
      // Speech Presence Probability: higher VAD conf → trust signal more → less suppression
      const spp = Math.min(1, conf);

      for (let k = 0; k < mag[f].length; k++) {
        const noiseMag = floor[k] || 0;
        const sigPow = mag[f][k] * mag[f][k];
        const noisePow = noiseMag * noiseMag * overSubtraction;
        // Wiener gain with SPP blending: SPP=1 → no suppression, SPP=0 → full suppression
        const wienerGain = Math.max(spectralFloor, 1 - noisePow / (sigPow + 1e-10));
        mag[f][k] *= (spp + (1 - spp) * wienerGain);
      }
    }
    return mag;
  },

  /**
   * S16: 32 ERB band spectral gate.
   *
   * Attenuation uses a soft-knee around the floor (smoothstep in log-ratio
   * space) instead of the previous hard `rms < floorLin` step, so band-edge
   * gain transitions are continuous and no longer produce tonal "musical
   * noise" / chirp artifacts. Per-band gains are additionally smoothed across
   * frames with a one-pole IIR whose time constant is fixed at ~60 ms, so
   * behaviour is consistent across sample rates and hop sizes (the raw α is
   * derived from the effective frame rate rather than being hardcoded).
   *
   * @param {number} [hopSize=1024] STFT hop size, used to derive the per-frame
   *   IIR coefficient. Defaults to 1024 (matches the offline pipeline).
   * @param {{ prevGain?: Float32Array }} [state] Optional smoother carried
   *   across chunked calls. Omit it for a one-shot full-buffer gate.
   */
  spectralGate(mag, floorDb, sr, hopSize = 1024, state = null) {
    const numFrames = mag.length;
    if (numFrames === 0) return mag;
    const numBins = mag[0]?.length || 2049;
    const erbBands = this._computeERBBands(32, sr, numBins);
    const floorLin = Math.pow(10, floorDb / 20);

    // Per-band smoothed gain carried across frames (and across chunks when
    // the caller passes the same state object).
    const prevGain = (state && state.prevGain && state.prevGain.length === erbBands.length)
      ? state.prevGain
      : new Float32Array(erbBands.length).fill(1);
    if (state) state.prevGain = prevGain;
    // Translate a 60 ms gain-smoothing time constant into the per-frame IIR
    // memory coefficient: α = exp(-hopSeconds / tau). At sr=48k, hop=1024
    // this is ≈ 0.71, matching the previous hand-tuned value.
    const tauSec = 0.06;
    const framesPerSec = sr / Math.max(1, hopSize);
    const smooth = Math.exp(-1 / (framesPerSec * tauSec));

    for (let f = 0; f < numFrames; f++) {
      for (let bi = 0; bi < erbBands.length; bi++) {
        const band = erbBands[bi];
        // Compute band energy
        let energy = 0;
        for (let k = band.lo; k <= band.hi; k++) {
          energy += mag[f][k] * mag[f][k];
        }
        const rms = Math.sqrt(energy / (band.hi - band.lo + 1));

        // Soft knee: full pass above 2×floor, full attenuation below 0.5×floor.
        // Smoothstep on the log-ratio gives a C1-continuous transition.
        const ratio = rms / (floorLin + 1e-10);
        let rawGain;
        if (ratio >= 2) {
          rawGain = 1;
        } else if (ratio <= 0.5) {
          rawGain = ratio; // deep attenuation, still proportional
        } else {
          // Map ratio in [0.5, 2] to t in [0, 1] via log, then smoothstep.
          const t = (Math.log2(ratio) + 1) * 0.5; // 0..1
          const s = t * t * (3 - 2 * t);          // smoothstep
          // Blend between proportional attenuation and unity
          rawGain = ratio * (1 - s) + 1 * s;
        }

        // Temporal smoothing across frames
        const smoothed = smooth * prevGain[bi] + (1 - smooth) * rawGain;
        prevGain[bi] = smoothed;

        for (let k = band.lo; k <= band.hi; k++) {
          mag[f][k] *= smoothed;
        }
      }
    }
    return mag;
  },

  /**
   * S17: Harmonic enhancement via peak boost — speech band only.
   * Boosting peaks above ~5.5 kHz turns residual hiss into a high-pitch ring.
   */
  harmonicEnhance(mag, phase, amount, opts = {}) {
    if (amount <= 0) return mag;
    const boost = 1 + (amount / 100) * 0.65; // milder than full amount
    const maxBin = opts.maxBin
      ?? Math.max(8, Math.floor((mag[0]?.length || 1) * 0.22)); // ~5–6 kHz @ 48k/2048
    for (let f = 0; f < mag.length; f++) {
      const frame = mag[f];
      const top = Math.min(frame.length - 2, maxBin);
      for (let k = 2; k < top; k++) {
        if (frame[k] > frame[k - 1] * 1.25 && frame[k] > frame[k + 1] * 1.25
            && frame[k] > frame[k - 2] && frame[k] > frame[k + 2]) {
          frame[k] *= boost;
        }
      }
    }
    return mag;
  },

  /**
   * S17-v2: Harmonic Enhancer v2.
   * - Spectral Band Replication (SBR): synthesizes harmonics above 8 kHz from
   *   lower-band content by mirroring even-order energy into the high-frequency range.
   * - Formant preservation: detects F1/F2 via spectral envelope peaks and protects
   *   those bins from over-suppression by boosting them relative to neighbours.
   * - Breathiness control: separates aperiodic (noisy) from periodic (tonal) energy
   *   and applies an independent breathiness gain.
   *
   * @param {Float32Array[]} mag  - STFT magnitude frames (modified in-place)
   * @param {Float32Array[]} phase - STFT phase frames (read-only)
   * @param {number} amount       - Overall enhancement amount 0–100
   * @param {object} opts
   * @param {boolean} [opts.sbr=true]               - Enable Spectral Band Replication
   * @param {boolean} [opts.formantProtection=true]  - Enable formant preservation
   * @param {number}  [opts.breathinessGain=0.8]     - Gain for aperiodic component (0–2)
   * @param {number}  [opts.sampleRate=48000]         - Sample rate (for 8 kHz bin calc)
   * @param {number}  [opts.fftSize=4096]             - FFT size (for 8 kHz bin calc)
   * @returns {Float32Array[]} mag (in-place)
   */
  harmonicEnhanceV2(mag, phase, amount, {
    sbr = true,
    formantProtection = true,
    breathinessGain = 0.8,
    sampleRate = 48000,
    fftSize = 4096
  } = {}) {
    if (amount <= 0) return mag;
    const boost = 1 + amount / 100;
    const halfN = mag[0] ? mag[0].length : 0;
    if (halfN === 0) return mag;

    // Bin index corresponding to 8 kHz
    const bin8k = Math.round(8000 / (sampleRate / fftSize));
    // Formant search range: F1 typically 200–1000 Hz, F2 1000–3500 Hz.
    // Make the two ranges disjoint so the bin at the boundary isn't picked
    // twice (which used to compound the formant boost on a single bin).
    const f1Lo = Math.round(200 / (sampleRate / fftSize));
    const f1Hi = Math.round(1000 / (sampleRate / fftSize));
    const f2Lo = f1Hi + 1;
    const f2Hi = Math.round(3500 / (sampleRate / fftSize));

    // Absolute per-bin boost cap relative to the frame's *original*
    // magnitudes. Without an absolute cap, repeated formant + peak + SBR
    // passes within a single frame could compound into >2× swings, which
    // is what produced the shimmery "garble" on broadband material.
    const perBinCap = 1.5;
    // Reusable per-frame snapshot of the original magnitudes (allocated once,
    // re-filled on each frame). We use this both for prominence checks
    // (so detection isn't biased by earlier in-frame edits) and as the
    // anchor for the absolute cap below.
    const orig = new Float32Array(halfN);

    for (let f = 0; f < mag.length; f++) {
      const m = mag[f];
      // Snapshot original magnitudes for this frame.
      for (let k = 0; k < halfN; k++) orig[k] = m[k];
      // Per-bin cap upper bound (= original × perBinCap).
      const capOf = (k) => orig[k] * perBinCap;

      // ---- Formant preservation ----
      // Only protect a formant when the picked peak is genuinely prominent
      // (≥ 1.5× the band mean of the *original* spectrum). Boosting the
      // strongest bin in every frame unconditionally produced a moving
      // "shimmer" — the picked bin hops ±1–2 bins as the spectrum wiggles
      // and a 1.15× gain only on those moving bins is exactly what humans
      // hear as garbled tonal noise on the formant.
      if (formantProtection && f1Lo < f1Hi && f2Lo < f2Hi) {
        const meanInBand = (lo, hi) => {
          let sum = 0; let cnt = 0;
          const top = Math.min(hi, halfN - 1);
          for (let k = lo; k <= top; k++) { sum += orig[k]; cnt++; }
          return cnt > 0 ? sum / cnt : 0;
        };
        const findPeak = (lo, hi) => {
          let bin = lo, max = 0;
          const top = Math.min(hi, halfN - 1);
          for (let k = lo; k <= top; k++) if (orig[k] > max) { max = orig[k]; bin = k; }
          return { bin, max };
        };
        const protect = (center) => {
          const lo = Math.max(0, center - 2);
          const hi = Math.min(halfN - 1, center + 2);
          for (let k = lo; k <= hi; k++) {
            const out = m[k] * 1.10;
            const cap = capOf(k);
            m[k] = out < cap ? out : cap;
          }
        };
        const f1Mean = meanInBand(f1Lo, f1Hi);
        const f1 = findPeak(f1Lo, f1Hi);
        if (f1.max > 1.5 * f1Mean && f1.max > 0) protect(f1.bin);
        const f2Mean = meanInBand(f2Lo, f2Hi);
        const f2 = findPeak(f2Lo, f2Hi);
        if (f2.max > 1.5 * f2Mean && f2.max > 0) protect(f2.bin);
      }

      // ---- Breathiness control ----
      // Estimate aperiodic energy (spectral flatness in voiced region 80–3000 Hz)
      const vLo = Math.round(80 / (sampleRate / fftSize));
      const vHi = Math.min(halfN - 1, Math.round(3000 / (sampleRate / fftSize)));
      if (vHi > vLo + 1) {
        let geomSum = 0, arithSum = 0;
        const vLen = vHi - vLo + 1;
        for (let k = vLo; k <= vHi; k++) {
          const v = m[k] + 1e-10;
          geomSum += Math.log(v);
          arithSum += v;
        }
        const sfm = Math.exp(geomSum / vLen) / (arithSum / vLen); // 0=tonal, 1=white
        // High sfm = more aperiodic → breathiness gain applies
        const aperiodicFrac = Math.min(1, sfm * 4); // scale to 0..1
        for (let k = vLo; k <= vHi; k++) {
          m[k] *= (1 - aperiodicFrac) + aperiodicFrac * breathinessGain;
        }
      }

      // ---- Harmonic peak boost ----
      // Boost only peaks that are genuinely prominent in the *original*
      // spectrum (≥ 1.3× neighbours); the previous "any local max" rule
      // fired on noisy spectra and drove garbling because the picked bin
      // set is unstable across frames.
      const peakBoost = 1 + (amount / 200); // half the previous gain
      for (let k = 2; k < Math.min(bin8k, halfN - 2); k++) {
        const o = orig[k];
        if (o > orig[k-1] * 1.3 && o > orig[k+1] * 1.3 &&
            o > orig[k-2] * 1.3 && o > orig[k+2] * 1.3) {
          const out = m[k] * peakBoost;
          const cap = capOf(k);
          m[k] = out < cap ? out : cap;
        }
      }

      // ---- Spectral Band Replication (SBR) above 8 kHz ----
      // SBR copies magnitudes from the 4–8 kHz region into bins above 8 kHz.
      // Because phase is preserved, those upper bins keep their original
      // (often noise-like) phase — boosting the magnitude with mismatched
      // phase produces incoherent high-frequency noise. Mitigations:
      //  - lower replication strength (×0.3 of `amount`)
      //  - the candidate is bounded by the *source* bin × decay × strength,
      //    so the upper-band magnitude can never exceed the source level.
      //    The per-frame `capOf` (relative to original destination) is NOT
      //    applied here, so SBR can still fill bins that started at zero
      //    (its primary purpose).
      if (sbr && bin8k > 4 && bin8k < halfN - 1) {
        const srcLo = Math.round(4000 / (sampleRate / fftSize));
        const srcRange = bin8k - srcLo;
        const sbrStrength = (amount / 100) * 0.3;
        for (let k = bin8k; k < halfN; k++) {
          const dist = k - bin8k;
          const srcBin = bin8k - 1 - (dist % Math.max(1, srcRange));
          if (srcBin >= srcLo && srcBin < bin8k) {
            const decay = Math.exp(-dist / Math.max(1, srcRange));
            const candidate = orig[srcBin] * decay * sbrStrength;
            if (candidate > m[k]) m[k] = candidate;
          }
        }
      }

      // Guard NaN/Inf/negative values that any of the above operations may have introduced
      for (let k = 0; k < halfN; k++) {
        if (!isFinite(m[k]) || m[k] < 0) m[k] = 0;
      }
    }
    return mag;
  },

  /** S18: Cross-frame temporal smoothing to suppress musical noise */
  temporalSmooth(mag, smoothing) {
    if (smoothing <= 0 || mag.length < 2) return mag;
    const alpha = smoothing / 100;
    for (let f = 1; f < mag.length; f++) {
      for (let k = 0; k < mag[f].length; k++) {
        mag[f][k] = alpha * mag[f - 1][k] + (1 - alpha) * mag[f][k];
      }
    }
    return mag;
  },

  /**
   * S19: Late reverb tail estimation and spectral subtraction.
   *
   * The reverb estimate must be built from the **original** (un-attenuated)
   * magnitudes of past frames; reading from `mag[f-d]` after we've already
   * mutated those frames in earlier iterations causes runaway suppression at
   * voice onsets (each successive frame sees a smaller "past" → bigger
   * apparent gap → more attenuation). We therefore snapshot the rolling
   * window of past magnitudes before applying the gain.
   */
  dereverb(mag, amount, decaySec, sr, hopSize) {
    if (amount <= 0) return mag;
    const framesPerSec = sr / (hopSize || 1024);
    const decayFrames = Math.max(1, Math.floor(decaySec * framesPerSec));
    const alpha = amount / 100;
    if (mag.length === 0) return mag;
    const numBins = mag[0].length;

    // Precompute exponential decay weights once.
    const weights = new Float32Array(decayFrames);
    let weightSum = 0;
    for (let d = 1; d <= decayFrames; d++) {
      weights[d - 1] = Math.exp(-3 * d / decayFrames);
      weightSum += weights[d - 1];
    }
    if (weightSum <= 0) return mag;

    // Rolling buffer of the last `decayFrames` *original* magnitude frames.
    const history = new Array(decayFrames);
    for (let i = 0; i < decayFrames; i++) history[i] = new Float32Array(numBins);
    let histPos = 0;
    let histFilled = 0;

    // The tail estimate for frame f reads the ring of D = decayFrames slots
    // newest→oldest starting one behind the current frame, so it covers frames
    // f-1 … f-(D-1) with weights r^1 … r^(D-1) and then wraps onto the current
    // frame with weight r^D (r = exp(-3/D)). The previous implementation summed
    // that window directly, O(D) per bin per frame (~31 s on the main thread
    // for 5 min of audio at the desktop hop). The same sum is kept here as a
    // recurrence over the past-frame part, O(1) per bin:
    //   T_f     = Σ_{d=1}^{D-1} r^d · x_{f-d}
    //   T_{f+1} = r · (x_f + T_f − r^{D-1} · x_{f-(D-1)})
    const r = weights[0];
    const rD1 = decayFrames > 1 ? weights[decayFrames - 2] : 1;
    const rD = weights[decayFrames - 1];
    const tail = new Float64Array(numBins);
    let prevFrame = null;

    for (let f = 0; f < mag.length; f++) {
      const cur = mag[f];

      // Advance T to this frame using the previous frame's original
      // magnitudes and the one leaving the window, before the slot it lives
      // in is overwritten below.
      if (prevFrame) {
        const leaving = f - decayFrames >= 0 ? history[histPos] : null;
        for (let k = 0; k < numBins; k++) {
          tail[k] = r * (prevFrame[k] + tail[k] - (leaving ? rD1 * leaving[k] : 0));
        }
      }

      // Snapshot the ORIGINAL magnitudes for this frame *before* any gain is
      // applied. This is what later frames will see as "past" when they
      // estimate the reverb tail — using post-attenuation values caused the
      // estimate to shrink frame-after-frame, producing runaway suppression.
      const slot = history[histPos];
      for (let k = 0; k < numBins; k++) slot[k] = cur[k];
      prevFrame = slot;
      histPos = (histPos + 1) % decayFrames;
      if (histFilled < decayFrames) histFilled++;

      if (histFilled > decayFrames - 1) {
        for (let k = 0; k < numBins; k++) {
          const reverbEst = (tail[k] + rD * slot[k]) / weightSum;
          const gain = Math.max(0.1, 1 - alpha * reverbEst / (cur[k] + 1e-10));
          cur[k] *= gain;
        }
      }
    }
    return mag;
  },

  // ===== PASS 7: PARAMETRIC EQ =====

  /** Apply multi-band parametric EQ */
  parametricEQ(data, bands, sr) {
    for (const { freq, gain, Q, type } of bands) {
      if (Math.abs(gain) < 0.1) continue; // skip near-zero
      const coeffs = this.biquadCoeffs(type || 'peaking', freq, Q || 1.4, gain, sr);
      this.biquadProcess(data, coeffs);
    }
    return data;
  },

  // ===== PASS 8: DYNAMICS =====

  /** S27: Downward expander */
  downwardExpand(data, threshold, ratio, sr) {
    const threshLin = Math.pow(10, threshold / 20);
    for (let i = 0; i < data.length; i++) {
      const absVal = Math.abs(data[i]);
      if (absVal < threshLin && absVal > 0) {
        const dbBelow = 20 * Math.log10(threshLin / absVal);
        const expansion = dbBelow * (ratio - 1);
        const gain = Math.pow(10, -expansion / 20);
        data[i] *= gain;
      }
    }
    return data;
  },

  /** S28: Compressor with threshold/ratio/attack/release/knee */
  compress(data, params, sr) {
    const { threshold, ratio, attack, release, knee, makeup } = params;
    const threshDb = threshold;
    const kneeHalf = knee / 2;
    const attackCoeff = Math.exp(-1 / (attack * 0.001 * sr));
    const releaseCoeff = Math.exp(-1 / (release * 0.001 * sr));
    const makeupLin = Math.pow(10, (makeup || 0) / 20);
    let envDb = -96;

    for (let i = 0; i < data.length; i++) {
      const inputDb = data[i] !== 0 ? 20 * Math.log10(Math.abs(data[i])) : -96;

      // Envelope follower
      if (inputDb > envDb) {
        envDb = attackCoeff * envDb + (1 - attackCoeff) * inputDb;
      } else {
        envDb = releaseCoeff * envDb + (1 - releaseCoeff) * inputDb;
      }

      // Gain computation with soft knee
      let gainDb = 0;
      if (envDb > threshDb + kneeHalf) {
        gainDb = threshDb + (envDb - threshDb) / ratio - envDb;
      } else if (envDb > threshDb - kneeHalf) {
        const x = envDb - threshDb + kneeHalf;
        gainDb = ((1 / ratio - 1) * x * x) / (2 * knee) ;
      }

      data[i] *= Math.pow(10, gainDb / 20) * makeupLin;
    }
    return data;
  },

  /** S29: ITU-R BS.1770 LUFS measurement */
  measureLUFS(data, sr) {
    // Simplified integrated loudness measurement
    const blockSize = Math.floor(0.4 * sr); // 400ms blocks
    const stepSize = Math.floor(blockSize * 0.25); // 75% overlap
    let sumSquared = 0;
    let blockCount = 0;

    for (let i = 0; i <= data.length - blockSize; i += stepSize) {
      let blockPower = 0;
      for (let j = 0; j < blockSize; j++) {
        blockPower += data[i + j] * data[i + j];
      }
      blockPower /= blockSize;
      if (blockPower > 1e-10) {
        sumSquared += blockPower;
        blockCount++;
      }
    }

    if (blockCount === 0) return -96;
    return -0.691 + 10 * Math.log10(sumSquared / blockCount);
  },

  /** S29: LUFS normalization to target */
  lufsNormalize(data, targetLUFS, sr) {
    const currentLUFS = this.measureLUFS(data, sr);
    if (currentLUFS < -70) return data; // too quiet, skip
    const gainDb = targetLUFS - currentLUFS;
    const gainLin = Math.pow(10, gainDb / 20);
    for (let i = 0; i < data.length; i++) data[i] *= gainLin;
    return data;
  },

  /** S30: De-clipper: detect and interpolate clipped samples */
  deClip(data, threshold = 0.99) {
    for (let i = 1; i < data.length - 1; i++) {
      if (Math.abs(data[i]) >= threshold) {
        data[i] = (data[i - 1] + data[i + 1]) / 2;
      }
    }
    return data;
  },

  // ===== PASS 9: OUTPUT MASTERING =====

  /** S31: Stereo widener (M/S) with mono passthrough */
  stereoWiden(left, right, width) {
    if (!right) return { left, right: left }; // mono passthrough
    if (Math.abs(width - 100) < 1) return { left, right }; // no change

    const w = width / 100;
    const out_l = new Float32Array(left.length);
    const out_r = new Float32Array(right.length);

    for (let i = 0; i < left.length; i++) {
      const mid = (left[i] + right[i]) * 0.5;
      const side = (left[i] - right[i]) * 0.5;
      out_l[i] = mid + side * w;
      out_r[i] = mid - side * w;
    }
    return { left: out_l, right: out_r };
  },

  /** S32: 4× oversampled true-peak limiter. Linear gain brings the
   *  oversampled peak to `ceilingDb` (default −1 dBTP). Signals already
   *  under the ceiling are left untouched. */
  truePeakLimit(data, ceilingDb) {
    vipWavEncoder().limitTruePeakInPlace(data, ceilingDb);
    return data;
  },

  createTruePeakMeter() {
    return vipWavEncoder().createTruePeakMeter();
  },

  gainForTruePeak(peak, ceilingDb) {
    return vipWavEncoder().gainForTruePeak(peak, ceilingDb);
  },

  /** S33: TPDF dither for bit-depth reduction */
  dither(data, targetBits) {
    if (targetBits >= 32) return data;
    const scale = Math.pow(2, targetBits - 1);
    for (let i = 0; i < data.length; i++) {
      const dither = (Math.random() - Math.random()) / scale;
      data[i] += dither;
    }
    return data;
  },

  // ===== NOISE PROFILE =====

  /**
   * Average magnitude of the lowest-energy frames. Bin count matches `mag`,
   * so the profile can be passed straight to wienerMMSE.
   * @param {Float32Array[]} mag
   * @param {{ fraction?: number }} [opts] fraction of frames treated as noise (default 0.2)
   * @returns {Float32Array}
   */
  noiseProfileFromMagnitudes(mag, opts = {}) {
    const frames = mag?.length || 0;
    const bins = frames ? (mag[0]?.length || 0) : 0;
    const profile = new Float32Array(bins);
    if (!frames || !bins) return profile;
    const fraction = Math.min(1, Math.max(0.05, Number(opts.fraction) || 0.2));
    const energy = new Float32Array(frames);
    for (let f = 0; f < frames; f++) {
      let e = 0;
      const frame = mag[f];
      const n = Math.min(bins, frame?.length || 0);
      for (let k = 0; k < n; k++) e += frame[k] * frame[k];
      energy[f] = e;
    }
    const order = new Array(frames);
    for (let f = 0; f < frames; f++) order[f] = f;
    order.sort((a, b) => energy[a] - energy[b] || a - b);
    const take = Math.max(1, Math.round(frames * fraction));
    for (let i = 0; i < take; i++) {
      const frame = mag[order[i]];
      for (let k = 0; k < bins; k++) profile[k] += frame[k] || 0;
    }
    for (let k = 0; k < bins; k++) profile[k] /= take;
    return profile;
  },

  /**
   * Estimate a noise magnitude profile using the same padded analysis
   * geometry as forwardSTFT (fftSize, hop, edge pad, odd reflection).
   * With a VAD curve, only frames whose confidence is <= 0.3 contribute.
   * Without VAD, the lowest-energy 20% of frames are used — a missing VAD
   * must not return an all-zero profile that makes Wiener a no-op.
   */
  estimateNoiseProfile(data, vadConfidence, fftSize = 4096, hopSize = 1024) {
    const window = this.hannWindow(fftSize);
    const halfN = fftSize / 2 + 1;
    const profile = new Float32Array(halfN);
    const { frameCount, pad } = this._analysisFrames(data.length, fftSize, hopSize);
    if (frameCount <= 0 || !data || data.length === 0) return profile;

    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);
    const useVad = !!(vadConfidence && vadConfidence.length);

    const analyze = (f) => {
      const offset = f * hopSize - pad;
      imag.fill(0);
      this._fillWindowed(data, offset, fftSize, window, real);
      this._fft(real, imag, false);
      let energy = 0;
      for (let k = 0; k < halfN; k++) {
        const m2 = real[k] * real[k] + imag[k] * imag[k];
        energy += m2;
      }
      return energy;
    };

    let selected;
    if (useVad) {
      selected = [];
      for (let f = 0; f < frameCount; f++) {
        const center = f * hopSize - pad + fftSize / 2;
        const vadIdx = Math.min(
          vadConfidence.length - 1,
          Math.max(0, Math.floor(center / 512))
        );
        const confidence = vadConfidence[vadIdx] || 0;
        if (confidence > 0.3) continue;
        selected.push(f);
      }
    } else {
      const energy = new Float32Array(frameCount);
      for (let f = 0; f < frameCount; f++) energy[f] = analyze(f);
      const order = new Array(frameCount);
      for (let f = 0; f < frameCount; f++) order[f] = f;
      order.sort((a, b) => energy[a] - energy[b] || a - b);
      const take = Math.max(1, Math.round(frameCount * 0.2));
      selected = order.slice(0, take);
    }

    let count = 0;
    for (let s = 0; s < selected.length; s++) {
      const f = selected[s];
      const offset = f * hopSize - pad;
      imag.fill(0);
      this._fillWindowed(data, offset, fftSize, window, real);
      this._fft(real, imag, false);
      for (let k = 0; k < halfN; k++) {
        profile[k] += Math.sqrt(real[k] * real[k] + imag[k] * imag[k]);
      }
      count++;
    }

    if (count > 0) {
      for (let k = 0; k < halfN; k++) profile[k] /= count;
    }
    return profile;
  },

  /**
   * Lightweight spectral noise classifier.
   * Classifies the dominant noise type from an averaged STFT magnitude spectrum
   * using hand-crafted spectral feature heuristics (no ML model required on this path).
   *
   * Classes: 'music' | 'white_noise' | 'crowd' | 'HVAC' | 'keyboard' | 'traffic' | 'silence'
   *
   * @param {Float32Array[]} mag - STFT magnitude frames
   * @param {number} sr          - Sample rate in Hz
   * @param {number} fftSize     - FFT frame size
   * @returns {{ noiseClass: string, confidence: number }}
   */
  classifyNoiseSpectral(mag, sr, fftSize = 4096) {
    if (!mag || mag.length === 0) return { noiseClass: 'silence', confidence: 1 };

    const halfN = mag[0].length;
    const nyquist = sr / 2;
    const binHz = nyquist / (halfN - 1);

    // Compute averaged magnitude spectrum
    const avg = new Float32Array(halfN);
    for (const frame of mag) {
      for (let k = 0; k < halfN; k++) avg[k] += frame[k];
    }
    const nFrames = mag.length;
    for (let k = 0; k < halfN; k++) avg[k] /= nFrames;

    // Band energy helpers
    const bandEnergy = (loHz, hiHz) => {
      const lo = Math.max(0, Math.round(loHz / binHz));
      const hi = Math.min(halfN - 1, Math.round(hiHz / binHz));
      let e = 0;
      for (let k = lo; k <= hi; k++) e += avg[k] * avg[k];
      return e / Math.max(1, hi - lo + 1);
    };

    // Spectral Flatness Measure across full band
    const vLo = Math.round(20 / binHz);
    const vHi = Math.min(halfN - 1, Math.round(8000 / binHz));
    let geomSum = 0, arithSum = 0;
    const vLen = vHi - vLo + 1;
    for (let k = vLo; k <= vHi; k++) {
      const v = avg[k] + 1e-10;
      geomSum += Math.log(v);
      arithSum += v;
    }
    const sfm = Math.exp(geomSum / vLen) / (arithSum / vLen);

    // Band energies
    const subE  = bandEnergy(20, 120);
    const bassE = bandEnergy(120, 500);
    const midE  = bandEnergy(500, 2000);
    const hiE   = bandEnergy(2000, 8000);
    const airE  = bandEnergy(8000, nyquist);
    const totalE = subE + bassE + midE + hiE + airE + 1e-20;

    // Silence: very low total energy
    const rmsAll = Math.sqrt(totalE / 5);
    if (rmsAll < 1e-5) return { noiseClass: 'silence', confidence: 0.99 };

    // --- Feature-based classification ---
    const scores = {
      music:       0,
      white_noise: 0,
      crowd:       0,
      HVAC:        0,
      keyboard:    0,
      traffic:     0
    };

    // White noise: high spectral flatness, energy spread evenly
    scores.white_noise += sfm * 3;

    // Music: strong bass+mid, relatively flat across bands, harmonic peaks (low sfm)
    const musicBalance = (bassE + midE) / totalE;
    scores.music += musicBalance * 2 * (1 - sfm);
    if ((bassE / totalE) > 0.35 && sfm < 0.25) {
      scores.music += 1.5;
    }

    // Crowd: mid-dominant, moderate flatness, high vocal band
    const crowdMid = midE / totalE;
    scores.crowd += crowdMid * 2 * (sfm > 0.3 ? 1 : 0.5);

    // HVAC: strong low-frequency rumble, low spectral flatness decay
    const hvacLow = (subE + bassE) / totalE;
    scores.HVAC += hvacLow * 2 * (1 - sfm * 0.5);

    // Traffic: low-frequency and rumble, with intermittent transients
    const trafficLow = (subE + bassE * 0.5) / totalE;
    scores.traffic += trafficLow * 1.5;

    // Keyboard: high-frequency clicks, energy in hi+air bands
    const kbHigh = (hiE + airE) / totalE;
    scores.keyboard += kbHigh * 2 * (1 - sfm);

    // Find best class
    let best = 'white_noise';
    let bestScore = -1;
    for (const [cls, score] of Object.entries(scores)) {
      if (score > bestScore) { bestScore = score; best = cls; }
    }

    // Normalize confidence with softmax-like scale
    const totalScore = Object.values(scores).reduce((a, b) => a + b, 0) + 1e-10;
    const confidence = Math.min(0.99, bestScore / totalScore);

    return { noiseClass: best, confidence };
  },

  // ===== WAV ENCODING =====

  /** Encode one mono Float32Array with the shared WAV encoder. */
  encodeWAV(data, sampleRate, bitDepth = 16, options = {}) {
    const encoded = vipWavEncoder().encodeWavArrayBuffer([data], sampleRate, {
      bitDepth,
      ditherAmt: options.ditherAmt || 0,
      ditherSeed: options.ditherSeed,
      truePeakDb: options.truePeakDb,
    });
    return encoded.buffer;
  },

  // ===== ADVANCED DSP: ADAPTIVE NOISE ESTIMATION =====

  /**
   * AdaptiveNoiseEstimator — per-bin noise floor tracker.
   * Uses asymmetric exponential smoothing: fast attack (noise rises quickly)
   * and slow release (noise floor decreases slowly), preventing over-subtraction
   * during speech activity.
   *
   * Usage:
   *   const est = new DSPCore.AdaptiveNoiseEstimator(halfN);
   *   est.update(mag[f]);          // call each spectral frame
   *   const profile = est.getProfile();  // use for Wiener filtering
   */
  AdaptiveNoiseEstimator: class {
    /**
     * @param {number} numBins - number of FFT bins (fftSize/2 + 1)
     * @param {number} attackCoeff - per-frame smoothing when noise increases (0–1, default 0.9)
     * @param {number} releaseCoeff - per-frame smoothing when noise decreases (0–1, default 0.998)
     */
    constructor(numBins, attackCoeff = 0.9, releaseCoeff = 0.998) {
      this.noisePSD = new Float32Array(numBins);
      this.initialized = false;
      this.attackCoeff = Math.max(0, Math.min(1, attackCoeff));
      this.releaseCoeff = Math.max(0, Math.min(1, releaseCoeff));
    }

    /**
     * Update the noise PSD estimate with a new magnitude frame.
     * @param {Float32Array} mag - magnitude spectrum for current frame
     */
    update(mag) {
      if (!this.initialized) {
        for (let k = 0; k < this.noisePSD.length; k++) {
          this.noisePSD[k] = mag[k] * mag[k];
        }
        this.initialized = true;
        return;
      }
      for (let k = 0; k < this.noisePSD.length; k++) {
        const psd = mag[k] * mag[k];
        const coeff = psd > this.noisePSD[k] ? this.attackCoeff : this.releaseCoeff;
        this.noisePSD[k] = coeff * this.noisePSD[k] + (1 - coeff) * psd;
      }
    }

    /** Return the current per-bin noise PSD estimate. */
    getProfile() { return this.noisePSD; }

    /** Reset estimator state. */
    reset() {
      this.noisePSD.fill(0);
      this.initialized = false;
    }
  },

  // ===== ADVANCED DSP: MULTIBAND WIENER FILTER =====

  /**
   * MultibandWienerFilter — frequency-band-level Wiener noise suppression.
   * Divides the spectrum into logarithmically-spaced bands and computes a
   * per-band Wiener gain, then applies temporal smoothing to suppress
   * musical noise artifacts.
   *
   * Usage (operates on a single magnitude frame in-place):
   *   const wf = new DSPCore.MultibandWienerFilter(16, 48000, 4096);
   *   wf.process(mag[f], noisePSD, strength);  // modifies mag[f] in-place
   */
  MultibandWienerFilter: class {
    /**
     * @param {number} numBands - number of frequency bands (default 16)
     * @param {number} sr - sample rate (default 48000)
     * @param {number} fftSize - FFT size (default 4096)
     */
    constructor(numBands = 16, sr = 48000, fftSize = 4096) {
      this.numBands = numBands;
      this.sr = sr;
      this.fftSize = fftSize;
      this.smoothGains = new Float32Array(numBands).fill(1);
      this._bands = null; // lazily computed
    }

    /** Build logarithmically-spaced band boundaries (20 Hz – Nyquist). */
    _getBands(numBins) {
      if (this._bands) return this._bands;
      const nyquist = this.sr / 2;
      const loHz = 20;
      this._bands = [];
      for (let b = 0; b < this.numBands; b++) {
        const t0 = b / this.numBands;
        const t1 = (b + 1) / this.numBands;
        const f0 = loHz * Math.pow(nyquist / loHz, t0);
        const f1 = loHz * Math.pow(nyquist / loHz, t1);
        const binLo = Math.max(0, Math.floor(f0 * numBins / nyquist));
        const binHi = Math.min(numBins - 1, Math.ceil(f1 * numBins / nyquist));
        this._bands.push({ lo: binLo, hi: Math.max(binLo, binHi) });
      }
      return this._bands;
    }

    /**
     * Process a single magnitude frame in-place.
     * @param {Float32Array} mag - magnitude spectrum (modified in-place)
     * @param {Float32Array|null} noisePSD - per-bin noise PSD from AdaptiveNoiseEstimator
     * @param {number} strength - Wiener suppression strength 0–1 (default 1)
     * @param {number} temporalSmoothing - inter-frame gain smoothing 0–1 (default 0.85)
     * @returns {Float32Array} modified mag
     */
    process(mag, noisePSD, strength = 1, temporalSmoothing = 0.85) {
      const numBins = mag.length;
      const bands = this._getBands(numBins);
      const floor = 0.01; // minimum gain to preserve speech residual

      for (let b = 0; b < bands.length; b++) {
        const { lo, hi } = bands[b];
        const bandLen = hi - lo + 1;
        let sigPow = 0, noisePow = 0;
        for (let k = lo; k <= hi; k++) {
          sigPow += mag[k] * mag[k];
          if (noisePSD) noisePow += noisePSD[k];
        }
        sigPow /= bandLen;
        noisePow /= bandLen;

        let gain;
        if (sigPow > 1e-10) {
          const reduced = Math.max(0, sigPow - strength * noisePow);
          gain = Math.max(floor, Math.sqrt(reduced / sigPow));
        } else {
          gain = floor;
        }

        // Temporal smoothing to suppress musical noise
        this.smoothGains[b] = temporalSmoothing * this.smoothGains[b] + (1 - temporalSmoothing) * gain;

        const g = this.smoothGains[b];
        for (let k = lo; k <= hi; k++) {
          mag[k] *= g;
        }
      }
      return mag;
    }

    /** Reset gain smoothing state. */
    reset() { this.smoothGains.fill(1); }
  },

  // ===== ADVANCED DSP: VOICE ACTIVITY DETECTION =====

  /**
   * VADProcessor — lightweight energy + zero-crossing rate voice activity detector.
   * Suitable for offline batch processing and for gating noisy frames before
   * spectral subtraction. Includes a configurable hangover to avoid clipping
   * the trailing edges of speech.
   *
   * Usage:
   *   const vad = new DSPCore.VADProcessor(48000, 20, 0.6);
   *   const confidence = vad.processSignal(audioData);  // Float32Array per frame
   */
  VADProcessor: class {
    /**
     * @param {number} sr - sample rate (default 48000)
     * @param {number} frameSizeMs - analysis frame size in milliseconds (default 20)
     * @param {number} sensitivity - detection sensitivity 0–1; higher = more sensitive (default 0.5)
     */
    constructor(sr = 48000, frameSizeMs = 20, sensitivity = 0.5) {
      this.sr = sr;
      this.frameSize = Math.max(64, Math.floor(frameSizeMs * 0.001 * sr));
      this.smoothedEnergy = 0;
      this.hangover = 0;
      this.setSensitivity(sensitivity);
    }

    /**
     * Adjust VAD sensitivity without recreating the object.
     * @param {number} s - new sensitivity 0–1
     */
    setSensitivity(s) {
      this.sensitivity = Math.max(0, Math.min(1, s));
      // Higher sensitivity → lower energy threshold → more speech detected
      this.energyThreshDb = -50 + (1 - this.sensitivity) * 30; // -50 dB at max, -20 dB at min
      // Higher sensitivity → tolerate higher ZCR (captures fricatives and noisy speech)
      this.zcrThresh = 0.25 + this.sensitivity * 0.35;
      // Hangover: prevent clipping trailing speech edges.
      // Duration ranges from 50 ms (low sensitivity) to 200 ms (high sensitivity).
      const MIN_HANGOVER_SEC = 0.05;
      const MAX_HANGOVER_SEC = 0.20;
      this.hangoverFrames = Math.max(2, Math.round(
        (MIN_HANGOVER_SEC + this.sensitivity * (MAX_HANGOVER_SEC - MIN_HANGOVER_SEC)) * this.sr / this.frameSize
      ));
    }

    /**
     * Process a single frame and return voice confidence [0, 1].
     * @param {Float32Array} frame - audio samples
     * @returns {number} confidence 0 (silence) or 0.5 (hangover) or 1 (speech)
     */
    processFrame(frame) {
      // Short-time energy
      let energy = 0;
      for (let i = 0; i < frame.length; i++) energy += frame[i] * frame[i];
      energy /= frame.length;
      const energyDb = energy > 1e-12 ? 10 * Math.log10(energy) : -96;

      // Zero-crossing rate
      let zcr = 0;
      for (let i = 1; i < frame.length; i++) {
        if ((frame[i] >= 0) !== (frame[i - 1] >= 0)) zcr++;
      }
      zcr /= frame.length;

      // Smooth energy estimate (fast track upward, slow downward)
      if (energyDb > this.smoothedEnergy) {
        this.smoothedEnergy = 0.7 * this.smoothedEnergy + 0.3 * energyDb;
      } else {
        this.smoothedEnergy = 0.95 * this.smoothedEnergy + 0.05 * energyDb;
      }

      const energyVoiced = energyDb > this.energyThreshDb;
      const zcrVoiced = zcr < this.zcrThresh;
      const voiced = energyVoiced && zcrVoiced;

      if (voiced) {
        this.hangover = this.hangoverFrames;
        return 1;
      }
      if (this.hangover > 0) {
        this.hangover--;
        return 0.5;
      }
      return 0;
    }

    /**
     * Process an entire signal and return per-frame confidence.
     * @param {Float32Array} data - full audio signal
     * @returns {Float32Array} confidence values, one per analysis frame
     */
    processSignal(data) {
      const numFrames = Math.floor(data.length / this.frameSize);
      const out = new Float32Array(numFrames);
      for (let f = 0; f < numFrames; f++) {
        const frame = data.subarray(f * this.frameSize, (f + 1) * this.frameSize);
        out[f] = this.processFrame(frame);
      }
      return out;
    }

    /** Reset internal state. */
    reset() {
      this.smoothedEnergy = 0;
      this.hangover = 0;
    }
  },

  // ===== HELPERS =====

  // Cache for _computeERBBands — keyed by "numBands_sr_numBins".
  _erbCache: new Map(),

  /** Compute 32 ERB (Equivalent Rectangular Bandwidth) bands */
  _computeERBBands(numBands, sr, numBins) {
    const key = `${numBands}_${sr}_${numBins}`;
    if (this._erbCache.has(key)) return this._erbCache.get(key);
    const nyquist = sr / 2;
    const bands = [];

    // ERB scale: f_erb = 21.4 * log10(0.00437 * f + 1)
    const fToErb = (f) => 21.4 * Math.log10(0.00437 * f + 1);
    const erbToF = (erb) => (Math.pow(10, erb / 21.4) - 1) / 0.00437;

    const erbLo = fToErb(20);
    const erbHi = fToErb(nyquist);
    const erbStep = (erbHi - erbLo) / numBands;

    for (let b = 0; b < numBands; b++) {
      const fLo = erbToF(erbLo + b * erbStep);
      const fHi = erbToF(erbLo + (b + 1) * erbStep);
      const binLo = Math.max(0, Math.floor(fLo / nyquist * (numBins - 1)));
      const binHi = Math.min(numBins - 1, Math.ceil(fHi / nyquist * (numBins - 1)));
      bands.push({ lo: binLo, hi: binHi, fLo, fHi });
    }
    this._erbCache.set(key, bands);
    return bands;
  },

  /** Calculate RMS in dB */
  calcRMS(data) {
    let sum = 0;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const rms = sum / data.length;
    return rms > 0 ? 10 * Math.log10(rms) : -96;
  },

  /** Calculate peak in dB */
  calcPeak(data) {
    let peak = 0;
    for (let i = 0; i < data.length; i++) {
      const a = data[i] * data[i];
      if (a > peak) peak = a;
    }
    return peak > 0 ? 10 * Math.log10(peak) : -96;
  }
};

// Export
if (typeof window !== 'undefined') {
  window.DSPCore = DSPCore;
  window.AdaptiveNoiseFloor = AdaptiveNoiseFloor;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = DSPCore;
  module.exports.AdaptiveNoiseFloor = AdaptiveNoiseFloor;
}
if (typeof self !== 'undefined' && typeof window === 'undefined') {
  self.DSPCore = DSPCore; // Worker context
  self.AdaptiveNoiseFloor = AdaptiveNoiseFloor;
}
