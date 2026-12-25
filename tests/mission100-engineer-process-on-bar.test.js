/**
 * Mission-100: on main (8e6a302) the Engineer transport dock restores closed
 * by default (app.js section-transport), and pinEngineerDock appended
 * #processBtn into #pacProcessSlot inside the collapsed panel. At 1440x1000
 * after upload, #processBtn measured 0x0 (privacy-runtime Engineer journey
 * timed out: "element is not visible"). Stems fixed the same bug in 155f72c.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

test('Engineer dock summary carries a bar slot for Process', () => {
  const html = read('public/app/index.html');
  const summary = html.match(/<summary class="vip-section-summary pac-bar"[\s\S]*?<\/summary>/);
  expect(summary).not.toBeNull();
  expect(summary[0]).toMatch(/id="pacProcessBar"/);
});

test('pinEngineerDock keeps Process on the visible bar, open or closed', () => {
  const js = read('public/app/engineer-console.js');
  const fn = js.slice(js.indexOf('function pinEngineerDock'), js.indexOf('function installPanelResize'));
  expect(fn).toMatch(/getElementById\('pacProcessBar'\)/);
  // fde6cd4: inside the expanded panel Process sat below the scroll fold
  // on phones, so it stays on the always-visible bar in both states.
  expect(fn).toMatch(/const target = barSlot \|\| slot;/);
  expect(fn).toMatch(/addEventListener\('toggle', placeProcess\)/);
  // never an unconditional move into the collapsed slot
  expect(fn).not.toMatch(/if \(slot && btn && !slot\.contains\(btn\)\) slot\.append\(btn\);/);
});
