/**
 * Mission-100 shell guards (found by pnpm test:shell-qa on main 8e6a302):
 *  1. Landing v3 filled-red (#d90429) surfaces painted #061018 text = 3.65:1 (WCAG AA fail).
 *  2. premium-audio-control.css forced .tp-ab-label to display:inline-flex !important,
 *     overriding the [hidden] attribute on #abLabel (rendered while hidden).
 *  3. Engineer VU face SVG inherited light 'color' (1.08:1 vs the cream face).
 */
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const f = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [0, 2, 4].map((i) => parseInt(f.slice(i, i + 2), 16));
}
function lum([r, g, b]) {
  const c = [r, g, b].map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(a, b) {
  const [l1, l2] = [lum(hexToRgb(a)), lum(hexToRgb(b))].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

describe('mission-100 shell contrast + [hidden] guards', () => {
  test('every #d90429 fill in landing-v3.css carries AA-contrast text', () => {
    const css = read('public/landing-v3.css');
    const decls = css.match(/background:\s*#d90429;\s*color:\s*(#[0-9a-fA-F]{3,6})/g) || [];
    expect(decls.length).toBeGreaterThan(0);
    for (const d of decls) {
      const ink = d.match(/color:\s*(#[0-9a-fA-F]{3,6})/)[1];
      expect({ decl: d, ratio: +contrast(ink, '#d90429').toFixed(2) }).toEqual({ decl: d, ratio: expect.any(Number) });
      expect(contrast(ink, '#d90429')).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('no !important display rule on .tp-ab-label can beat the [hidden] attribute', () => {
    const css = read('public/app/premium-audio-control.css');
    const offenders = css.split('\n').filter((l) => /\.tp-ab-label(?!:not\(\[hidden\]\))[^{]*\{[^}]*display:\s*inline-flex\s*!important/.test(l));
    expect(offenders).toEqual([]);
    expect(read('public/app/index.html')).toMatch(/id="abLabel"[^>]*\bhidden\b/);
  });

  test('VU face SVG text inherits an ink color readable on the cream face', () => {
    const css = read('public/app/neural-console.css');
    const m = css.match(/\.nc-vu-face svg\s*\{[^}]*color:\s*(#[0-9a-fA-F]{3,6})/);
    expect(m).not.toBeNull();
    // Darkest stop of the face gradient is #e0cfa0.
    expect(contrast(m[1], '#e0cfa0')).toBeGreaterThanOrEqual(4.5);
  });
});
