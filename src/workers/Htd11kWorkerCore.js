// GENERATED classic-worker wrapper from src/core/Htd11kWorkerCore.js — do not hand-edit DSP here.
'use strict';
(function(scope){
'use strict';
/**
 * Htd11kWorkerCore.js — HTD_11k_Fast (KTibow/Dichroic, MIT) worker inference core.
 *
 * Pure DSP + chunk orchestration for the HTD_11k_Fast vocal separator. No DOM, no
 * fetch, no ORT import: the caller injects `runChunk(packedTensor)` (one
 * session.run) and optionally a resampler, so this file is unit-testable in
 * Node and wrappable for the classic MLWorker (same pattern as
 * src/core/BandlimitedResampler.js -> src/workers/BandlimitedResampler.js).
 *
 * Verified contract (2026-12-23, model_fp16.onnx downloaded from
 * https://huggingface.co/KTibow/HTD_11k_Fast, HF rev 19eb58484e36a2eb838a755381b35f398ff95f7b):
 *   size   25,962,411 bytes
 *   sha256 9e679e5b752f111ccb65410568702a594636b29575283d1d3bae9888abfa9902
 *   input  'input'  float32 [1,4,1024,336]  (fp16 weights, fp32 I/O)
 *   output 'output' float32 [1,4,1024,336]
 *   44.1 kHz STEREO, non-overlapping 343,040-sample (7.778 s) chunks;
 *   STFT n_fft=4096 hop=1024 periodic Hann center=True (reflect pad),
 *   lowest 1024 bins (<= ~11.0 kHz); stack [L re, L im, R re, R im];
 *   output zero-padded to 2,049 bins, iSTFT, no gain.
 *   Instrumental = mix - vocals (treble above 11 kHz stays instrumental).
 * Python/ORT-CPU check: synthetic stereo bed+vocal chunk, corr(vocals, true
 * vocal)=0.99992, corr(instrumental, bed)=0.99991, silence->max 0.0045,
 * 3.3-4.5 s/chunk CPU (shared VM, 4 threads). Author WebGPU: 223 ms/chunk.
 *
 * SAFETY: mono NEVER routes here. separateHtd11k() refuses <2 channels
 * (measured 2026-12-22: HTD erased mono camera speech, -31 dB RMS collapse;
 * see src/core/HybridRoute.js). There is deliberately no mono-duplication
 * path in this file.
 */

const HTD11K_CORE = Object.freeze({
  id: 'htd_11k',
  file: 'htd_11k_fp16.onnx',
  url: '/app/models/htd_11k_fp16.onnx', // lazy same-origin only; never HF/CDN
  sizeBytes: 25962411,
  sha256: '9e679e5b752f111ccb65410568702a594636b29575283d1d3bae9888abfa9902',
  license: 'MIT',
  source: 'https://huggingface.co/KTibow/HTD_11k_Fast',
  sourceRevision: '19eb58484e36a2eb838a755381b35f398ff95f7b',
  sampleRate: 44100,
  channels: 2,
  chunkSamples: 343040,
  fftSize: 4096,
  hopSize: 1024,
  bins: 1024,
  fullBins: 2049,
  frames: 336,
  io: Object.freeze({ input: 'input', output: 'output' }),
  tensorShape: Object.freeze([1, 4, 1024, 336]),
});

const { fftSize: N_FFT, hopSize: HOP, bins: BINS, fullBins: FULL_BINS,
  frames: FRAMES, chunkSamples: CHUNK } = HTD11K_CORE;

// Periodic Hann (torch hann_window(periodic=True)): w[n]=0.5-0.5cos(2pi n/N).
const WINDOW = (() => {
  const w = new Float64Array(N_FFT);
  for (let n = 0; n < N_FFT; n++) w[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT);
  return w;
})();

/** In-place iterative radix-2 FFT. re/im Float64Array(N_FFT). inverse=true => IFFT (1/N scaled). */
function fft4096(re, im, inverse = false) {
  const n = N_FFT;
  for (let i = 1, j = 0; i < n; i++) { // bit reversal
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cwr - im[b] * cwi;
        const ti = re[b] * cwi + im[b] * cwr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        [cwr, cwi] = [cwr * wr - cwi * wi, cwr * wi + cwi * wr];
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

/** Reflect index (torch pad_mode='reflect': edge sample not repeated). */
function reflectIndex(i, n) {
  if (n <= 1) return 0;
  const period = 2 * (n - 1);
  let m = ((i % period) + period) % period;
  return m < n ? m : period - m;
}

/**
 * Complex STFT of one 343,040-sample chunk, lowest 1024 bins.
 * @param {Float32Array} samples exactly CHUNK samples (zero-pad before calling)
 * @returns {{re: Float32Array, im: Float32Array}} bin-major [bin*FRAMES + frame]
 */
function stftChunk(samples) {
  if (!samples || samples.length !== CHUNK) {
    throw new Error(`[HTD11K] stftChunk needs exactly ${CHUNK} samples, got ${samples?.length ?? 0}`);
  }
  const re = new Float32Array(BINS * FRAMES);
  const im = new Float32Array(BINS * FRAMES);
  const fr = new Float64Array(N_FFT);
  const fi = new Float64Array(N_FFT);
  const pad = N_FFT >> 1; // center=True
  for (let f = 0; f < FRAMES; f++) {
    const start = f * HOP - pad;
    for (let n = 0; n < N_FFT; n++) {
      fr[n] = samples[reflectIndex(start + n, CHUNK)] * WINDOW[n];
      fi[n] = 0;
    }
    fft4096(fr, fi, false);
    for (let b = 0; b < BINS; b++) {
      re[b * FRAMES + f] = fr[b];
      im[b * FRAMES + f] = fi[b];
    }
  }
  return { re, im };
}

/**
 * Inverse STFT: 1024-bin complex spectrum zero-padded to 2,049 bins,
 * overlap-add with window^2 normalization, center pad trimmed. No gain.
 * @returns {Float32Array} CHUNK samples
 */
function istftChunk(spec) {
  const size = BINS * FRAMES;
  if (!spec?.re || !spec?.im || spec.re.length < size || spec.im.length < size) {
    throw new Error(`[HTD11K] istftChunk needs re/im of ${size} values`);
  }
  const total = (FRAMES - 1) * HOP + N_FFT; // CHUNK + N_FFT
  const y = new Float64Array(total);
  const wsum = new Float64Array(total);
  const fr = new Float64Array(N_FFT);
  const fi = new Float64Array(N_FFT);
  for (let f = 0; f < FRAMES; f++) {
    fr.fill(0); fi.fill(0);
    for (let b = 0; b < BINS; b++) {
      fr[b] = spec.re[b * FRAMES + f];
      fi[b] = spec.im[b * FRAMES + f];
    }
    // Hermitian completion for bins 1025..4095 (bin 1024..2048 are zero-pad).
    for (let b = 1; b < BINS; b++) {
      fr[N_FFT - b] = fr[b];
      fi[N_FFT - b] = -fi[b];
    }
    fft4096(fr, fi, true);
    const off = f * HOP;
    for (let n = 0; n < N_FFT; n++) {
      y[off + n] += fr[n] * WINDOW[n];
      wsum[off + n] += WINDOW[n] * WINDOW[n];
    }
  }
  const out = new Float32Array(CHUNK);
  const pad = N_FFT >> 1;
  for (let i = 0; i < CHUNK; i++) {
    const w = wsum[pad + i];
    out[i] = w > 1e-10 ? y[pad + i] / w : 0;
  }
  return out;
}

/** Pack {left,right} bin-major spectra into tensor data [1,4,1024,336]. */
function packSpectrogram(left, right) {
  const size = BINS * FRAMES;
  const out = new Float32Array(4 * size);
  const chans = [left?.re, left?.im, right?.re, right?.im];
  for (let c = 0; c < 4; c++) {
    if (!chans[c] || chans[c].length < size) {
      throw new Error(`[HTD11K] pack: channel ${c} needs ${size} values`);
    }
    out.set(chans[c].subarray(0, size), c * size);
  }
  return out;
}

/** Unpack tensor data [1,4,1024,336] -> {left:{re,im}, right:{re,im}} (copies). */
function unpackSpectrogram(tensor) {
  const size = BINS * FRAMES;
  if (!tensor || tensor.length < 4 * size) {
    throw new Error(`[HTD11K] unpack: needs ${4 * size} values, got ${tensor?.length ?? 0}`);
  }
  const part = (c) => Float32Array.from(tensor.subarray(c * size, (c + 1) * size));
  return { left: { re: part(0), im: part(1) }, right: { re: part(2), im: part(3) } };
}

/**
 * Chunk plan. Default overlapSamples=0: the author instructs "Don't overlap
 * them" (model card); config.json recommended_overlap=1.0 is the HTDemucs
 * stride convention (full-chunk stride = no overlap), consistent with 0 here.
 * Optional overlap (multiple of hop recommended) crossfades chunk edges with
 * raised-cosine weights at linear extra inference cost; it is an A/B knob,
 * not the default, because the model was not evaluated overlapped.
 */
function chunkPlan(totalSamples, overlapSamples = 0) {
  const n = Math.max(0, Math.floor(totalSamples) || 0);
  const overlap = Math.max(0, Math.min(CHUNK - HOP, Math.floor(overlapSamples) || 0));
  const stride = CHUNK - overlap;
  const chunks = [];
  for (let start = 0; start < n; start += stride) {
    const length = Math.min(CHUNK, n - start);
    chunks.push({ start, length, pad: CHUNK - length, overlap });
    if (start + CHUNK >= n) break;
  }
  return chunks;
}

// ─── Resampling (fallback; production injects repo BandlimitedResampler) ────
// Kaiser windowed-sinc polyphase. In MLWorker, pass
//   resample: (s, from, to) => self.vipResampleMono(s, from, to)
// for parity with the shipped 110 dB Kaiser bank. This built-in (~80 dB)
// exists so the core is standalone-testable; it is not a linear interpolator.
const _banks = new Map();
function resampleBank(fromRate, toRate) {
  const key = `${fromRate}->${toRate}`;
  if (_banks.has(key)) return _banks.get(key);
  let a = fromRate, b = toRate;
  while (b) { [a, b] = [b, a % b]; }
  const up = toRate / a; // phases (147 for 48k->44.1k, 160 for 44.1k->48k)
  const ratio = toRate / fromRate;
  const cutoff = Math.min(1, ratio) * 0.95; // cycles per input sample, x2 below
  const radius = Math.ceil(16 / Math.min(1, ratio));
  const beta = 8.6;
  const i0 = (x) => { let s = 1, term = 1; for (let k = 1; k < 32; k++) { term *= (x * x) / (4 * k * k); s += term; } return s; };
  const denom = i0(beta);
  const phases = [];
  for (let p = 0; p < up; p++) {
    const frac = p / up;
    const taps = new Float64Array(2 * radius + 1);
    let sum = 0;
    for (let k = -radius; k <= radius; k++) {
      const x = k - frac; // distance from output instant, input samples
      const arg = Math.PI * cutoff * x;
      const sinc = Math.abs(arg) < 1e-9 ? 1 : Math.sin(arg) / arg;
      const u = x / radius;
      const win = Math.abs(u) >= 1 ? 0 : i0(beta * Math.sqrt(1 - u * u)) / denom;
      taps[k + radius] = cutoff * sinc * win;
      sum += taps[k + radius];
    }
    for (let k = 0; k < taps.length; k++) taps[k] /= sum; // unity DC per phase
    phases.push(taps);
  }
  const bank = { up, down: fromRate / a, radius, phases };
  _banks.set(key, bank);
  return bank;
}

function resampleMono(samples, fromRate, toRate) {
  const src = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  if (!src.length) return new Float32Array(0);
  if (fromRate === toRate) return new Float32Array(src);
  const bank = resampleBank(fromRate, toRate);
  const outLen = Math.max(1, Math.round(src.length * (toRate / fromRate)));
  const out = new Float32Array(outLen);
  const { up, down, radius, phases } = bank;
  for (let i = 0; i < outLen; i++) {
    const num = i * down;
    const base = Math.floor(num / up); // input sample at/before output instant
    const taps = phases[num - base * up];
    let acc = 0;
    const lo = Math.max(-radius, -base);
    const hi = Math.min(radius, src.length - 1 - base);
    for (let k = lo; k <= hi; k++) acc += src[base + k] * taps[k + radius];
    out[i] = acc;
  }
  return out;
}

// ─── Separation ──────────────────────────────────────────────────────────────
function assertFinite(arr, what) {
  for (let i = 0; i < arr.length; i++) {
    if (!Number.isFinite(arr[i])) throw new Error(`[HTD11K] non-finite ${what} at ${i}; refusing stem`);
  }
}

/**
 * Separate stereo PCM into vocals + instrumental with HTD_11k.
 * @param {object} opts
 * @param {Float32Array[]} opts.channelData exactly the mix; >=2 channels required
 * @param {number} opts.sampleRate input rate (pipeline canonical: 48000)
 * @param {(packed: Float32Array) => Promise<Float32Array>} opts.runChunk
 *        one session.run: packed [1,4,1024,336] data in, same-shape data out
 * @param {(fraction: number, info: object) => void} [opts.onProgress]
 * @param {() => void} [opts.checkCancelled] throws to abort between chunks
 * @param {number} [opts.overlapSamples] default 0 (author policy, see chunkPlan)
 * @param {(s: Float32Array, from: number, to: number) => Float32Array} [opts.resample]
 * @returns {Promise<{vocals: Float32Array[], instrumental: Float32Array[],
 *   sampleRate: number, chunks: number, overlapSamples: number}>}
 *   Stems are at the INPUT sample rate and length; vocals+instrumental == mix
 *   exactly (instrumental is the residual at input rate, so >22.05 kHz content
 *   of a 48 kHz mix is preserved in the instrumental, not lost to resampling).
 */
async function separateHtd11k(opts) {
  const { channelData, sampleRate, runChunk, onProgress, checkCancelled } = opts || {};
  if (!Array.isArray(channelData) || channelData.length < 2) {
    const err = new Error('[HTD11K] mono refused: HTD_11k can erase mono speech; route mono to BSRNN/DSP');
    err.code = 'HTD_MONO_REFUSED';
    throw err;
  }
  if (typeof runChunk !== 'function') throw new Error('[HTD11K] runChunk callback required');
  if (!(sampleRate > 0)) throw new Error('[HTD11K] sampleRate required');
  const resample = typeof opts.resample === 'function' ? opts.resample : resampleMono;
  const overlap = Math.max(0, Math.floor(opts.overlapSamples) || 0);

  const inLen = channelData[0].length;
  if (channelData[1].length !== inLen) throw new Error('[HTD11K] channel length mismatch');
  if (inLen === 0) {
    return { vocals: [new Float32Array(0), new Float32Array(0)],
      instrumental: [new Float32Array(0), new Float32Array(0)],
      sampleRate, chunks: 0, overlapSamples: overlap };
  }

  const mix44 = [0, 1].map((c) => resample(channelData[c], sampleRate, HTD11K_CORE.sampleRate));
  const n44 = Math.min(mix44[0].length, mix44[1].length);
  const plan = chunkPlan(n44, overlap);
  const voc44 = [new Float64Array(n44), new Float64Array(n44)];
  const weight = new Float64Array(n44);

  for (let ci = 0; ci < plan.length; ci++) {
    checkCancelled?.();
    const { start, length } = plan[ci];
    const chunkPcm = [0, 1].map((c) => {
      const buf = new Float32Array(CHUNK);
      buf.set(mix44[c].subarray(start, start + length));
      return buf;
    });
    const packed = packSpectrogram(stftChunk(chunkPcm[0]), stftChunk(chunkPcm[1]));
    const outTensor = await runChunk(packed);
    checkCancelled?.();
    assertFinite(outTensor, 'model output');
    const spec = unpackSpectrogram(outTensor);
    const vocChunk = [istftChunk(spec.left), istftChunk(spec.right)];
    for (let i = 0; i < length; i++) {
      // Raised-cosine crossfade only inside an actual overlap region.
      let w = 1;
      if (overlap > 0) {
        if (ci > 0 && i < overlap) w = Math.min(w, 0.5 - 0.5 * Math.cos((Math.PI * i) / overlap));
        if (ci < plan.length - 1 && i >= length - overlap && start + length < n44) {
          w = Math.min(w, 0.5 + 0.5 * Math.cos((Math.PI * (i - (length - overlap))) / overlap));
        }
      }
      voc44[0][start + i] += vocChunk[0][i] * w;
      voc44[1][start + i] += vocChunk[1][i] * w;
      weight[start + i] += w;
    }
    onProgress?.((ci + 1) / plan.length, { chunk: ci + 1, chunks: plan.length });
  }

  const vocals = [0, 1].map((c) => {
    const v44 = new Float32Array(n44);
    for (let i = 0; i < n44; i++) v44[i] = weight[i] > 1e-9 ? voc44[c][i] / weight[i] : 0;
    const back = resample(v44, HTD11K_CORE.sampleRate, sampleRate);
    const fixed = new Float32Array(inLen);
    fixed.set(back.subarray(0, Math.min(back.length, inLen)));
    assertFinite(fixed, 'vocals stem');
    return fixed;
  });
  const instrumental = [0, 1].map((c) => {
    const inst = new Float32Array(inLen);
    for (let i = 0; i < inLen; i++) inst[i] = channelData[c][i] - vocals[c][i];
    return inst;
  });
  return { vocals, instrumental, sampleRate, chunks: plan.length, overlapSamples: overlap };
}



scope.vipHtd11k={separateHtd11k,HTD11K_CORE};
})(typeof self!=='undefined'?self:globalThis);
