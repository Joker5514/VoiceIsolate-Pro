// GENERATED classic-worker wrapper from src/core/GtcrnEnhancer.js — do not hand-edit DSP here.
'use strict';
(function(scope){
/**
 * GtcrnEnhancer.js — GTCRN streaming speech-enhancement post-pass (ESM).
 *
 * Model: gtcrn_simple.onnx from the official GTCRN repo (MIT, Rong Xiaobin),
 *   https://github.com/Xiaobin-Rong/gtcrn  (stream/onnx_models/gtcrn_simple.onnx)
 *   535,190 bytes, sha256 b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87
 *   Exported in stream/gtcrn_stream.py from model_trained_on_dns3.tar (DNS3 weights).
 *   ICASSP 2024: "GTCRN: A Speech Enhancement Model Requiring Ultralow
 *   Computational Resources" (48.2K params incl. ERB, 33 MMACs/s).
 *
 * I/O contract (verified against the graph + upstream stream/gtcrn_stream.py):
 *   16 kHz mono. STFT: n_fft=512, hop=256, sqrt(periodic Hann), center reflect
 *   padding (torch.stft defaults), unnormalized spectrum.
 *   Per frame (T=1, fixed):  mix [1,257,1,2] (real,imag per bin)
 *     + conv_cache [2,1,16,16,33] + tra_cache [2,3,1,1,16]
 *     + inter_cache [2,1,33,16]   (all zero-initialised, threaded frame to frame)
 *     -> enh [1,257,1,2] + conv_cache_out / tra_cache_out / inter_cache_out.
 *   The graph predicts a complex ratio mask internally and returns the enhanced
 *   spectrum directly; iSTFT is overlap-add with the same sqrt-Hann window.
 *
 * Cascade role: run AFTER BSRNN vocal extraction (BSRNN -> GTCRN). GTCRN is a
 * 16 kHz model, so 48 kHz stems are resampled down, enhanced, resampled back.
 * Content above 8 kHz cannot be enhanced by the model; by default the >8 kHz
 * residual of the input stem is added back (hfMode:'residual') so BSRNN's
 * sibilance/air is not discarded. Use hfMode:'discard' for a strictly
 * band-limited output.
 *
 * The ONNX runtime is INJECTED (no import of onnxruntime-web here) so this
 * module works in the MLWorker classic-worker bundle (global `ort` from
 * importScripts('/lib/ort.min.js')), in ESM hosts, and under Node tests with
 * a fake. Session creation / hash verification / IndexedDB caching stay with
 * the host (MLWorker fetchModelBytes + createSessionFromBytes); this module
 * only needs a ready session. `GtcrnEnhancer.fromBytes()` is a convenience
 * for hosts that do not have that machinery.
 *
 * Honest fallback: enhance() never silently pretends. On any failure it
 * either throws (fallback:'throw') or returns an untouched copy of the input
 * after calling onFallback(error) and console.warn (fallback:'passthrough',
 * the default — a post-pass must not lose the BSRNN stem). Use
 * enhanceWithReport() to get { samples, applied, reason } programmatically.
 */

const GTCRN = Object.freeze({
  sampleRate: 16000,
  nFft: 512,
  hop: 256,
  bins: 257,
  modelFile: 'gtcrn_simple.onnx',
  modelBytes: 535190,
  modelSha256: 'b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87',
  license: 'MIT',
  cacheShapes: Object.freeze({
    conv_cache: Object.freeze([2, 1, 16, 16, 33]),
    tra_cache: Object.freeze([2, 3, 1, 1, 16]),
    inter_cache: Object.freeze([2, 1, 33, 16]),
  }),
});

const { nFft: N_FFT, hop: HOP, bins: BINS } = GTCRN;

/**
 * Cascade defaults (Dec 26 sound-truth fix). The cascade used to construct
 * the enhancer with no mix/targetRms: full-wet (mix 1) DNS3 inference on an
 * unnormalized stem, so a -41 dBFS faint-speech stem was fed far below the
 * model's training level and faint frames were suppressed as noise.
 * mix <= 0.65 keeps a dry anchor; targetRms 0.1 (-20 dBFS) normalizes the
 * 16 kHz input level before inference and restores it after. The retention
 * guard (cascadeRetentionPct) rejects cascade output that destroys
 * pre-cascade speech frames; the caller then keeps the BSRNN stem.
 */
const GTCRN_CASCADE_DEFAULTS = Object.freeze({
  mix: 0.65,
  targetRms: 0.1,
  retentionThresholdPct: 70,
  retentionFloorPct: 55,
  retentionFullPct: 85,
  attenLimDb: 15,
  // Unknown retention (null: no speech-like frames to judge) must not fail
  // open to full cascade on a non-silent stem (Dec 28 audit) — blend half.
  unknownRetentionBlendWeight: 0.5,
});

/**
 * Smooth wet/dry blend weight in [0, 1] for the GTCRN cascade retention guard.
 * Replaces a hard binary cutoff at 70% with a C1-smooth Hermite ramp:
 *   retentionPct <= floorPct  -> 0 (full BSRNN passthrough)
 *   retentionPct >= fullPct   -> 1 (full cascade output)
 *   in between                -> smoothstep(t) wet blend with BSRNN dry anchor.
 */
function computeCascadeBlendWeight(retentionPct, opts = {}) {
  const floorPct = Number.isFinite(opts.floorPct) ? opts.floorPct : GTCRN_CASCADE_DEFAULTS.retentionFloorPct;
  const fullPct = Number.isFinite(opts.fullPct) ? opts.fullPct : GTCRN_CASCADE_DEFAULTS.retentionFullPct;
  if (!Number.isFinite(retentionPct)) {
    // Null/non-finite retention = guard could not judge (e.g. faint speech
    // buried in continuous vehicle noise never cleared the speech-frame
    // threshold). Gentler default, never full-wet fail-open.
    const unknown = Number.isFinite(opts.unknownBlendWeight)
      ? opts.unknownBlendWeight
      : GTCRN_CASCADE_DEFAULTS.unknownRetentionBlendWeight;
    return Math.min(1, Math.max(0, unknown));
  }
  if (retentionPct <= floorPct) return 0;
  if (retentionPct >= fullPct || fullPct <= floorPct) return 1;
  const t = (retentionPct - floorPct) / (fullPct - floorPct);
  return t * t * (3 - 2 * t);
}

/**
 * Presence retention of pre-cascade speech frames after the cascade.
 * Speech frames are defined from the PRE-cascade stem (quietest-30% gap,
 * +6 dB margin — same basis as SessionStats), each scoring
 * ((Epost/Epre)/qRef)^0.25 capped at 1 with qRef the 75th percentile ratio.
 * Uniform level change within -6 dB scores ~100; faint frames removed
 * while loud frames survive drag the score down, as does uniform loss
 * beyond the -6 dB absolute floor. Faint-band frames (gap..gap+6 dB) count
 * at half weight. Returns null when there is no speech-like frame to
 * judge (caller then blends at unknownRetentionBlendWeight, not full wet).
 */
function cascadeRetentionPct(pre, post, sampleRate = 48000) {
  const F = Math.max(32, Math.round((sampleRate || 48000) * 0.05));
  const frames = Math.floor(Math.min(pre.length, post.length) / F);
  if (frames < 4) return null;
  const Epre = new Float64Array(frames);
  const Epost = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let a = 0; let b = 0;
    const base = f * F;
    for (let i = base; i < base + F; i++) {
      a += pre[i] * pre[i];
      b += post[i] * post[i];
    }
    Epre[f] = a / F;
    Epost[f] = b / F;
  }
  const sorted = Float64Array.from(Epre).sort();
  const lowQ = sorted[Math.floor((frames - 1) * 0.3)];
  let gapSum = 0; let gapN = 0;
  for (let f = 0; f < frames; f++) {
    if (Epre[f] <= lowQ) { gapSum += Epre[f]; gapN++; }
  }
  const gap = gapN ? gapSum / gapN : 0;
  const thr = gap * 10 ** (6 / 10);
  // Faint band (Dec 28 audit): frames between the gap level and gap+6 dB
  // are exactly the faint-speech frames the cascade historically ate on
  // continuous vehicle noise, yet the old guard excluded them entirely, so
  // retention could read >=85 (full wet) while they were destroyed. Include
  // them at half weight; strong frames keep full weight and define qRef.
  const entries = []; // { q: Epost/Epre, w: weight, strong: bool }
  for (let f = 0; f < frames; f++) {
    if (!(Epre[f] > 1e-12)) continue;
    if (Epre[f] > thr) entries.push({ q: Epost[f] / Epre[f], w: 1, strong: true });
    else if (Epre[f] > gap) entries.push({ q: Epost[f] / Epre[f], w: 0.5, strong: false });
  }
  if (!entries.length) return null;
  const strong = entries.filter((e) => e.strong);
  const refPool = strong.length ? strong : entries;
  const rs = Float64Array.from(refPool.map((e) => e.q)).sort();
  const qRef = rs[Math.min(rs.length - 1, Math.floor(rs.length * 0.75))];
  if (!(qRef > 0)) return 0;
  let sum = 0;
  let weightSum = 0;
  for (const { q, w } of entries) {
    const ratio = Math.max(0, q);
    const relative = Math.min(1, (ratio / qRef) ** 0.25);
    // Absolute floor: qRef normalization alone scores uniform destruction
    // ~100 (every frame -20 dB still looks "consistent"). Penalize frames
    // whose absolute energy ratio falls below -6 dB (q < 0.25), scaling to
    // ~0.45 at -20 dB, so a uniformly gutted stem trips the guard. A
    // uniform -6 dB-or-less change (the mix-0.65 dry anchor's range) is
    // unpenalized.
    const absolute = Math.min(1, (ratio / 0.25) ** 0.25);
    sum += w * Math.min(relative, absolute);
    weightSum += w;
  }
  return Math.max(0, Math.min(100, (100 * sum) / weightSum));
}
// Fixed tensor dims, allocated once: runFrame used to spread-copy the cache
// shapes into fresh arrays on every one of the 62.5 frame-runs per second.
const MIX_DIMS = Object.freeze([1, BINS, 1, 2]);

// sqrt(periodic Hann) — torch.hann_window(512) is periodic; upstream takes .pow(0.5).
const WINDOW = (() => {
  const w = new Float64Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) w[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT));
  return w;
})();
// Envelope term for iSTFT overlap-add; precomputed once instead of a
// multiply per sample per frame (identical float values).
const WINDOW_SQ = Float64Array.from(WINDOW, (w) => w * w);

