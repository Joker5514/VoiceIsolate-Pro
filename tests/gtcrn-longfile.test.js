'use strict';
/**
 * GTCRN long-file cascade regression (Dec 26 2026 S24 log).
 *
 * 327.8 s mono: BSRNN WebGPU reached 100%, stage flipped to gtcrn, then
 * silence until the host 45 s no-progress watchdog killed the job. Root
 * cause: MLWorker injected the 110 dB Kaiser BandlimitedResampler into
 * the cascade; whole-stem synchronous 48k->16k (855 taps x 5.24M outputs)
 * blocked the worker before GTCRN frame 1 — no progress, no heartbeat,
 * no cancellation — and the optional-cascade fallback never got a chance
 * to return the finished BSRNN stem.
 *
 * Pins: chunked resample is bit-identical to the sync one and yields /
 * reports progress between chunks; alias rejection stays >=80 dB on the
 * speech hop; a >=300 s synthetic cascade completes with progress during
 * both resample phases (before/between/after inference); cancellation
 * during resampling propagates instead of being swallowed as a
 * passthrough; model failure still returns the input stem unchanged;
 * MLWorker does not re-inject the Kaiser resampler into the cascade.
 */
const fs = require('fs');
const path = require('path');
const {
  GtcrnEnhancer, resampleWindowedSinc, resampleWindowedSincChunked,
} = require('../src/core/GtcrnEnhancer.js');

jest.setTimeout(180000);

class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } }
const ort = { Tensor };

function identitySession(counter = { runs: 0 }) {
  return {
    async run(feeds) {
      counter.runs++;
      return {
        enh: { data: Float32Array.from(feeds.mix.data) },
        conv_cache_out: { data: Float32Array.from(feeds.conv_cache.data) },
        tra_cache_out: { data: Float32Array.from(feeds.tra_cache.data) },
        inter_cache_out: { data: Float32Array.from(feeds.inter_cache.data) },
      };
    },
  };
}

function signal(n, sr) {
  const x = new Float32Array(n);
  let seed = 123456789;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    x[i] = 0.3 * Math.sin(2 * Math.PI * 180 * t) + 0.12 * Math.sin(2 * Math.PI * 3100 * t + 2)
      + 0.1 * Math.sin(2 * Math.PI * 7200 * t) + 0.05 * rnd();
  }
  return x;
}

function goertzel(x, freq, sampleRate) {
  const w = (2 * Math.PI * freq) / sampleRate;
  const coeff = 2 * Math.cos(w);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < x.length; i++) {
    const s0 = x[i] + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return (Math.hypot(s1 - s2 * Math.cos(w), s2 * Math.sin(w)) * 2) / x.length;
}

test('chunked resample is bit-identical to sync, with progress + yields between chunks', async () => {
  const x = signal(48000 * 60, 48000);
  const progress = [];
  let yields = 0;
  const down = await resampleWindowedSincChunked(x, 48000, 16000, {
    onProgress: (p) => progress.push(p),
    yieldFn: async () => { yields++; },
  });
  const expected = resampleWindowedSinc(x, 48000, 16000);
  expect(down.length).toBe(expected.length);
  expect(Buffer.from(down.buffer).equals(Buffer.from(expected.buffer))).toBe(true);
  expect(progress.length).toBeGreaterThan(3);
  expect(yields).toBe(progress.length - 1);
  for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThan(progress[i - 1]);
  expect(progress[progress.length - 1]).toBe(1);

  const upProgress = [];
  const up = await resampleWindowedSincChunked(down, 16000, 48000, {
    onProgress: (p) => upProgress.push(p),
    yieldFn: async () => {},
  });
  const expectedUp = resampleWindowedSinc(down, 16000, 48000);
  expect(Buffer.from(up.buffer).equals(Buffer.from(expectedUp.buffer))).toBe(true);
  expect(upProgress.length).toBeGreaterThan(3);
});

test('alias guard: >8 kHz tones fold into the 16 kHz band at <= -80 dB, passband intact', async () => {
  for (const [freq, alias] of [[9000, 7000], [12000, 4000], [15000, 1000]]) {
    const x = new Float32Array(48000 * 2);
    for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * freq * i) / 48000);
    const y = await resampleWindowedSincChunked(x, 48000, 16000, { yieldFn: async () => {} });
    const db = 20 * Math.log10(goertzel(y.subarray(4000, 28000), alias, 16000) + 1e-12);
    expect(db).toBeLessThanOrEqual(-80);
  }
  for (const freq of [3000, 7000]) {
    const x = new Float32Array(48000 * 2);
    for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * freq * i) / 48000);
    const y = await resampleWindowedSincChunked(x, 48000, 16000, { yieldFn: async () => {} });
    const db = 20 * Math.log10(goertzel(y.subarray(4000, 28000), freq, 16000) + 1e-12);
    expect(db).toBeGreaterThan(-1);
  }
});

