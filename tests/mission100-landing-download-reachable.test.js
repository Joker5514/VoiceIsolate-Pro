/**
 * Mission-100: on main (8e6a302) the Landing Download button was not clickable
 * on desktop. Chromium geometry at 1280/1440/1920: #compareRow's overlay chrome
 * (absolute, 4 buttons wrapping to 60px) covered #downloadBtn, and the fixed
 * 53px transport dock covered controls scrolled to the bottom edge
 * (privacy-runtime + quick-clean smokes timed out on the click).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('Compare/export block keeps its chrome in flow at >=1280px', () => {
  expect(read('public/workspace-blocks.css')).toMatch(
    /@media \(min-width: 1280px\) \{\s*\/\*[\s\S]*?\*\/\s*body\.v3 #compareRow\.vip-block > \.vip-block-chrome \{\s*position: static;/,
  );
});

test('Landing scroll padding clears the fixed transport dock', () => {
  const m = read('public/landing-v3.css').match(/html:has\(body\.v3\) \{[^}]*scroll-padding-bottom:\s*(\d+)px/);
  expect(m).not.toBeNull();
  expect(Number(m[1])).toBeGreaterThanOrEqual(53 + 8);
});