// ── 512-point radix-2 FFT (iterative, precomputed rev + twiddles) ───────────
const FFT_PLAN = (() => {
  const rev = new Uint16Array(N_FFT);
  for (let i = 0; i < N_FFT; i++) {
    let r = 0;
    for (let b = 0; b < 9; b++) if (i & (1 << b)) r |= 1 << (8 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(N_FFT / 2);
  const sin = new Float64Array(N_FFT / 2);
  for (let k = 0; k < N_FFT / 2; k++) {
    cos[k] = Math.cos((-2 * Math.PI * k) / N_FFT);
    sin[k] = Math.sin((-2 * Math.PI * k) / N_FFT);
  }
  return { rev, cos, sin };
})();

function fft512(re, im, inverse) {
  const { rev, cos, sin } = FFT_PLAN;
  for (let i = 0; i < N_FFT; i++) {
    const j = rev[i];
    if (j > i) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let size = 2; size <= N_FFT; size *= 2) {
    const half = size / 2;
    const step = N_FFT / size;
    for (let s = 0; s < N_FFT; s += size) {
      for (let k = 0; k < half; k++) {
        const wr = cos[k * step];
        const wi = inverse ? -sin[k * step] : sin[k * step];
        const a = s + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < N_FFT; i++) { re[i] *= 1 / N_FFT; im[i] *= 1 / N_FFT; }
  }
}

/** Fill fr/fi with the windowed frame t of `samples` (center reflect pad). */
function fillFrame(samples, t, fr, fi) {
  const n = samples.length;
  const start = t * HOP - N_FFT / 2;
  if (start >= 0 && start + N_FFT <= n) {
    for (let i = 0; i < N_FFT; i++) { fr[i] = samples[start + i] * WINDOW[i]; fi[i] = 0; }
    return;
  }
  for (let i = 0; i < N_FFT; i++) {
    const idx = start + i;
    const v = idx >= 0 && idx < n ? samples[idx] : samples[reflectIndex(idx, n)] || 0;
    fr[i] = v * WINDOW[i];
    fi[i] = 0;
  }
}

/** Reflect-pad index (torch center=True, pad_mode='reflect'; no edge repeat). */
function reflectIndex(i, n) {
  if (n <= 1) return 0;
  const period = 2 * (n - 1);
  let j = ((i % period) + period) % period;
  if (j >= n) j = period - j;
  return j;
}

/**
 * STFT exactly as upstream: center reflect pad of n_fft/2, sqrt-Hann,
 * unnormalized. Returns { re, im, frames } with re/im Float64Array(frames*257),
 * frame-major. frames = 1 + floor(len/hop).
 */
function stft(samples) {
  const n = samples.length;
  const frames = 1 + Math.floor(n / HOP);
  const re = new Float64Array(frames * BINS);
  const im = new Float64Array(frames * BINS);
  const fr = new Float64Array(N_FFT);
  const fi = new Float64Array(N_FFT);
  for (let t = 0; t < frames; t++) {
    fillFrame(samples, t, fr, fi);
    fft512(fr, fi, false);
    re.set(fr.subarray(0, BINS), t * BINS);
    im.set(fi.subarray(0, BINS), t * BINS);
  }
  return { re, im, frames };
}

/** Inverse of stft(): overlap-add, window-envelope normalisation, trim to length. */
function istft(re, im, frames, length) {
  const total = (frames - 1) * HOP + N_FFT;
  const out = new Float64Array(total);
  const env = new Float64Array(total);
  const fr = new Float64Array(N_FFT);
  const fi = new Float64Array(N_FFT);
  for (let t = 0; t < frames; t++) {
    for (let k = 0; k < BINS; k++) {
      fr[k] = re[t * BINS + k];
      fi[k] = im[t * BINS + k];
    }
    for (let k = BINS; k < N_FFT; k++) {
      fr[k] = re[t * BINS + (N_FFT - k)];
      fi[k] = -im[t * BINS + (N_FFT - k)];
    }
    fi[0] = 0;
    fi[N_FFT / 2] = 0;
    fft512(fr, fi, true);
    const o = t * HOP;
    for (let i = 0; i < N_FFT; i++) {
      out[o + i] += fr[i] * WINDOW[i];
      env[o + i] += WINDOW_SQ[i];
    }
  }
  const y = new Float32Array(length);
  const off = N_FFT / 2;
  for (let i = 0; i < length; i++) {
    const e = env[off + i];
    y[i] = e > 1e-10 ? out[off + i] / e : 0;
  }
  return y;
}

// ── Resampling ───────────────────────────────────────────────────────────────
/**
 * Default resampler: Blackman windowed-sinc, cutoff at 0.95 * lower Nyquist.
 * Measured on the 48k->16k hop: >=96 dB rejection of 9-15 kHz tones folding
 * into the band, flat passband to 7 kHz. That is the right budget for a
 * speech-enhancement cascade whose model is itself band-limited to 8 kHz.
 *
 * Do NOT inject a mastering-grade whole-stem resampler here. MLWorker used
 * to inject the 110 dB Kaiser BandlimitedResampler (855 taps down, 285 up):
 * on the 327.8 s S24 log that was ~4.5e9 multiply-adds per direction in one
 * synchronous block, so the worker posted no progress for >45 s and the
 * host stall watchdog killed the whole job (BSRNN stem included) before
 * GTCRN frame 1. The cascade resampler must stay fast AND chunked/yielding
 * (resampleWindowedSincChunked) so progress, heartbeat and cancellation
 * keep flowing on long files. Never linear interpolation either: that
 * folds >8 kHz bed content into the band GTCRN then has to fight.
 */
// Polyphase kernel tables depend only on the rate pair; rebuilding them
// (sin/cos per tap) on every call/channel was pure waste. Bounded cache.
const RESAMPLE_TABLES = new Map();

/**
 * Prepare a resample job: output length, multiply-adds per output sample
 * (for chunk budgeting), and write(start, end, out) filling out[start:end]
 * with exactly the arithmetic resampleWindowedSinc has always produced.
 */
function prepareResample(samples, fromRate, toRate) {
  const ratio = toRate / fromRate;
  const outLen = Math.max(1, Math.round(samples.length * ratio));
  const fc = (0.95 * Math.min(1, ratio)) / 2; // cycles per input sample
  const radius = Math.ceil(32 / Math.min(1, ratio)); // input samples each side
  const kernelAt = (d) => {
    const x = d / radius;
    const win = 0.42 - 0.5 * Math.cos(Math.PI * (x + 1)) + 0.08 * Math.cos(2 * Math.PI * (x + 1));
    const sinc = Math.abs(d) < 1e-9 ? 1 : Math.sin(2 * Math.PI * fc * d) / (2 * Math.PI * fc * d);
    return 2 * fc * sinc * win;
  };
  // Polyphase table for rational ratios (48k<->16k is 3:1 / 1:3): the direct
  // form spends ~0.5 RTF in sin/cos per tap; the table is pure multiply-add.
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const g = gcd(Math.round(fromRate), Math.round(toRate));
  const phases = Math.round(toRate) / g;
  const stepDown = Math.round(fromRate) / g;
  if (phases <= 64) {
    const taps = 2 * radius + 1;
    const key = `${fromRate}->${toRate}`;
    let cached = RESAMPLE_TABLES.get(key);
    if (!cached) {
      const table = new Float64Array(phases * taps);
      const norms = new Float64Array(phases);
      for (let p = 0; p < phases; p++) {
        let norm = 0;
        for (let j = 0; j < taps; j++) {
          const h = kernelAt(p / phases - (j - radius));
          table[p * taps + j] = h;
          norm += h;
        }
        norms[p] = norm;
      }
      cached = { table, norms };
      if (RESAMPLE_TABLES.size >= 8) RESAMPLE_TABLES.clear();
      RESAMPLE_TABLES.set(key, cached);
    }
    const { table, norms } = cached;
    return {
      outLen,
      macsPerOutput: taps,
      write(start, end, out) {
        for (let n = start; n < end; n++) {
          const base = Math.floor((n * stepDown) / phases);
          const p = (n * stepDown) % phases;
          const lo = base - radius;
          const row = p * taps;
          let acc = 0;
          const j0 = Math.max(0, -lo);
          const j1 = Math.min(taps, samples.length - lo);
          for (let j = j0; j < j1; j++) acc += samples[lo + j] * table[row + j];
          out[n] = norms[p] !== 0 ? acc / norms[p] : 0;
        }
      },
    };
  }
  return {
    outLen,
    macsPerOutput: 2 * radius + 1,
    write(start, end, out) {
      for (let n = start; n < end; n++) {
        const center = n / ratio;
        const lo = Math.max(0, Math.ceil(center - radius));
        const hi = Math.min(samples.length - 1, Math.floor(center + radius));
        let acc = 0;
        let norm = 0;
        for (let i = lo; i <= hi; i++) {
          const h = kernelAt(center - i);
          acc += samples[i] * h;
          norm += h;
        }
        out[n] = norm !== 0 ? acc / norm : 0;
      }
    },
  };
}

function resampleWindowedSinc(samples, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(samples);
  const job = prepareResample(samples, fromRate, toRate);
  const out = new Float32Array(job.outLen);
  job.write(0, job.outLen, out);
  return out;
}

/** Multiply-add budget per resample chunk (~10 s of audio on the 48k<->16k
 *  hop, well under a second of wall time even on a phone). */
const RESAMPLE_CHUNK_MACS = 1 << 25;

/**
 * Chunked, yielding resampleWindowedSinc: bit-identical output, but the
 * whole stem is never one synchronous block. Between chunks it reports
 * progress (fraction of output written) and awaits yieldFn (the host's
 * cancellation point), so a 300 s+ stem keeps the host stall watchdog fed
 * and stays cancellable during resampling, not just during inference.
 * @param {{onProgress?:(fraction:number)=>void,
 *          yieldFn?:()=>Promise<void>, chunkMacs?:number}} [hooks]
 */
async function resampleWindowedSincChunked(samples, fromRate, toRate, hooks = {}) {
  if (fromRate === toRate) {
    hooks.onProgress?.(1);
    return Float32Array.from(samples);
  }
  const job = prepareResample(samples, fromRate, toRate);
  const out = new Float32Array(job.outLen);
  const budget = Number.isFinite(hooks.chunkMacs) && hooks.chunkMacs > 0
    ? hooks.chunkMacs : RESAMPLE_CHUNK_MACS;
  const chunkOut = Math.max(8192, Math.floor(budget / job.macsPerOutput));
  const yieldFn = typeof hooks.yieldFn === 'function'
    ? hooks.yieldFn
    : () => new Promise((resolve) => { setTimeout(resolve, 0); });
  for (let start = 0; start < job.outLen; start += chunkOut) {
    const end = Math.min(job.outLen, start + chunkOut);
    job.write(start, end, out);
    hooks.onProgress?.(end / job.outLen);
    if (end < job.outLen) await yieldFn();
  }
  return out;
}

function rmsOf(samples) {
  if (!samples.length) return 0;
  let s = 0;
  for (let i = 0; i < samples.length; i++) s += samples[i] * samples[i];
  return Math.sqrt(s / samples.length);
}

class GtcrnEnhancer {
  /**
   * @param {object} opts
   * @param {object} opts.ort       Injected onnxruntime namespace (Tensor, InferenceSession).
   * @param {object} opts.session   Ready InferenceSession for gtcrn_simple.onnx.
   * @param {(samples:Float32Array, from:number, to:number,
   *   hooks:{onProgress:(f:number)=>void, yieldFn:(()=>Promise<void>)|null})
   *   =>Float32Array|Promise<Float32Array>} [opts.resample]
   *   Sync or async; receives progress/yield hooks and must not block the
   *   worker for a whole long stem (see resampling note above). Default:
   *   resampleWindowedSincChunked.
   * @param {'residual'|'discard'} [opts.hfMode='residual']  >8 kHz handling at 48 kHz.
   * @param {number} [opts.mix=1]   Wet/dry: 1 = fully enhanced, 0 = input.
   * @param {number} [opts.targetRms=0]  If >0, scale 16 kHz input to this RMS
   *   before inference and restore gain after (gain clamped to [0.25, 16] — wide enough to
   *   lift a -41 dBFS stem to -20 dBFS; float samples, restored after).
   *   GTCRN is level-sensitive; measure on real stems before enabling.
   * @param {number} [opts.preRollSamples=0] Mirrored 16 kHz lead-in run first
   *   and discarded, to settle recurrent caches. 0 = exact upstream behaviour.
   * @param {'passthrough'|'throw'} [opts.fallback='passthrough']
   * @param {(err:Error)=>void} [opts.onFallback]
   * @param {number} [opts.yieldEveryFrames=250] Frames between yields (~4 s audio).
   * @param {()=>Promise<void>} [opts.yieldFn]
   */
  constructor(opts = {}) {
    if (!opts.ort || typeof opts.ort.Tensor !== 'function') {
      throw new TypeError('[GtcrnEnhancer] injected `ort` with Tensor constructor is required');
    }
    if (!opts.session || typeof opts.session.run !== 'function') {
      throw new TypeError('[GtcrnEnhancer] a ready ONNX `session` is required (host owns loading/hash-check)');
    }
    this.ort = opts.ort;
    this.session = opts.session;
    this.resample = typeof opts.resample === 'function' ? opts.resample : resampleWindowedSincChunked;
    this.hfMode = opts.hfMode === 'discard' ? 'discard' : 'residual';
    this.mix = Number.isFinite(opts.mix) ? Math.min(1, Math.max(0, opts.mix)) : 1;
    this.targetRms = Number.isFinite(opts.targetRms) && opts.targetRms > 0 ? opts.targetRms : 0;
    // Per-bin attenuation floor (DeepFilterNet atten_lim_db pattern): when >0,
    // no complex STFT bin is attenuated more than attenLimDb below the input bin.
    this.attenLimDb = Number.isFinite(opts.attenLimDb) && opts.attenLimDb > 0 ? opts.attenLimDb : 0;
    this._minBinGain = this.attenLimDb > 0 ? Math.pow(10, -this.attenLimDb / 20) : 0;
    this.preRollSamples = Math.max(0, Math.floor(opts.preRollSamples || 0));
    this.fallback = opts.fallback === 'throw' ? 'throw' : 'passthrough';
    this.onFallback = typeof opts.onFallback === 'function' ? opts.onFallback : null;
    this.yieldEveryFrames = Math.max(1, Math.floor(opts.yieldEveryFrames || 250));
    this.yieldFn = typeof opts.yieldFn === 'function' ? opts.yieldFn : null;
  }

  /** Convenience for hosts without MLWorker session machinery. Bytes are NOT
   *  hash-verified here — verify sha256 (GTCRN.modelSha256) before calling. */
  static async fromBytes(ort, bytes, opts = {}) {
    // Bounded create: a hung compile must fail visibly (caller fallback),
    // never pend forever. Late sessions are released, not leaked.
    const timeoutMs = Number.isFinite(opts.createTimeoutMs) ? opts.createTimeoutMs : 90000;
    const attempt = ort.InferenceSession.create(bytes, {
      executionProviders: opts.executionProviders || ['wasm'],
      graphOptimizationLevel: 'all',
    });
    let timer = null;
    const session = await Promise.race([
      attempt,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`[GtcrnEnhancer] InferenceSession.create timed out after ${timeoutMs}ms`);
          err.code = 'VIP_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]).catch((err) => {
      if (err?.code === 'VIP_TIMEOUT') {
        Promise.resolve(attempt).then((late) => { try { late?.release?.(); } catch { /* ignore */ } }).catch(() => {});
      }
      throw err;
    }).finally(() => { if (timer != null) clearTimeout(timer); });
    return new GtcrnEnhancer({ ...opts, ort, session });
  }

  /** Fresh zero streaming state (upstream initialisation). */
  createState() {
    const mk = (shape) => new Float32Array(shape.reduce((a, b) => a * b, 1));
    return {
      conv_cache: mk(GTCRN.cacheShapes.conv_cache),
      tra_cache: mk(GTCRN.cacheShapes.tra_cache),
      inter_cache: mk(GTCRN.cacheShapes.inter_cache),
      framesRun: 0,
    };
  }

  /**
   * Run one STFT frame through the graph, threading `state` in place.
   * @param {object} state from createState()
   * @param {Float64Array|Float32Array} frameRe 257 real parts
   * @param {Float64Array|Float32Array} frameIm 257 imag parts
   * @returns {Promise<{re:Float32Array, im:Float32Array}>} enhanced frame
   */
  async runFrame(state, frameRe, frameIm) {
    const mix = state._mix || (state._mix = new Float32Array(BINS * 2));
    for (let k = 0; k < BINS; k++) {
      mix[k * 2] = frameRe[k];
      mix[k * 2 + 1] = frameIm[k];
    }
    const enh = await this._runPacked(state, mix);
    const re = new Float32Array(BINS);
    const im = new Float32Array(BINS);
    for (let k = 0; k < BINS; k++) {
      re[k] = enh[k * 2];
      im[k] = enh[k * 2 + 1];
    }
    return { re, im };
  }

  /**
   * One graph run from an already-packed mix[257*2] buffer. Threads the
   * caches in place (state buffers are reused, not re-allocated per frame)
   * and returns the raw enh data. Sequential per state: the mix scratch and
   * caches are shared, exactly as the recurrent state already required.
   */
  async _runPacked(state, mix) {
    const T = this.ort.Tensor;
    const feeds = {
      mix: new T('float32', mix, MIX_DIMS),
      conv_cache: new T('float32', state.conv_cache, GTCRN.cacheShapes.conv_cache),
      tra_cache: new T('float32', state.tra_cache, GTCRN.cacheShapes.tra_cache),
      inter_cache: new T('float32', state.inter_cache, GTCRN.cacheShapes.inter_cache),
    };
    let out = null;
    try {
      out = await this.session.run(feeds);
      const enhData = out.enh?.data;
      if (!enhData || enhData.length !== BINS * 2) throw new Error('[GtcrnEnhancer] graph returned no enh[1,257,1,2]');
      const enh = state._enh || (state._enh = new Float32Array(BINS * 2));
      enh.set(enhData);
      for (const name of ['conv_cache', 'tra_cache', 'inter_cache']) {
        const next = out[`${name}_out`]?.data;
        if (!next || next.length !== state[name].length) {
          throw new Error(`[GtcrnEnhancer] graph returned bad ${name}_out`);
        }
        state[name].set(next);
      }
      state.framesRun++;
      return enh;
    } finally {
      for (const k of Object.keys(feeds)) {
        try { feeds[k]?.dispose?.(); } catch { /* ignore */ }
      }
      if (out && typeof out === 'object') {
        for (const k of Object.keys(out)) {
          try { out[k]?.dispose?.(); } catch { /* ignore */ }
        }
      }
    }
  }

  /** Enhance mono 16 kHz samples. Same length out. Throws on failure. */
  async enhance16k(samples, { onProgress } = {}) {
    const input = samples instanceof Float32Array ? samples : Float32Array.from(samples);
    if (input.length === 0) return new Float32Array(0);
    let work = input;
    let gain = 1;
    if (this.targetRms > 0) {
      const r = rmsOf(input);
      if (r > 1e-9) {
        gain = Math.min(16, Math.max(0.25, this.targetRms / r));
        work = Float32Array.from(input, (v) => v * gain);
      }
    }
    const pre = Math.min(this.preRollSamples, Math.max(0, work.length - 1));
    let padded = work;
    if (pre > 0) {
      padded = new Float32Array(work.length + pre);
      for (let i = 0; i < pre; i++) padded[i] = work[pre - i];
      padded.set(work, pre);
    }
    // Stream frame by frame: STFT frame -> graph -> iSTFT overlap-add, in
    // the same order and arithmetic as stft()/istft() above, but without
    // materialising four full-length spectrum buffers per channel.
    const frames = 1 + Math.floor(padded.length / HOP);
    const total = (frames - 1) * HOP + N_FFT;
    const ola = new Float64Array(total);
    const env = new Float64Array(total);
    const fr = new Float64Array(N_FFT);
    const fi = new Float64Array(N_FFT);
    const state = this.createState();
    const mix = state._mix = new Float32Array(BINS * 2);
    for (let t = 0; t < frames; t++) {
      fillFrame(padded, t, fr, fi);
      fft512(fr, fi, false);
      for (let k = 0; k < BINS; k++) { mix[k * 2] = fr[k]; mix[k * 2 + 1] = fi[k]; }
      const enh = await this._runPacked(state, mix);
      const minBinGain = this._minBinGain;
      if (minBinGain > 0) {
        for (let k = 0; k < BINS; k++) {
          const inRe = mix[k * 2];
          const inIm = mix[k * 2 + 1];
          const enhRe = enh[k * 2];
          const enhIm = enh[k * 2 + 1];
          const inMag = Math.hypot(inRe, inIm);
          const enhMag = Math.hypot(enhRe, enhIm);
          if (inMag > 1e-9 && enhMag < inMag * minBinGain) {
            // Scale the enhanced bin UP to the floor magnitude preserving
            // its phase. The old interpolation toward the input bin
            // (enh + keep*(in-enh)) is only exact when enh is phase-aligned
            // with in: an anti-phase enh bin (GTCRN predicts a complex
            // mask, so large rotation on suppressed bins is plausible)
            // interpolates through near-zero and breaches the -15 dB
            // floor (Dec 28 audit). Magnitude scaling guarantees
            // |out| = minBinGain*|in| for every phase.
            if (enhMag > 1e-12) {
              const scale = (minBinGain * inMag) / enhMag;
              fr[k] = enhRe * scale;
              fi[k] = enhIm * scale;
            } else {
              fr[k] = inRe * minBinGain;
              fi[k] = inIm * minBinGain;
            }
          } else {
            fr[k] = enhRe;
            fi[k] = enhIm;
          }
        }
      } else {
        for (let k = 0; k < BINS; k++) { fr[k] = enh[k * 2]; fi[k] = enh[k * 2 + 1]; }
      }
      for (let k = BINS; k < N_FFT; k++) { fr[k] = fr[N_FFT - k]; fi[k] = -fi[N_FFT - k]; }
      fi[0] = 0;
      fi[N_FFT / 2] = 0;
      fft512(fr, fi, true);
      const o = t * HOP;
      for (let i = 0; i < N_FFT; i++) {
        ola[o + i] += fr[i] * WINDOW[i];
        env[o + i] += WINDOW_SQ[i];
      }
      if (onProgress && (t % 64 === 0 || t === frames - 1)) onProgress((t + 1) / frames);
      if (this.yieldFn && t > 0 && t % this.yieldEveryFrames === 0) await this.yieldFn();
    }
    let y = new Float32Array(padded.length);
    for (let i = 0; i < padded.length; i++) {
      const e = env[N_FFT / 2 + i];
      y[i] = e > 1e-10 ? ola[N_FFT / 2 + i] / e : 0;
    }
    if (pre > 0) y = y.slice(pre);
    if (gain !== 1) for (let i = 0; i < y.length; i++) y[i] /= gain;
    return y;
  }

  /**
   * Cascade API: enhance mono samples at `sampleRate` (default 48 kHz),
   * same length/rate out. Never throws unless fallback:'throw'; on failure
   * returns an untouched copy and reports via onFallback + console.warn.
   */
  async enhance(samples, opts = {}) {
    const { samples: out } = await this.enhanceWithReport(samples, opts);
    return out;
  }

  /** Like enhance(), but reports whether the model actually ran. */
  async enhanceWithReport(samples, { sampleRate = 48000, onProgress } = {}) {
    const input = samples instanceof Float32Array ? samples : Float32Array.from(samples);
    try {
      if (input.length === 0) return { samples: new Float32Array(0), applied: false, reason: 'empty-input' };
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new TypeError(`bad sampleRate ${sampleRate}`);
      let out;
      if (sampleRate === GTCRN.sampleRate) {
        out = await this.enhance16k(input, {
          onProgress: onProgress ? (p) => onProgress(p, 'enhance') : undefined,
        });
      } else {
        // Honest phase progress across the whole cascade, resampling
        // included: down [0, .08], frames [.08, .92], up [.92, 1]. The
        // host stall watchdog is fed during resample chunks, not just
        // once inference starts.
        const phase = (lo, hi, name) => (onProgress
          ? (p) => onProgress(lo + (hi - lo) * Math.min(1, Math.max(0, p)), name)
          : undefined);
        const hooks = (lo, hi, name) => ({
          onProgress: phase(lo, hi, name), yieldFn: this.yieldFn,
        });
        const down = await this.resample(
          input, sampleRate, GTCRN.sampleRate, hooks(0, 0.08, 'resample-down'));
        const enh16 = await this.enhance16k(down, { onProgress: phase(0.08, 0.92, 'enhance') });
        out = new Float32Array(input.length);
        if (this.hfMode === 'residual' && sampleRate > GTCRN.sampleRate) {
          // Add back what the 16 kHz round-trip cannot represent (>8 kHz):
          // out = up(enh16) + (input - up(down)). The resampler is linear
          // (windowed-sinc/Kaiser), so this is input + up(enh16 - down) —
          // one up-resample instead of two, equal up to float rounding.
          const m = Math.min(enh16.length, down.length);
          for (let i = 0; i < m; i++) enh16[i] -= down[i];
          const upDiff = await this.resample(
            enh16, GTCRN.sampleRate, sampleRate, hooks(0.92, 1, 'resample-up'));
          const n = Math.min(input.length, upDiff.length);
          for (let i = 0; i < n; i++) out[i] = input[i] + upDiff[i];
          for (let i = n; i < input.length; i++) out[i] = input[i];
        } else {
          const up = await this.resample(
            enh16, GTCRN.sampleRate, sampleRate, hooks(0.92, 1, 'resample-up'));
          out.set(up.subarray(0, Math.min(input.length, up.length)));
        }
      }
      if (out.length !== input.length) throw new Error('length mismatch after enhance');
      for (let i = 0; i < out.length; i++) {
        if (!Number.isFinite(out[i])) throw new Error('non-finite output sample');
      }
      if (this.mix < 1) {
        for (let i = 0; i < out.length; i++) out[i] = input[i] * (1 - this.mix) + out[i] * this.mix;
      }
      return { samples: out, applied: true, reason: null };
    } catch (err) {
      // Cancellation is not a cascade failure: never swallow it into a
      // passthrough stem the user already cancelled.
      if (err?.name === 'AbortError' || err?.code === 'VIP_CANCELLED') throw err;
      if (this.fallback === 'throw') throw err;
      console.warn('[GtcrnEnhancer] enhancement failed; returning input stem unchanged:', err);
      this.onFallback?.(err);
      return { samples: Float32Array.from(input), applied: false, reason: String(err?.message || err) };
    }
  }
}



scope.vipGtcrn={GtcrnEnhancer,GTCRN,GTCRN_CASCADE_DEFAULTS,cascadeRetentionPct,computeCascadeBlendWeight};
})(typeof self!=='undefined'?self:globalThis);