test('>=300 s synthetic cascade completes with progress during both resample phases', async () => {
  const secs = 320;
  // Tile a 1 s signal: generating 15.4M samples of trig would dwarf the
  // cascade cost this test exists to measure.
  const tile = signal(48000, 48000);
  const x = new Float32Array(48000 * secs);
  for (let s = 0; s < secs; s++) x.set(tile, s * 48000);
  const counter = { runs: 0 };
  let yields = 0;
  const enh = new GtcrnEnhancer({
    ort,
    session: identitySession(counter),
    fallback: 'throw',
    yieldFn: async () => { yields++; },
  });
  const events = [];
  const r = await enh.enhanceWithReport(x, {
    sampleRate: 48000,
    onProgress: (p, phase) => events.push([p, phase]),
  });
  expect(r.applied).toBe(true);
  expect(r.samples.length).toBe(x.length);
  expect(counter.runs).toBeGreaterThan(secs * 60);
  // Identity graph + residual algebra returns the input.
  let max = 0;
  for (let i = 0; i < x.length; i += 997) max = Math.max(max, Math.abs(r.samples[i] - x[i]));
  expect(max).toBeLessThan(1e-5);
  // Progress is monotonic and every phase reports repeatedly — the host
  // watchdog is fed during resampling, not just during inference.
  for (let i = 1; i < events.length; i++) expect(events[i][0]).toBeGreaterThanOrEqual(events[i - 1][0]);
  for (const phase of ['resample-down', 'enhance', 'resample-up']) {
    expect(events.filter(([, ph]) => ph === phase).length).toBeGreaterThan(3);
  }
  const firstEnhance = events.findIndex(([, ph]) => ph === 'enhance');
  expect(events.slice(0, firstEnhance).every(([, ph]) => ph === 'resample-down')).toBe(true);
  expect(events[events.length - 1]).toEqual([1, 'resample-up']);
  expect(yields).toBeGreaterThan(10);
});

test('cancellation during resampling propagates, never swallowed as passthrough', async () => {
  const x = signal(48000 * 120, 48000);
  let yields = 0;
  const enh = new GtcrnEnhancer({
    ort,
    session: identitySession(),
    fallback: 'passthrough',
    yieldFn: async () => {
      yields++;
      if (yields >= 3) {
        const err = new Error('cancelled');
        err.name = 'AbortError';
        err.code = 'VIP_CANCELLED';
        throw err;
      }
    },
  });
  await expect(enh.enhanceWithReport(x, { sampleRate: 48000 }))
    .rejects.toMatchObject({ name: 'AbortError' });
});

test('model failure returns the input stem unchanged (optional-cascade contract)', async () => {
  const x = signal(48000 * 5, 48000);
  const failing = { async run() { throw new Error('graph exploded'); } };
  const enh = new GtcrnEnhancer({ ort, session: failing, yieldFn: async () => {} });
  const r = await enh.enhanceWithReport(x, { sampleRate: 48000 });
  expect(r.applied).toBe(false);
  expect(r.reason).toContain('graph exploded');
  expect(Buffer.from(r.samples.buffer).equals(Buffer.from(x.buffer))).toBe(true);
});

test('MLWorker cascade does not inject the whole-stem Kaiser resampler', () => {
  const w = fs.readFileSync(path.join(__dirname, '..', 'src/workers/MLWorker.js'), 'utf8');
  const cascade = w.slice(w.indexOf('async function runGtcrnCascade'), w.indexOf('async function runVadTrimReport'));
  expect(cascade).not.toContain('resample: resampleBandlimited');
  expect(cascade).toContain('yieldFn: () => cancellationPoint(requestId)');
  // Self-test exercises the production path, not a different resampler.
  const selfTest = w.slice(w.indexOf("entry.strategy === 'gtcrn'"), w.indexOf("entry.strategy === 'ina-segmenter'"));
  expect(selfTest).not.toContain('resampleBandlimited');
  // Optional-cascade contract at the call site: failure keeps BSRNN stem.
  expect(w).toContain('GTCRN cascade unavailable — BSRNN stem unchanged');
});

test('landing stall message does not blame WebGPU for a silent worker', () => {
  const landing = fs.readFileSync(path.join(__dirname, '..', 'public/landing.js'), 'utf8');
  expect(landing).not.toContain('possible WebGPU stall');
  expect(landing).toContain('no progress for 45 s');
});
