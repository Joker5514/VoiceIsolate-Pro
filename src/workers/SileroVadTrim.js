// GENERATED classic-worker wrapper from src/core/SileroVadTrim.js — do not hand-edit DSP here.
'use strict';
(function(scope){
/**
 * SileroVadTrim.js — low-threshold speech segment detection + silence trim
 * for VoiceIsolate-Pro, built on the already-vendored Silero VAD v5 ONNX.
 *
 * Vendored model contract (verified 2026-12-22 against
 * public/app/models/silero_vad.onnx, 2,327,524 bytes,
 * sha256 1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3;
 * byte-identical copy at public/models/silero-vad.onnx):
 *   inputs : input float32 [1, 576]  (64 samples of previous-chunk context
 *            prepended to 512 new samples @ 16 kHz — the official
 *            OnnxWrapper contract; feeding bare [1,512] as
 *            public/app/ml-worker.js runSileroVAD does returns near-zero
 *            probabilities on clear speech, per the note in
 *            public/app/speaker-diarizer.js)
 *            state float32 [2, 1, 128]  (recurrent state, carried)
 *            sr    int64   []           (scalar 16000)
 *   outputs: output float32 [1, 1]   (speech probability for the chunk)
 *            stateN float32 [2, 1, 128]
 *
 * This module has zero dependencies. `ort` (onnxruntime-web, already
 * vendored at public/lib/ort.min.js) is injected by the caller so the
 * pure segment/trim logic is unit-testable in Node.
 *
 * Why low threshold: the default Silero operating point (0.5) is tuned
 * for normal-volume speech. Whispered / residual-branch speech (what a
 * separator dumped into the instrumental) scores far lower. For ASR
 * chunking, a false-positive segment costs one short decode; a
 * false-negative segment loses words forever. Defaults here therefore
 * trigger at 0.20 and release at 0.10. Callers that want the stock
 * behaviour pass { threshold: 0.5 }.
 *
 * License: Silero VAD is MIT (snakers4/silero-vad). This file is
 * first-party VoiceIsolate-Pro code.
 */

const SILERO_SR = 16000;
const SILERO_CHUNK = 512; // 32 ms @ 16 kHz
const SILERO_CONTEXT = 64;
const SILERO_MODEL = Object.freeze({
  modelId: 'vad',
  filename: 'silero_vad.onnx',
  url: '/app/models/silero_vad.onnx', // same-origin; CSP connect-src 'self'
  sizeBytes: 2327524,
  sha256: '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3',
  license: 'MIT',
  sourceUrl: 'https://github.com/snakers4/silero-vad',
});

const VAD_DEFAULTS = Object.freeze({
  threshold: 0.2, // trigger (stock Silero: 0.5)
  negThreshold: null, // default: max(threshold - 0.1, 0.01)
  minSpeechMs: 90, // stock: 250 — short whispered words must survive
  minSilenceMs: 300, // gap that ends a segment (stock: 100)
  speechPadMs: 160, // context kept around speech for ASR (stock: 30)
  mergeGapMs: 400, // merge segments closer than this after padding
});

/**
 * Resample mono PCM to 16 kHz. Downsampling uses a box-average
 * anti-alias filter over each output sample's input span (adequate for
 * VAD/ASR front-ends; NOT a mastering-grade resampler — do not use for
 * exported audio). Upsampling is linear.
 */
function resampleTo16k(pcm, sampleRate) {
  if (!pcm || pcm.length === 0) return new Float32Array(0);
  if (sampleRate === SILERO_SR) return pcm instanceof Float32Array ? pcm : Float32Array.from(pcm);
  const ratio = sampleRate / SILERO_SR;
  const outLen = Math.max(1, Math.floor(pcm.length / ratio));
  const out = new Float32Array(outLen);
  if (ratio > 1) {
    for (let i = 0; i < outLen; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(pcm.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += pcm[j];
      out[i] = sum / (end - start);
    }
  } else {
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const j = Math.floor(pos);
      const frac = pos - j;
      const a = pcm[j];
      const b = j + 1 < pcm.length ? pcm[j + 1] : a;
      out[i] = a + (b - a) * frac;
    }
  }
  return out;
}

/**
 * Per-chunk speech probabilities -> speech segments.
 * Port of silero-vad get_speech_timestamps state machine, generalized
 * with a low-threshold operating point and post-merge.
 *
 * @param {ArrayLike<number>} probs one probability per 512-sample chunk
 * @param {object} [opts] see VAD_DEFAULTS, plus totalSamples (16 kHz)
 * @returns {{startSample:number,endSample:number,startSec:number,endSec:number,peakProb:number,meanProb:number}[]}
 *          sample offsets are at 16 kHz
 */
function probsToSegments(probs, opts = {}) {
  const o = { ...VAD_DEFAULTS, ...opts };
  const neg = o.negThreshold ?? Math.max(o.threshold - 0.1, 0.01);
  const ms = SILERO_SR / 1000;
  const minSpeech = o.minSpeechMs * ms;
  const minSilence = o.minSilenceMs * ms;
  const pad = Math.round(o.speechPadMs * ms);
  const total = o.totalSamples ?? probs.length * SILERO_CHUNK;

  const raw = [];
  let triggered = false;
  let tempEnd = 0;
  let cur = null;
  for (let i = 0; i < probs.length; i++) {
    const p = probs[i];
    const s = i * SILERO_CHUNK;
    if (p >= o.threshold && tempEnd) tempEnd = 0;
    if (p >= o.threshold && !triggered) {
      triggered = true;
      cur = { startSample: s, endSample: 0 };
      continue;
    }
    if (p < neg && triggered) {
      if (!tempEnd) tempEnd = s;
      if (s - tempEnd < minSilence) continue;
      cur.endSample = tempEnd;
      if (cur.endSample - cur.startSample > minSpeech) raw.push(cur);
      cur = null;
      tempEnd = 0;
      triggered = false;
    }
  }
  if (cur && total - cur.startSample > minSpeech) {
    cur.endSample = total;
    raw.push(cur);
  }

  // Pad, splitting the pad across neighbours when the gap is small
  // (same rule as upstream get_speech_timestamps).
  for (let i = 0; i < raw.length; i++) {
    const sp = raw[i];
    if (i === 0) sp.startSample = Math.max(0, sp.startSample - pad);
    if (i !== raw.length - 1) {
      const nx = raw[i + 1];
      const gap = nx.startSample - sp.endSample;
      if (gap < 2 * pad) {
        sp.endSample += Math.floor(gap / 2);
        nx.startSample = Math.max(0, nx.startSample - Math.floor(gap / 2));
      } else {
        sp.endSample = Math.min(total, sp.endSample + pad);
        nx.startSample = Math.max(0, nx.startSample - pad);
      }
    } else {
      sp.endSample = Math.min(total, sp.endSample + pad);
    }
  }

  const merged = mergeSegments(raw, Math.round(o.mergeGapMs * ms), total);
  return merged.map((seg) => annotateSegment(seg, probs));
}

function annotateSegment(seg, probs) {
  const a = Math.max(0, Math.floor(seg.startSample / SILERO_CHUNK));
  const b = Math.min(probs.length, Math.ceil(seg.endSample / SILERO_CHUNK));
  let peak = 0;
  let sum = 0;
  for (let i = a; i < b; i++) {
    if (probs[i] > peak) peak = probs[i];
    sum += probs[i];
  }
  return {
    ...seg,
    startSec: seg.startSample / SILERO_SR,
    endSec: seg.endSample / SILERO_SR,
    peakProb: peak,
    meanProb: b > a ? sum / (b - a) : 0,
  };
}

/** Merge overlapping / near segments. Input need not be sorted. */
function mergeSegments(segments, mergeGapSamples = 0, totalSamples = Infinity) {
  const sorted = [...segments]
    .filter((s) => s && s.endSample > s.startSample)
    .sort((a, b) => a.startSample - b.startSample);
  const out = [];
  for (const seg of sorted) {
    const startSample = Math.max(0, Math.round(seg.startSample));
    const endSample = Math.min(totalSamples, Math.round(seg.endSample));
    if (endSample <= startSample) continue;
    const last = out[out.length - 1];
    if (last && startSample - last.endSample <= mergeGapSamples) {
      last.endSample = Math.max(last.endSample, endSample);
    } else {
      out.push({ startSample, endSample });
    }
  }
  return out;
}

/**
 * Union of segment lists from two branches (vocals + residual), keeping
 * provenance. Overlapping segments fuse; `sources` records which
 * branch(es) contributed so ASR can prefer the vocals copy and only
 * fall back to residual audio where vocals had nothing.
 */
function unionBranchSegments(branchSegments, mergeGapSamples = 0) {
  const tagged = [];
  for (const [source, segs] of Object.entries(branchSegments)) {
    for (const s of segs || []) tagged.push({ ...s, sources: [source] });
  }
  tagged.sort((a, b) => a.startSample - b.startSample);
  const out = [];
  for (const seg of tagged) {
    const last = out[out.length - 1];
    if (last && seg.startSample - last.endSample <= mergeGapSamples) {
      last.endSample = Math.max(last.endSample, seg.endSample);
      for (const src of seg.sources) if (!last.sources.includes(src)) last.sources.push(src);
      last.peakProb = Math.max(last.peakProb ?? 0, seg.peakProb ?? 0);
    } else {
      out.push({
        startSample: seg.startSample,
        endSample: seg.endSample,
        startSec: seg.startSample / SILERO_SR,
        endSec: seg.endSample / SILERO_SR,
        peakProb: seg.peakProb ?? 0,
        meanProb: seg.meanProb ?? 0,
        sources: [...seg.sources],
      });
    }
  }
  for (const seg of out) {
    seg.startSec = seg.startSample / SILERO_SR;
    seg.endSec = seg.endSample / SILERO_SR;
  }
  return out;
}

/**
 * Concatenate only the speech segments (silence removed), with short
 * crossfades at the joins so ASR / export does not click. Returns a
 * time map so any offset in the trimmed audio maps back to the
 * original timeline — required for honest transcript timestamps.
 *
 * @param {Float32Array} pcm16k mono @ 16 kHz
 * @param {{startSample:number,endSample:number}[]} segments @ 16 kHz
 * @param {object} [opts] crossfadeMs (default 8), keepGapMs of silence
 *        inserted between segments (default 120 — gives ASR a breath
 *        boundary without wasting decode on long silence)
 */
function trimSilence(pcm16k, segments, opts = {}) {
  const crossfade = Math.round(((opts.crossfadeMs ?? 8) * SILERO_SR) / 1000);
  const keepGap = Math.round(((opts.keepGapMs ?? 120) * SILERO_SR) / 1000);
  const segs = mergeSegments(segments, 0, pcm16k.length);
  if (segs.length === 0) {
    return { audio: new Float32Array(0), map: [], speechSec: 0, removedSec: pcm16k.length / SILERO_SR };
  }
  let total = 0;
  for (let i = 0; i < segs.length; i++) {
    total += segs[i].endSample - segs[i].startSample;
    if (i > 0) total += keepGap;
  }
  const audio = new Float32Array(total);
  const map = [];
  let pos = 0;
  for (let i = 0; i < segs.length; i++) {
    if (i > 0) pos += keepGap; // zeros already
    const seg = segs[i];
    const len = seg.endSample - seg.startSample;
    audio.set(pcm16k.subarray(seg.startSample, seg.endSample), pos);
    // Fade the first/last `crossfade` samples of each piece toward zero
    // so joins into the inserted silence do not click.
    const fade = Math.min(crossfade, Math.floor(len / 2));
    for (let k = 0; k < fade; k++) {
      const g = k / fade;
      audio[pos + k] *= g;
      audio[pos + len - 1 - k] *= g;
    }
    map.push({
      outStartSample: pos,
      outEndSample: pos + len,
      inStartSample: seg.startSample,
      inEndSample: seg.endSample,
    });
    pos += len;
  }
  const speechSamples = segs.reduce((n, s) => n + (s.endSample - s.startSample), 0);
  return {
    audio,
    map,
    speechSec: speechSamples / SILERO_SR,
    removedSec: Math.max(0, (pcm16k.length - speechSamples) / SILERO_SR),
  };
}

/** Map a trimmed-audio sample offset back to original-timeline seconds. */
function trimmedOffsetToOriginalSec(map, outSample) {
  if (!map || map.length === 0) return null;
  for (const m of map) {
    if (outSample < m.outStartSample) return m.inStartSample / SILERO_SR;
    if (outSample <= m.outEndSample) {
      return (m.inStartSample + (outSample - m.outStartSample)) / SILERO_SR;
    }
  }
  return map[map.length - 1].inEndSample / SILERO_SR;
}

/**
 * Energy-only fallback probabilities (per 512-sample chunk) for when the
 * ONNX session is unavailable. Honest degradation: callers must surface
 * `source: 'energy-fallback'` — this is not Silero and will fire on
 * music/noise. RMS is mapped through a soft knee around -45 dBFS.
 */
function energyFallbackProbs(pcm16k) {
  const n = Math.ceil(pcm16k.length / SILERO_CHUNK);
  const probs = new Float32Array(n);
  for (let c = 0; c < n; c++) {
    const start = c * SILERO_CHUNK;
    const end = Math.min(pcm16k.length, start + SILERO_CHUNK);
    let sum = 0;
    for (let i = start; i < end; i++) sum += pcm16k[i] * pcm16k[i];
    const rms = Math.sqrt(sum / Math.max(1, end - start));
    const db = 20 * Math.log10(rms + 1e-9);
    probs[c] = Math.min(1, Math.max(0, (db + 55) / 25)); // -55dB->0, -30dB->1
  }
  return probs;
}

/**
 * Run the vendored Silero model over mono PCM at any sample rate.
 *
 * @param {object} args
 * @param {object} args.ort onnxruntime-web namespace (injected)
 * @param {object} [args.session] pre-created InferenceSession; or
 * @param {string|ArrayBuffer} [args.model] URL (same-origin) or bytes
 * @param {Float32Array} args.pcm mono PCM
 * @param {number} args.sampleRate
 * @param {object} [args.vad] VAD_DEFAULTS overrides
 * @param {(done:number,total:number)=>void} [args.onProgress]
 * @param {()=>boolean} [args.isCancelled]
 * @returns {Promise<{segments:object[], probs:Float32Array, pcm16k:Float32Array,
 *          source:'silero'|'energy-fallback', durationSec:number}>}
 * Never throws for a missing model: falls back to energy VAD and says so.
 */
async function detectSpeechSegments({ ort, session, model, pcm, sampleRate, vad, onProgress, isCancelled } = {}) {
  const pcm16k = resampleTo16k(pcm, sampleRate || SILERO_SR);
  let probs = null;
  let source = 'silero';
  try {
    if (!ort || !ort.Tensor) throw new Error('onnxruntime-web (ort) not provided');
    // Bounded create: on timeout the catch below takes the honest
    // energy-VAD fallback instead of pending forever.
    const sess = session || (await Promise.race([
      ort.InferenceSession.create(model || SILERO_MODEL.url, {
        executionProviders: ['wasm'],
        graphOptimizationLevel: 'all',
      }),
      new Promise((_, reject) => {
        setTimeout(() => {
          const err = new Error('[SileroVadTrim] InferenceSession.create timed out after 90000ms');
          err.code = 'VIP_TIMEOUT';
          reject(err);
        }, 90000);
      }),
    ]));
    probs = await runSileroProbs(ort, sess, pcm16k, { onProgress, isCancelled });
  } catch (err) {
    if (err && err.code === 'CANCELLED') throw err;
    source = 'energy-fallback';
    probs = energyFallbackProbs(pcm16k);
  }
  const segments = probsToSegments(probs, { ...(vad || {}), totalSamples: pcm16k.length });
  return { segments, probs, pcm16k, source, durationSec: pcm16k.length / SILERO_SR };
}

/** Raw per-chunk Silero probabilities with the correct [1,576] contract. */
async function runSileroProbs(ort, session, pcm16k, { onProgress, isCancelled } = {}) {
  const nChunks = Math.ceil(pcm16k.length / SILERO_CHUNK);
  const probs = new Float32Array(nChunks);
  let state = new Float32Array(2 * 1 * 128);
  const context = new Float32Array(SILERO_CONTEXT);
  const srTensor = new ort.Tensor('int64', BigInt64Array.from([BigInt(SILERO_SR)]), []);
  const input = new Float32Array(SILERO_CONTEXT + SILERO_CHUNK);
  for (let c = 0; c < nChunks; c++) {
    if (isCancelled && (c & 63) === 0 && isCancelled()) {
      const e = new Error('VAD cancelled');
      e.code = 'CANCELLED';
      throw e;
    }
    input.set(context, 0);
    input.fill(0, SILERO_CONTEXT);
    const start = c * SILERO_CHUNK;
    const end = Math.min(pcm16k.length, start + SILERO_CHUNK);
    input.set(pcm16k.subarray(start, end), SILERO_CONTEXT);
    const result = await session.run({
      input: new ort.Tensor('float32', input.slice(), [1, SILERO_CONTEXT + SILERO_CHUNK]),
      state: new ort.Tensor('float32', state, [2, 1, 128]),
      sr: srTensor,
    });
    if (result.stateN && result.stateN.data) state = new Float32Array(result.stateN.data);
    context.set(input.subarray(input.length - SILERO_CONTEXT));
    probs[c] = Number(result.output.data[0]);
    if (onProgress && (c & 127) === 0) onProgress(c, nChunks);
    // Yield periodically so a long file does not starve the worker loop.
    if ((c & 255) === 255) await new Promise((r) => setTimeout(r, 0));
  }
  if (onProgress) onProgress(nChunks, nChunks);
  return probs;
}

scope.vipSileroVad={detectSpeechSegments,runSileroProbs,probsToSegments,trimSilence,unionBranchSegments};
})(typeof self!=='undefined'?self:globalThis);
