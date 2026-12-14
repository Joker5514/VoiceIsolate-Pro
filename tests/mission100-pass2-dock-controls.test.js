/**
 * Mission-100 pass 2. Found on main 8e6a302 by the quick-clean / shell-qa smokes:
 *  - Landing #pauseBtn and #cancelProcessBtn live in the dock panel, which
 *    starts closed, so neither Pause nor Cancel was reachable from the bar.
 *    The bar Play already toggled pause but kept aria-label "Play".
 *  - Engineer compact header min-height was a bare 60px, not --titlebar-h.
 *  - Output master tick labels used --vip-text-dim over the white tick (AA fail).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('mission-100 pass 2: dock controls + tokens', () => {
  const landing = read('public/landing.js');

  test('bar Play reflects playback as an honest Play/Pause toggle', () => {
    const fn = landing.slice(landing.indexOf('const syncPlayToggle'));
    expect(fn).toMatch(/playing \? 'Pause \(Space\)' : 'Play \(Space\)'/);
    expect(fn).toMatch(/setAttribute\('aria-pressed', playing \? 'true' : 'false'\)/);
    expect(fn).toMatch(/mixer\?\.isPlaying\(\) \|\| mediaTransport\.isPlaying\(\)/);
  });

  test('Cancel is placed with Process on the collapsed bar', () => {
    const block = landing.slice(landing.indexOf('const placeProcess'), landing.indexOf('transport.addEventListener(\'toggle\', placeProcess)'));
    expect(block).toMatch(/\[ui\.processBtn, ui\.cancelProcessBtn\]/);
    expect(block).toMatch(/bar: document\.getElementById\('landingProcessBar'\)/);
  });

  test('compact Engineer header min-height keys off --titlebar-h', () => {
    const css = read('public/ui-polish.css');
    expect(css).toMatch(/html body\.eng-console \.hdr \{[^}]*min-height: var\(--titlebar-h, 48px\) !important;/);
    expect(css).not.toMatch(/min-height: 60px !important; height: auto !important;/);
  });

  test('Output tick labels do not use the dim token over the white tick', () => {
    const css = read('public/app/output-master.css');
    const rule = css.match(/#section-output \.vip-master-tick-label \{([^}]*)\}/);
    expect(rule).not.toBeNull();
    expect(rule[1]).not.toMatch(/color:\s*var\(--vip-text-dim\)/);
    expect(rule[1]).toMatch(/color:\s*var\(--vip-text-primary/);
  });
});
