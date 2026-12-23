'use strict';
/**
 * HTD_11k (KTibow/Dichroic, MIT) — OPT-IN vocal separator prototype adapter.
 *
 * Evaluation (2026-12-22, model card https://huggingface.co/KTibow/HTD_11k):
 * - model_fp16.onnx 33 MB (fp16 weights, fp32 I/O) — 8.5x the shipped
 *   bsrnn_vocals.onnx (3.9 MB). Vendored same-origin 2026-12-22 (Randy approved), never default-on. Lazy
 *   asset only (repo policy: no browser runtime fallback URLs; see
 *   docs/guides/MODEL_DELIVERY.md), so it must be hosted at HTD11K.url and
 *   hash-pinned before any session is created. sha256 is null until the exact
 *   file is vendored and measured — do not invent one.
 * - Claims (author-measured, Vega 8 iGPU WebGPU): 8.3x HTDemucs speed,
 *   vocal SDR 8.89 dB vs HTDemucs 9.22 dB, 3.5-min song in ~7 s.
 *   Distilled from UVR-MDX-NET Voc_FT; no waveform half; stops at 11 kHz
 *   (treble above stays in the instrumental = mix - vocals).
 * - Contract: 44.1 kHz STEREO, non-overlapping 343,040-sample (7.8 s) chunks;
 *   STFT n_fft=4096 hop=1024 periodic Hann center=True, lowest 1024 bins;
 *   tensor [1,4,1024,336] = [L re, L im, R re, R im]; output same shape,
 *   zero-pad to 2049 bins, iSTFT no gain.
 * - Gap vs current pipeline: shipped chain is 48 kHz spectral-mask
 *   (bsrnn_vocals [batch,2049] magnitude -> mask). HTD_11k needs resample
 *   48k->44.1k, stereo preservation, complex-STFT pack/unpack (below), and a
 *   worker session with webgpu->wasm fallback. Mono sources duplicate to L/R
 *   and lose the stereo cue the model was trained with — expect less gain
 *   on mono voice recordings than on music; A/B must prove it (docs/HTD11K_EVAL.md).
 */
export const HTD11K = Object.freeze({
  id: 'htd_11k',
  name: 'HTD_11k vocal separator (Dichroic)',
  task: 'vocal-separation',
  file: 'htd_11k_fp16.onnx',
  url: '/app/models/htd_11k_fp16.onnx', // lazy same-origin, vendored 2026-12-22
  sizeBytes: 32603672, // exact, measured 2026-12-22 swarm lane
  sha256: 'dc60fc212d2ccc0d086113f8daaa306c726816d7c41f8c95eb15c130dfecabd4',
  shipped: true, // lazy-optin: vendored same-origin, never default-on
  delivery: 'lazy-optin',
  quantization: 'fp16-weights-fp32-io',
  license: 'MIT',
  source: 'https://huggingface.co/KTibow/HTD_11k',
  sampleRate: 44100,
  channels: 2,
  chunkSamples: 343040,
  fftSize: 4096,
  hopSize: 1024,
  bins: 1024,
  frames: 336,
  optInKey: 'vip-htd11k-separation',
  defaultEnabled: false,
});

export function htd11kEnabled(env = globalThis) {
  if (env.VIP_HTD11K_SEPARATION === true) return true;
  try { return env.localStorage?.getItem?.(HTD11K.optInKey) === '1'; } catch { return false; }
}

/** Non-overlapping chunk plan; last chunk zero-padded to chunkSamples. */
export function htd11kChunkPlan(totalSamples) {
  const n = Math.max(0, Math.floor(totalSamples) || 0);
  const chunks = [];
  for (let start = 0; start < n; start += HTD11K.chunkSamples) {
    const length = Math.min(HTD11K.chunkSamples, n - start);
    chunks.push({ start, length, pad: HTD11K.chunkSamples - length });
  }
  return chunks;
}

/**
 * Pack per-channel complex STFT (lowest `bins` bins, `frames` frames) into
 * the model tensor layout [1,4,bins,frames]: [L re, L im, R re, R im].
 * Each input is {re, im} Float32Array of bins*frames, bin-major (bin*frames+f)
 * or frame-major when frameMajor=true. Mono: pass right=null to duplicate left.
 */
export function htd11kPackSpectrogram(left, right, { frameMajor = false } = {}) {
  const { bins, frames } = HTD11K;
  const size = bins * frames;
  const out = new Float32Array(4 * size);
  const chans = [left?.re, left?.im, (right ?? left)?.re, (right ?? left)?.im];
  for (let c = 0; c < 4; c++) {
    const src = chans[c];
    if (!src || src.length < size) throw new Error(`HTD_11k pack: channel ${c} needs ${size} values`);
    if (!frameMajor) { out.set(src.subarray(0, size), c * size); continue; }
    for (let b = 0; b < bins; b++) for (let f = 0; f < frames; f++) {
      out[c * size + b * frames + f] = src[f * bins + b];
    }
  }
  return out;
}

/** Inverse of pack: tensor [1,4,bins,frames] -> {left:{re,im}, right:{re,im}}. */
export function htd11kUnpackSpectrogram(tensor) {
  const { bins, frames } = HTD11K;
  const size = bins * frames;
  if (!tensor || tensor.length < 4 * size) throw new Error(`HTD_11k unpack: needs ${4 * size} values`);
  const part = (c) => Float32Array.from(tensor.subarray(c * size, (c + 1) * size));
  return { left: { re: part(0), im: part(1) }, right: { re: part(2), im: part(3) } };
}

export default HTD11K;
