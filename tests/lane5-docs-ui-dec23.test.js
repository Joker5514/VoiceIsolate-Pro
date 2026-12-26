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

test('privacy policy page exists, script-free, final (no draft markers), linked', () => {
  const page = read('public/privacy/index.html');
  expect(page).not.toMatch(/<script/);
  expect(page).not.toMatch(/Draft|pending review|not yet a final policy/i);
  expect(page).toMatch(/Effective December 26, 2026/);
  expect(page).toMatch(/speaker embeddings/i);
  expect(page).toMatch(/not uploaded to our servers, not\s+sold, and not shared/);
  expect(page).toMatch(/Clear Local Data/);
  expect(page).toMatch(/processed on your device/);
  expect(page).toMatch(/Google Drive/);
  expect(read('public/index.html')).toContain('href="/privacy/"');
  const vercel = JSON.parse(read('vercel.json'));
  // No SPA catch-all may swallow /privacy/ (removed Dec 26 2026); the bare
  // /privacy path redirects to the real page instead.
  expect((vercel.rewrites || []).find((r) => r.destination === '/index.html')).toBeUndefined();
  expect(vercel.redirects).toContainEqual(
    expect.objectContaining({ source: '/privacy', destination: '/privacy/' }),
  );
});

test('CSP: no unsafe-inline scripts on any path; blueprint/docs script-free', () => {
  const vercel = JSON.parse(read('vercel.json'));
  for (const h of vercel.headers) {
    const csp = h.headers.find((x) => x.key === 'Content-Security-Policy');
    if (csp) expect(csp.value.match(/script-src[^;]*/)[0]).not.toContain('unsafe-inline');
  }
  expect(read('server/securityHeaders.js')).not.toMatch(/LEGACY_INLINE/);
  expect(read('electron/vip-csp.cjs')).not.toMatch(/LEGACY_INLINE/);
  for (const f of ['public/blueprint/index.html', 'public/docs/claude-guide.html', 'public/privacy/index.html']) {
    expect(read(f)).not.toMatch(/<script/);
  }
  // The former blocker is gone: /app boot code lives in external files.
  const appHtml = read('public/app/index.html');
  expect(appHtml).not.toMatch(/<script type="importmap">/);
  expect(appHtml).toContain('src="./engineer-boot.js"');
});

test('local claims scoped to audio; optional cloud features disclosed', () => {
  const html = read('public/index.html');
  expect(html).not.toMatch(/>Zero Cloud</);
  expect(html).toMatch(/Zero Cloud Audio/);
  // Web origin sells/offers no paid plan, license, or sync (API undeployed);
  // landing must say so instead of implying billing features exist here.
  expect(html).toMatch(/Paid plans, license activation, and cloud sync are not sold or offered on this website/);
  expect(html).not.toMatch(/billing features only contact/i);
});

test('UI lows: Controls tab contrast + primary 44px targets', () => {
  const css = read('public/stems-overhaul.css');
  const edge = css.match(/\.vip-hoverbox-edge \{([^}]*)\}/)[1];
  expect(edge).toMatch(/min-width: 112px/);
  expect(edge).toMatch(/min-height: 44px/);
  expect(edge).toMatch(/opacity: \.92/);
  expect(css).toMatch(/#processBtn, html body\.v3 #downloadBtn,[\s\S]{0,80}min-height: 44px/);
});
