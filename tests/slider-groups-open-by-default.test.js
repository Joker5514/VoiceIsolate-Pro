/**
 * Slider groups open by default (full-size boxes).
 *
 * The Engineer rack used to ship with five of its eight slider groups
 * collapsed, so a user landing on the page saw small closed boxes and had
 * to open each group to reach its sliders. The default is now: every
 * slider group open, sliders reachable immediately, on every surface.
 * That default lives in exactly one place — app.js
 * _initCollapsibleSections() defaultOpen — which re-decides every section
 * at boot; the markup `open` attributes are only the pre-init flash
 * (PR #988 changed the markup alone and the live page stayed collapsed).
 * The boot code must not force-close a slider group either — only the
 * whisper-hunter tool panel stays collapsed (it is not a slider group).
 *
 * Static guards (markup + boot code), same style as the shell layout
 * guards: parse, don't substring-match behaviour.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'public/app/index.html'), 'utf8');
const consoleJs = fs.readFileSync(
  path.join(ROOT, 'public/app/engineer-console.js'),
  'utf8',
);
const appJs = fs.readFileSync(path.join(ROOT, 'public/app/app.js'), 'utf8');

const SLIDER_GROUPS = [
  'section-gate',
  'section-eq',
  'section-dynamics',
  'section-spectral',
  'section-advanced',
  'section-output',
  'section-separation',
  'tab-extreme-group',
];

// Strip /* */ comments so a commented-out id can't satisfy the checks.
function code(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '');
}

describe('slider groups open by default', () => {
  test('every slider group carries open in the Engineer markup', () => {
    for (const id of SLIDER_GROUPS) {
      const tag = new RegExp(
        `<details[^>]*\\bid=["']${id}["'][^>]*\\bopen\\b`,
      );
      expect(indexHtml).toMatch(tag);
    }
  });

  test('boot code does not force-close any slider group', () => {
    const src = code(consoleJs);
    const call = src.match(/collapseUnlessOpen\(\[([\s\S]*?)\]\)/);
    expect(call).not.toBeNull();
    const collapsed = call[1];
    for (const id of SLIDER_GROUPS) {
      expect(collapsed).not.toContain(`#${id}`);
    }
    // The one panel that stays collapsed is the whisper-hunter tool,
    // not a slider group.
    expect(collapsed).toContain('#section-whisper-hunter');
  });

  test('runtime default opens every slider group (and the rack) on all surfaces', () => {
    // The markup `open` attributes are only the pre-init flash: app.js
    // _initCollapsibleSections() re-decides every section at boot from
    // its defaultOpen set (or a stored localStorage toggle). PR #988
    // changed the markup only and the live page stayed collapsed — this
    // test pins the authority that actually governs the fresh-load state.
    const src = code(appJs);
    const block = src.match(/const defaultOpen = new Set\(([\s\S]*?)\n {4}\);/);
    expect(block).not.toBeNull();
    const lists = block[1].match(/\?\s*\[([\s\S]*?)\]\s*:\s*\[([\s\S]*?)\]/);
    expect(lists).not.toBeNull();
    const [, mobileList, desktopList] = lists;
    for (const list of [mobileList, desktopList]) {
      for (const id of [...SLIDER_GROUPS, 'section-presets']) {
        expect(list).toContain(`'${id}'`);
      }
      // The whisper-hunter tool panel is not a slider group: it stays
      // collapsed on every surface.
      expect(list).not.toContain("'section-whisper-hunter'");
    }
  });
});
