'use strict';
/**
 * HTD_11k_Fast (KTibow/Dichroic, MIT) — OPT-IN vocal separator prototype adapter.
 *
 * Staged 2026-12-23 replacing HTD_11k behind the same opt-in (model card
 *   https://huggingface.co/KTibow/HTD_11k_Fast, rev
 *   19eb58484e36a2eb838a755381b35f398ff95f7b, MIT):
 * - model_fp16.onnx 25,962,411 B (fp16 weights, fp32 I/O), -20.4% vs the
 *   previous 32,603,672 B HTD_11k file, identical [1,4,1024,336] contract.
 *   Vendored same-origin at HTD11K.url (docs/guides/MODEL_DELIVERY.md),
 *   hash-pinned, never default-on, WebGPU-only in MLWorker with loud
 *   BSRNN fallback; mono never routes here.
 * - Claims (author-measured, Vega 8 iGPU WebGPU): 9.6x HTDemucs speed,
 *   vocal SDR 8.74 dB vs HTDemucs 9.22 dB, 3.5-min song in ~7 s.
 *   Distilled from UVR-MDX-NET Voc_FT; no waveform half; stops at 11 kHz
 *   (treble above stays in the instrumental = mix - vocals).
 * - Contract: 44.1 kHz STEREO, non-overlapping 343,040-sample (7.8 s) chunks;
 *   STFT n_fft=4096 hop=1024 periodic Hann center=True, lowest 1024 bins;
 *   tensor [1,4,1024,336] = [L re, L im, R re, R im]; output same shape,
 *   zero-pad to 2049 bins, iSTFT no gain.
 * - Gap vs current pipeline: shipped chain is 48 kHz spectral-mask
 *   (bsrnn_vocals [batch,2049] magnitude -> mask). HTD_11k needs resample
 *   48k->44.1k, stereo preservation, complex-STFT pack/unpack (below), and a
 *   worker session (WebGPU only; WASM gets the loud BSRNN fallback).
 *   Mono never routes here (HTD can erase mono speech).
 */
export const HTD11K = Object.freeze({
  id: 'htd_11k',
  name: 'HTD_11k_Fast vocal separator (Dichroic)',
  task: 'vocal-separation',
  file: 'htd_11k_fp16.onnx',
  url: '/app/models/htd_11k_fp16.onnx', // lazy same-origin, Fast bytes vendored 2026-12-23
  sizeBytes: 25962411, // exact, verified from HF bytes 2026-12-23
  sha256: '9e679e5b752f111ccb65410568702a594636b29575283d1d3bae9888abfa9902',
  shipped: true, // lazy-optin: vendored same-origin, never default-on
  delivery: 'lazy-optin',
  quantization: 'fp16-weights-fp32-io',
  license: 'MIT',
  source: 'https://huggingface.co/KTibow/HTD_11k_Fast',
  sourceRevision: '19eb58484e36a2eb838a755381b35f398ff95f7b',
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
