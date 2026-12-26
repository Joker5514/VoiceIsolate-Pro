/** Lane D Dec 26 2026: audit lows — Engineer skip link, stale server
 * header, unused @vercel/analytics dependency. */
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('Engineer Console has a skip link to a focusable workspace main', () => {
  const html = read('public/app/index.html');
  expect(html).toContain('<a class="ec-skip-link" href="#workspace">Skip to Engineer workspace</a>');
  expect(html).toContain('<main class="main-grid" id="workspace" tabindex="-1">');
  // Skip link is the first focusable element in <body>.
  const body = html.slice(html.indexOf('<body'));
  expect(body.indexOf('ec-skip-link')).toBeLessThan(body.indexOf('<button'));
  const css = read('public/app/engineer-console.css');
  expect(css).toMatch(/\.ec-skip-link:focus\s*\{\s*transform: translateY\(0\);/);
});

test('server header does not claim the stale v24 line', () => {
  expect(read('server.js')).not.toContain('VoiceIsolate Pro v24');
});

test('unused @vercel/analytics is not a dependency', () => {
  const pkg = JSON.parse(read('package.json'));
  expect(pkg.dependencies).not.toHaveProperty('@vercel/analytics');
  expect(pkg.devDependencies).not.toHaveProperty('@vercel/analytics');
});
