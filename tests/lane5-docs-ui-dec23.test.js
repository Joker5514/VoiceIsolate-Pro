/** Lane 5 Dec 23 2026: mono route label, privacy draft, CSP scope, claims, UI lows. */
'use strict';
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { routeModeLabel } = require('../src/core/HybridRoute.js');

test('mono file is never labelled as Music/HTD lane', () => {
  expect(routeModeLabel('music', 1)).toMatch(/mono file.*Speech\/Noise lane \(BSRNN\)/);
  expect(routeModeLabel('music', 1)).not.toMatch(/HTD_11k opt-in lane/);
  expect(routeModeLabel('auto', 1)).toMatch(/mono file.*BSRNN/);
  expect(routeModeLabel('music', 2)).toMatch(/HTD_11k opt-in lane for stereo/);
  expect(routeModeLabel('music', null)).toMatch(/mono files stay on BSRNN/);
  expect(routeModeLabel('speech-noise', 1)).toMatch(/Speech\/Noise/);
  const landing = read('public/landing.js');
  expect(landing).toMatch(/routeModeLabel\(routeMode, loadedChannels\)/);
  expect(landing).toMatch(/vip:fileImported/);
});

test('privacy draft page exists, script-free, owner-review marked, linked', () => {
  const page = read('public/privacy/index.html');
  expect(page).not.toMatch(/<script/);
  expect(page).toMatch(/Draft .* pending review by Randy Jordan/);
  expect(page).toMatch(/processed on your device/);
  expect(page).toMatch(/Google Drive/);
  expect(read('public/index.html')).toContain('href="/privacy/"');
  const vercel = JSON.parse(read('vercel.json'));
  expect(vercel.rewrites[0].source).toContain('privacy/');
});

test('CSP: unsafe-inline scripts scoped to /app only; blueprint/docs script-free', () => {
  const vercel = JSON.parse(read('vercel.json'));
  const legacy = vercel.headers.find((h) => h.source.includes('app') && h.source.includes('(?:/.*)?'));
  const legacyCsp = legacy.headers.find((h) => h.key === 'Content-Security-Policy').value;
  expect(legacy.source).not.toMatch(/blueprint|docs/);
  expect(legacyCsp).toMatch(/script-src[^;]*'unsafe-inline'/); // /app boot inline scripts remain
  const strict = vercel.headers.find((h) => h.source.startsWith('/((?!api/)'));
  const strictCsp = strict.headers.find((h) => h.key === 'Content-Security-Policy').value;
  expect(strictCsp.match(/script-src[^;]*/)[0]).not.toContain('unsafe-inline');
  expect(read('server/securityHeaders.js')).toMatch(/LEGACY_INLINE_PREFIXES = \['\/app'\]/);
  for (const f of ['public/blueprint/index.html', 'public/docs/claude-guide.html', 'public/privacy/index.html']) {
    expect(read(f)).not.toMatch(/<script/);
  }
  // Blocker pinned: /app still has inline scripts, so its exception stays.
  expect(read('public/app/index.html')).toMatch(/<script type="importmap">/);
});

test('local claims scoped to audio; optional cloud features disclosed', () => {
  const html = read('public/index.html');
  expect(html).not.toMatch(/>Zero Cloud</);
  expect(html).toMatch(/Zero Cloud Audio/);
  expect(html).toMatch(/optional sign-in, Drive transfer, or billing/i);
});

test('UI lows: Controls tab contrast + primary 44px targets', () => {
  const css = read('public/stems-overhaul.css');
  const edge = css.match(/\.vip-hoverbox-edge \{([^}]*)\}/)[1];
  expect(edge).toMatch(/min-width: 112px/);
  expect(edge).toMatch(/min-height: 44px/);
  expect(edge).toMatch(/opacity: \.92/);
  expect(css).toMatch(/#processBtn, html body\.v3 #downloadBtn,[\s\S]{0,80}min-height: 44px/);
});
