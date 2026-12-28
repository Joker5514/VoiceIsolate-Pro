'use strict';
/**
 * GTCRN cascade micro-optimizations (speed lane 8, Dec 23 2026).
 * Guards: streaming STFT->graph->iSTFT equals the materialised stft/istft
 * reference, hf-residual mode spends exactly one up-resample, cache buffers
 * are threaded in place, the classic-worker mirror stays generated from
 * core, and MLWorker skips exact duplicate channels. Speech/noise lane
 * only — the music-lane exclusion stays pinned in best-workers-wiring.
 */
const fs = require('fs');
const path = require('path');
const { GtcrnEnhancer, stft, istft, resampleWindowedSinc } = require('../src/core/GtcrnEnhancer.js');

class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
const ort = { Tensor };

// Non-identity fake graph: frequency-dependent mask + cache feedback, so
// packing/threading mistakes change the output.
function mkSession(counter = { runs: 0 }) {
  return {
    async run(feeds) {
      counter.runs++;
      const mix = feeds.mix.data;
      const enh = new Float32Array(mix.length);
      const fb = feeds.conv_cache.data[0] * 0.001;
      for (let k = 0; k < 257; k++) {
        const g = 0.35 + 0.6 * (k / 256);
        enh[k * 2] = mix[k * 2] * g + fb;
        enh[k * 2 + 1] = mix[k * 2 + 1] * (1 - g * 0.5);
      }
      const bump = (d) => { const o = Float32Array.from(d); o[0] = d[0] * 0.9 + 0.01; return { data: o }; };
      return {
        enh: { data: enh },
        conv_cache_out: bump(feeds.conv_cache.data),
        tra_cache_out: bump(feeds.tra_cache.data),
        inter_cache_out: bump(feeds.inter_cache.data),
      };
    },
  };
}
function signal(n, sr) {
  const x = new Float32Array(n);
  let seed = 987654321;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    x[i] = 0.3 * Math.sin(2 * Math.PI * 180 * t) + 0.12 * Math.sin(2 * Math.PI * 3100 * t + 2)
      + 0.1 * Math.sin(2 * Math.PI * 7200 * t) + 0.05 * rnd();
  }
  return x;
}

test('streaming enhance16k matches materialised stft/runFrame/istft reference', async () => {
  const x = signal(80000, 16000);
  const enh = new GtcrnEnhancer({ ort, session: mkSession(), fallback: 'throw' });
  const y = await enh.enhance16k(x);
  // Reference: the pre-optimization data flow, via the exported helpers.
  const { re, im, frames } = stft(x);
  const outRe = new Float64Array(frames * 257);
  const outIm = new Float64Array(frames * 257);
  const ref = new GtcrnEnhancer({ ort, session: mkSession(), fallback: 'throw' });
  const state = ref.createState();
  for (let t = 0; t < frames; t++) {
    const f = await ref.runFrame(state, re.subarray(t * 257, (t + 1) * 257), im.subarray(t * 257, (t + 1) * 257));
    outRe.set(f.re, t * 257);
    outIm.set(f.im, t * 257);
  }
  const expected = istft(outRe, outIm, frames, x.length);
  let max = 0;
  for (let i = 0; i < x.length; i++) max = Math.max(max, Math.abs(y[i] - expected[i]));
  expect(max).toBeLessThan(1e-6);
});

test('hf-residual cascade resamples twice total (down + one up), not three', async () => {
  const calls = [];
  const counting = (s, from, to) => { calls.push([from, to]); return resampleWindowedSinc(s, from, to); };
  const x = signal(48000, 48000);
  const enh = new GtcrnEnhancer({ ort, session: mkSession(), resample: counting, fallback: 'throw' });
  const r = await enh.enhanceWithReport(x, { sampleRate: 48000 });
  expect(r.applied).toBe(true);
  expect(r.samples.length).toBe(x.length);
  expect(calls).toEqual([[48000, 16000], [16000, 48000]]);
  // >8 kHz content survives the residual path: output differs from a
  // strictly band-limited (discard) run on a signal with 7.2 kHz energy
  // plus harmonics, and stays finite/sane.
  const discard = new GtcrnEnhancer({ ort, session: mkSession(), hfMode: 'discard', fallback: 'throw' });
  const d = await discard.enhanceWithReport(x, { sampleRate: 48000 });
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff = Math.max(diff, Math.abs(r.samples[i] - d.samples[i]));
  expect(diff).toBeGreaterThan(1e-4);
  expect(r.samples.every(Number.isFinite)).toBe(true);
});

