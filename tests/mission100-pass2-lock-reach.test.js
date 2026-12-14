/**
 * Mission-100 pass 2: every slider lock must stay reachable (auditLocks 67/67).
 * Regression guards for the three occlusions measured on main 8e6a302:
 *  - 390/768: the open fixed transport dock covered locks scrolled into view.
 *  - 1024x900: the sticky rack nav plus its scroll padding was taller than the
 *    ~92px rack, pushing scrolled-to locks under the session column.
 *  - 1920: the >=1800px two-column split gave 137px cells to a ~286px rack,
 *    so rows overflowed ~32px and locks were overlapped or clipped.
 * Browser proof: scripts/shell-qa-smoke.cjs auditLocks at each width.
 */
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

describe('mission-100 pass 2: lock reachability', () => {
  const js = read('public/app/engineer-console.js');
  const css = read('public/app/engineer-console.css');

  test('fixed dock reserves scroll-padding-bottom equal to its height', () => {
    const m = js.match(/function syncDockScrollPadding\(card\)\s*{([\s\S]*?)\n {2}}\n/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/scrollPaddingBottom/);
    expect(m[1]).toMatch(/ResizeObserver/);
    expect(js).toMatch(/syncDockScrollPadding\(/);
  });

  test('rack nav unsticks when it would eat >40% of a short rack scroller', () => {
    const m = js.match(/function syncRackNavScrollPadding\(nav\)\s*{([\s\S]*?)\n {2}}\n/);
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/clientHeight \* 0\.4/);
    expect(m[1]).toMatch(/dataset\.unstick = '1'/);
    expect(css).toMatch(/\.ec-rack-nav\[data-unstick="1"\]\s*{\s*position:\s*static;/);
  });

  test('ultrawide two-column split is gated on the rack container width', () => {
    expect(css).toMatch(/\.ec-col-rack\s*{\s*container:\s*ec-rack \/ inline-size;/);
    const split = css.match(/@container ec-rack \(min-width: 400px\)\s*{\s*body\.eng-console \.ec-col-rack \.slider-panel\s*{[^}]*grid-template-columns:\s*1fr 1fr/);
    expect(split).not.toBeNull();
    // No ungated viewport-only split may remain.
    const ungated = css.match(/@media \(min-width: 1800px\)\s*{\s*body\.eng-console\s*{[^}]*}\s*body\.eng-console \.ec-col-rack \.slider-panel/);
    expect(ungated).toBeNull();
  });
});

describe('mission-100 pass 2: AA contrast fixes found by shell-qa', () => {
  const om = read('public/app/output-master.css');
  const st = read('public/app/slider-theme.css');
  test('master tick paints its mark on ::before so the dB label has no translucent white box behind it', () => {
    const base = om.match(/#section-output \.vip-master-tick\s*{([^}]*)}/);
    expect(base).not.toBeNull();
    expect(base[1]).not.toMatch(/background/);
    const major = om.match(/#section-output \.vip-master-tick\.is-major\s*{([^}]*)}/);
    expect(major[1]).not.toMatch(/background/);
    expect(om).toMatch(/\.vip-master-tick::before\s*{[^}]*background:\s*rgba\(255, 255, 255, 0\.35\)/);
  });
  test('active filter chip text is not the 4.41:1 --vip-rt', () => {
    const m = st.match(/\.slider-filter-chip\[aria-pressed="true"\]\s*{([^}]*)}/);
    expect(m).not.toBeNull();
    expect(m[1]).not.toMatch(/color:\s*var\(--vip-rt\)/);
    expect(m[1]).toMatch(/color:\s*#ff4d6d/);
  });
});
