'use strict';
/**
 * Deterministic synthetic speech for whisper-detection tests. No real voice data.
 * Four phrases; 'whisper' = noise-excited formants (no glottal pulse), 'voiced' =
 * 120 Hz pulse train through the same kind of formant filter. Background noise
 * is white + low-passed (pinkish) and scaled to an exact phrase SNR.
 */
const PHRASES = [[0.3, 1.4], [1.9, 3.0], [3.6, 4.9], [5.2, 5.8]];

function prng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s / 4294967296) * 2 - 1; };
}

const FORMANTS = {
  // Same narrow formants as the pass-4 reproduction (synth.cjs).
  narrow: [[700, 110, 1], [1220, 120, 0.7], [2600, 160, 0.4]],
  // Whispered vowels: formants shifted up and wider than phonated speech.
  whisper: [[850, 250, 1], [1500, 250, 0.8], [2800, 300, 0.6]],
  voiced: [[700, 110, 1], [1220, 120, 0.7], [2600, 160, 0.4]],
};

/**
 * @param {number} sr
 * @param {{ kind?: 'whisper'|'narrow'|'voiced'|'none', snrDb?: number|null, peak?: number, sec?: number, seed?: number }} o
 * @returns {{ x: Float32Array, clean: Float32Array, phrases: number[][] }}
 */
function makeSignal(sr, o = {}) {
  const sec = o.sec || 6;
  const n = Math.round(sr * sec);
  const r = prng(o.seed || 1234);
  const kind = o.kind || 'whisper';
  const clean = new Float32Array(n);
  if (kind !== 'none') {
    const fm = FORMANTS[kind];
    const st = fm.map(() => ({ y1: 0, y2: 0 }));
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      let v = 0;
      for (const [a, b] of PHRASES) if (t >= a && t < b) {
        const env = Math.pow(Math.sin((Math.PI * (t - a)) / (b - a)), 0.6) * (0.55 + 0.45 * Math.abs(Math.sin(2 * Math.PI * 3.5 * t)));
        let src;
        if (kind === 'voiced') {
          const f0 = 120 + 8 * Math.sin(2 * Math.PI * 0.7 * t);
          ph += f0 / sr; if (ph >= 1) ph -= 1;
          src = (ph < 0.4 ? 1 : -0.6) * 0.5 + 0.05 * r();
        } else src = r() * 0.6;
        let s = 0;
        for (let k = 0; k < fm.length; k++) {
          const [f, bw, g] = fm[k];
          const w = (2 * Math.PI * f) / sr; const rr = Math.exp((-Math.PI * bw) / sr);
          const a1 = -2 * rr * Math.cos(w); const a2 = rr * rr;
          const y = src * (1 - rr) - a1 * st[k].y1 - a2 * st[k].y2;
          st[k].y2 = st[k].y1; st[k].y1 = y; s += y * g;
        }
        v += env * s;
      }
      clean[i] = v;
    }
  }
  // Background noise
  const noise = new Float32Array(n);
  let lp = 0;
  for (let i = 0; i < n; i++) { const w = r(); lp = 0.98 * lp + 0.02 * w; noise[i] = w * 0.5 + lp * 4; }
  const pw = (arr, sel) => { let e = 0; let c = 0; for (let i = 0; i < arr.length; i++) if (sel(i)) { e += arr[i] * arr[i]; c++; } return e / Math.max(1, c); };
  const inPh = (i) => PHRASES.some(([a, b]) => i >= a * sr && i < b * sr);
  let gN = 0;
  if (o.snrDb != null) {
    const ps = kind === 'none' ? 1e-4 : pw(clean, inPh);
    gN = Math.sqrt(ps / (pw(noise, () => true) * Math.pow(10, o.snrDb / 10)));
  }
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = clean[i] + gN * noise[i];
  let pk = 0; for (const v of x) pk = Math.max(pk, Math.abs(v));
  const g = (o.peak || 0.3) / (pk || 1);
  for (let i = 0; i < n; i++) { x[i] *= g; clean[i] *= g; }
  return { x, clean, phrases: PHRASES };
}

function coverage(regions, iv) {
  return iv.map(([a, b]) => {
    let c = 0;
    for (const r of regions || []) c += Math.max(0, Math.min(b, r.end) - Math.max(a, r.start));
    return Math.min(1, c / (b - a));
  });
}

/** Seconds of regions outside the truth intervals. */
function outsideSec(regions, iv) {
  let tot = 0; let inside = 0;
  for (const r of regions || []) {
    tot += r.end - r.start;
    for (const [a, b] of iv) inside += Math.max(0, Math.min(b, r.end) - Math.max(a, r.start));
  }
  return tot - inside;
}

module.exports = { PHRASES, makeSignal, coverage, outsideSec };