test('identity graph at 48k returns the input (residual algebra guard)', async () => {
  const identity = {
    async run(feeds) {
      return {
        enh: { data: Float32Array.from(feeds.mix.data) },
        conv_cache_out: { data: Float32Array.from(feeds.conv_cache.data) },
        tra_cache_out: { data: Float32Array.from(feeds.tra_cache.data) },
        inter_cache_out: { data: Float32Array.from(feeds.inter_cache.data) },
      };
    },
  };
  const x = signal(96000, 48000);
  const enh = new GtcrnEnhancer({ ort, session: identity, fallback: 'throw' });
  const r = await enh.enhanceWithReport(x, { sampleRate: 48000 });
  let max = 0;
  for (let i = 0; i < x.length; i++) max = Math.max(max, Math.abs(r.samples[i] - x[i]));
  expect(max).toBeLessThan(1e-6);
});

test('cache buffers are threaded in place across frames', async () => {
  const enh = new GtcrnEnhancer({ ort, session: mkSession(), fallback: 'throw' });
  const state = enh.createState();
  const buffers = [state.conv_cache, state.tra_cache, state.inter_cache];
  const re = new Float64Array(257).fill(0.1);
  const im = new Float64Array(257).fill(-0.05);
  await enh.runFrame(state, re, im);
  await enh.runFrame(state, re, im);
  expect(state.conv_cache).toBe(buffers[0]);
  expect(state.tra_cache).toBe(buffers[1]);
  expect(state.inter_cache).toBe(buffers[2]);
  expect(state.framesRun).toBe(2);
  expect(state.conv_cache[0]).toBeGreaterThan(0); // feedback landed
});

test('resampler table cache: repeat calls identical, rates not cross-contaminated', () => {
  const x = signal(48000, 48000);
  const a = resampleWindowedSinc(x, 48000, 16000);
  const b = resampleWindowedSinc(x, 48000, 16000);
  expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
  const up = resampleWindowedSinc(a, 16000, 48000);
  const a2 = resampleWindowedSinc(x, 48000, 16000);
  expect(Buffer.from(a.buffer).equals(Buffer.from(a2.buffer))).toBe(true);
  expect(up.length).toBe(48000);
});

test('classic-worker mirror is generated from core (no DSP drift)', () => {
  const root = path.join(__dirname, '..');
  const core = fs.readFileSync(path.join(root, 'src/core/GtcrnEnhancer.js'), 'utf8');
  const worker = fs.readFileSync(path.join(root, 'src/workers/GtcrnEnhancer.js'), 'utf8');
  const body = core
    .replace(/^export const /gm, 'const ')
    .replace(/^export (async )?function /gm, '$1function ')
    .replace('export class GtcrnEnhancer', 'class GtcrnEnhancer')
    .replace('\nexport default GtcrnEnhancer;\n', '\n');
  const expected = '// GENERATED classic-worker wrapper from src/core/GtcrnEnhancer.js — do not hand-edit DSP here.\n'
    + "'use strict';\n(function(scope){\n" + body
    + "\n\nscope.vipGtcrn={GtcrnEnhancer,GTCRN,GTCRN_CASCADE_DEFAULTS,cascadeRetentionPct,computeCascadeBlendWeight};\n})(typeof self!=='undefined'?self:globalThis);\n";
  expect(worker).toBe(expected);
});

test('MLWorker cascade skips exact duplicate channels only', () => {
  const w = fs.readFileSync(path.join(__dirname, '..', 'src/workers/MLWorker.js'), 'utf8');
  const cascade = w.slice(w.indexOf('async function runGtcrnCascade'), w.indexOf('async function runVadTrimReport'));
  expect(cascade).toContain('dupOf');
  expect(cascade).toContain('a[i] !== b[i]'); // exact equality, no tolerance
  expect(cascade).toContain('Float32Array.from(out[dupOf])'); // copy, not alias
});
