'use strict';
/**
 * HarmonicTracker (src/workers/HarmonicTracker.js) and its optional DFN3
 * integration: continuity, attenuation floor, gain guard, identity when OFF,
 * no NaN / unchanged length / determinism when ON.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const scope = {};
new Function('self', fs.readFileSync(path.join(ROOT, 'src/workers/HarmonicTracker.js'), 'utf8'))(scope);
new Function('self', fs.readFileSync(path.join(ROOT, 'src/workers/DeepFilterNet.js'), 'utf8'))(scope);
const HT = scope.VipHarmonicTracker;
const SR = 48000; const HOP = 480; const BINS = 481;

function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** Harmonic signal (10 partials, 1/h amplitude) following f0(t). */
function harmonic(f0fn, sec, amp = 0.3) {
  const n = Math.round(sec * SR); const x = new Float32Array(n); let ph = 0;
  for (let i = 0; i < n; i++) { ph += 2 * Math.PI * f0fn(i / SR) / SR; let s = 0; for (let h = 1; h <= 10; h++) s += Math.sin(h * ph) / h; x[i] = amp * s / 2; }
  return x;
}
function trackAll(x, opts = {}) {
  const tr = HT.create(opts); const z = new Float64Array(BINS); const out = [];
  for (let t = 0; t * HOP + HOP <= x.length; t++) { tr.processFrame(x, t * HOP, z, z, z, z); out.push({ f0: tr.state.f0, conf: tr.state.conf, voiced: tr.state.voiced, held: tr.state.held, guard: tr.state.guard }); }
  return out;
}
const semis = (a, b) => 12 * Math.log2(a / b);

describe('HarmonicTracker continuity', () => {
  test('glide 110 -> 230 Hz is tracked within 1 semitone with no octave jumps', () => {
    const f = (t) => 110 + 120 * t; // over 1 s
    const fr = trackAll(harmonic(f, 1));
    let ok = 0; let n = 0;
    fr.forEach((s, t) => {
      if (t < 8) return; // YIN window warm-up (57 ms history)
      n++;
      expect(s.voiced).toBe(true);
      const truth = f((t * HOP + HOP - 0.04 * SR / 2) / SR); // centre of the 40 ms window
      expect(Math.abs(semis(s.f0, truth))).toBeLessThan(6); // never an octave error
      if (Math.abs(semis(s.f0, truth)) < 1) ok++;
    });
    expect(ok / n).toBeGreaterThan(0.95);
  });

  test('pitch dip 200 -> 120 -> 200 Hz is followed without octave jumps', () => {
    const f = (t) => 200 - 80 * Math.sin(Math.PI * Math.min(1, t / 0.8));
    const fr = trackAll(harmonic(f, 0.8));
    for (let t = 8; t < fr.length; t++) {
      const truth = f((t * HOP + HOP - 0.02 * SR) / SR);
      expect(fr[t].voiced).toBe(true);
      expect(Math.abs(semis(fr[t].f0, truth))).toBeLessThan(2);
    }
  });

  test('F0 is held through a short masked gap, with decaying confidence', () => {
    const x = harmonic(() => 180, 0.8);
    const r = rng(7);
    const g0 = Math.round(0.4 * SR); const g1 = g0 + 3 * HOP; // 30 ms of loud noise replaces the voice
    for (let i = g0; i < g1; i++) x[i] = 0.6 * (r() * 2 - 1);
    const fr = trackAll(x);
    const tA = Math.floor(g0 / HOP); const tB = tA + 5; // hold covers the burst plus YIN-window spill
    const before = fr[tA - 1];
    expect(before.voiced).toBe(true);
    for (let t = tA; t <= tB; t++) {
      expect(fr[t].voiced).toBe(true);
      expect(Math.abs(semis(fr[t].f0, 180))).toBeLessThan(1);
    }
    const held = fr.slice(tA, tB + 1).filter((s) => s.held > 0);
    for (let i = 1; i < held.length; i++) if (held[i].held > held[i - 1].held) expect(held[i].conf).toBeLessThanOrEqual(held[i - 1].conf);
    // and recovers afterwards
    expect(Math.abs(semis(fr[fr.length - 1].f0, 180))).toBeLessThan(1);
  });

  test.each([1, 2, 3])('no octave-down lock after a %i-hop noise burst', (hops) => {
    const x = harmonic(() => 180, 0.8);
    const r = rng(9); const g0 = Math.round(0.4 * SR);
    for (let i = g0; i < g0 + hops * HOP; i++) x[i] = 0.6 * (r() * 2 - 1);
    const fr = trackAll(x);
    for (let t = 8; t < fr.length; t++) if (fr[t].voiced) expect(Math.abs(semis(fr[t].f0, 180))).toBeLessThan(1);
  });
});

