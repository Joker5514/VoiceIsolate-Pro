/**
 * Mission-100: at 1024px the sticky .ec-rack-nav (2-3 wrapped rows) covered all
 * 67 slider lock buttons after scrollIntoView, because the rack's scroll-padding-top
 * was a fixed 56px (shell-qa auditLocks: 0/67 toggled on main 8e6a302).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'app', 'engineer-console.js'), 'utf8');

test('rack nav publishes its real height as the scroller scroll-padding-top', () => {
  expect(js).toMatch(/colRack\.insertBefore\(nav, colRack\.firstChild\);\s*syncRackNavScrollPadding\(nav\);/);
  const fn = js.slice(js.indexOf('function syncRackNavScrollPadding'));
  expect(fn).toMatch(/scrollPaddingTop\s*=/);
  // The observer also watches the scroller (unstick on short racks), so it is held in a variable.
  expect(fn).toMatch(/new ResizeObserver\(apply\)/);
  expect(fn).toMatch(/\.observe\(nav\)/);
});