describe('HarmonicTracker attenuation floor and upper bound', () => {
  const FLOOR = Math.pow(10, -6 / 20);
  function randomFrame(r, aligned) {
    const xR = new Float64Array(BINS); const xI = new Float64Array(BINS); const yR = new Float64Array(BINS); const yI = new Float64Array(BINS); const m = new Float64Array(BINS);
    for (let k = 0; k < BINS; k++) {
      xR[k] = r() * 2 - 1; xI[k] = r() * 2 - 1;
      m[k] = r() < 0.2 ? r() * 1e-4 : r() * 1.3; // includes near-muted and >1 (DF can boost)
      const ph = aligned ? 0 : (r() * 2 - 1) * Math.PI;
      const c = Math.cos(ph); const s = Math.sin(ph);
      yR[k] = m[k] * (xR[k] * c - xI[k] * s); yI[k] = m[k] * (xR[k] * s + xI[k] * c);
    }
    return { xR, xI, yR, yI, m };
  }
  test.each([
    ['correct-ish f0, full confidence', { conf: 1, f0: 150 }, true],
    ['wrong f0, full confidence', { conf: 1, f0: 377 }, false],
    ['absurd confidence is clamped', { conf: 50, f0: 61 }, false],
    ['negative confidence = no action', { conf: -3, f0: 200 }, true],
  ])('%s: m*10^(-6/20) <= |Y\'|/|X| <= max(m,1)', (_n, force, aligned) => {
    const r = rng(11); const tr = HT.create({ attenDb: 6 }); // the hard cap
    const voice = harmonic(() => 150, 0.2);
    for (let f = 0; f < 15; f++) {
      const fr = randomFrame(r, aligned);
      tr.processFrame(voice, f * HOP, fr.xR, fr.xI, fr.yR, fr.yI, force);
      for (let k = 0; k < BINS; k++) {
        const xm = Math.hypot(fr.xR[k], fr.xI[k]); if (xm < 1e-9) continue;
        const ratio = Math.hypot(fr.yR[k], fr.yI[k]) / xm;
        expect(Number.isFinite(ratio)).toBe(true);
        expect(ratio).toBeGreaterThanOrEqual(fr.m[k] * FLOOR * (1 - 1e-9) - 1e-12);
        expect(ratio).toBeLessThanOrEqual(Math.max(fr.m[k], 1) * (1 + 1e-9) + 1e-12);
      }
    }
  });
  test('attenDb above 6 is rejected', () => {
    expect(() => HT.create({ attenDb: 12 })).toThrow(/attenDb/);
  });
});

describe('HarmonicTracker gain guard', () => {
  function runGuard(x, force) {
    const tr = HT.create(); const r = rng(3); const touched = [];
    for (let t = 0; t * HOP + HOP <= x.length; t++) {
      const xR = new Float64Array(BINS).map(() => r()); const xI = new Float64Array(BINS).map(() => r());
      const yR = xR.map((v) => v * 0.3); const yI = xI.map((v) => v * 0.3);
      const bR = Float64Array.from(yR); const bI = Float64Array.from(yI);
      tr.processFrame(x, t * HOP, xR, xI, yR, yI, force);
      touched.push({ changed: yR.some((v, k) => v !== bR[k]) || yI.some((v, k) => v !== bI[k]), guard: tr.state.guard });
    }
    return touched;
  }
  test('near-silent input: no change even with forced confidence', () => {
    const x = harmonic(() => 150, 0.3, 1e-4); // ~-86 dBFS
    const res = runGuard(x, { conf: 1, f0: 150 });
    expect(res.every((s) => !s.changed && s.guard === 'silent')).toBe(true);
  });
  test('clipped input: no change even with forced confidence', () => {
    const x = harmonic(() => 150, 0.3, 4).map((v) => Math.max(-1, Math.min(1, v)));
    const res = runGuard(x, { conf: 1, f0: 150 });
    expect(res.every((s) => !s.changed && s.guard === 'clipped')).toBe(true);
  });
  test('unvoiced (white noise) frames: no change', () => {
    const r = rng(5); const x = new Float32Array(SR * 0.5).map(() => 0.2 * (r() * 2 - 1));
    const res = runGuard(x);
    expect(res.filter((s) => s.changed).length).toBe(0);
  });
});

describe('DFN3 integration', () => {
  // Deterministic stand-in for the three ONNX parts (shape-correct).
  function stubRun() {
    return async (part, feeds) => {
      if (part === 'enc') {
        const F = feeds.feat_erb.dims[2];
        const erb = feeds.feat_erb.data;
        return { emb: erb, emb__dims: [1, F, 32], e0: erb, e0__dims: [1], e1: erb, e1__dims: [1], e2: erb, e2__dims: [1], e3: erb, e3__dims: [1], c0: erb, c0__dims: [1] };
      }
      const erb = feeds.emb.data; const F = feeds.emb.dims[1];
      if (part === 'erb_dec') { const m = new Float32Array(F * 32); for (let i = 0; i < m.length; i++) m[i] = 1 / (1 + Math.exp(-4 * erb[i])); return { m }; }
      const coefs = new Float32Array(F * 96 * 10); for (let i = 0; i < coefs.length; i += 10) coefs[i + 6] = 0.5; return { coefs };
    };
  }
  function input() {
    const r = rng(42); const v = harmonic((t) => 140 + 40 * Math.sin(3 * t), 1.5, 0.25);
    for (let i = 0; i < v.length; i++) v[i] += 0.03 * (r() * 2 - 1);
    return v;
  }
  const hash = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex');
  // Captured on main 8e6a302 with this exact stub + input (flag did not exist).
  const MAIN_SHA = '9c7d32f00000e73347d9b542527542a31ba5514817c5efef1ec41f6377ee6267';

  test('flag OFF (absent, false, or truthy non-true) is byte-identical to main', async () => {
    const a = await scope.runDeepFilterNet(input(), stubRun());
    const b = await scope.runDeepFilterNet(input(), stubRun(), { harmonicTracker: { enabled: false } });
    const c = await scope.runDeepFilterNet(input(), stubRun(), { harmonicTracker: { enabled: 'yes' } });
    expect(hash(a)).toBe(MAIN_SHA);
    expect(hash(b)).toBe(MAIN_SHA);
    expect(hash(c)).toBe(MAIN_SHA);
  });
  test('flag ON: changes output, same length, finite, deterministic', async () => {
    const x = input();
    const a = await scope.runDeepFilterNet(x, stubRun(), { harmonicTracker: { enabled: true } });
    const b = await scope.runDeepFilterNet(x, stubRun(), { harmonicTracker: { enabled: true } });
    expect(a.length).toBe(x.length);
    expect(a.every(Number.isFinite)).toBe(true);
    expect(hash(a)).toBe(hash(b));
    expect(hash(a)).not.toBe(MAIN_SHA);
  });
});
