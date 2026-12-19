'use strict';
const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const css = read('public/consensus-redesign.css');
const js = read('public/consensus-redesign.js');
const landing = read('public/index.html');
const engineer = read('public/app/index.html');

describe('consensus redesign layer', () => {
  test('both shells load css last-ish and js deferred', () => {
    for (const html of [landing, engineer]) {
      expect(html).toContain('consensus-redesign.css');
      expect(html).toContain('consensus-redesign.js');
      expect(html.indexOf('consensus-redesign.css')).toBeGreaterThan(html.indexOf('ui-polish.css'));
    }
  });
  test('matte obsidian + champagne hairline, no gold gradients/fills', () => {
    expect(css).toContain('#0B0C0E'); expect(css).toContain('#121418');
    expect(css).toContain('#C9B081'); expect(css).not.toMatch(/radial-gradient/);
    expect(css).toMatch(/--vip-rail:296px/); expect(css).toMatch(/--vip-header:48px/);
    expect(css).toMatch(/--vip-transport:64px/);
  });
  test('spectrogram + waveform both visible 78/22', () => {
    expect(css).toMatch(/#tab-spectrogram[^{]*\{[^}]*78%/);
    expect(css).toMatch(/#tab-waveform[^{]*\{[^}]*22%/);
  });
  test('logo lockup 28px, empty centerpiece 160px, mobile sheet 44px', () => {
    expect(css).toMatch(/\.vip-consensus-logo\{width:28px;height:28px/);
    expect(css).toContain('max-width:160px');
    expect(css).toContain('45dvh'); expect(css).not.toContain('80dvh'); expect(css).toContain('44px');
  });
  test('rail proxies existing controls, never triggers ML/process', () => {
    for (const id of ['presetSel','gateThresh','voiceIso','modelSelect','noiseReductionSlider','voiceLevelSlider'])
      expect(js).toContain(id);
    expect(js).not.toMatch(/MLWorker|runInference|Worker\(/);
    expect(js).toContain("dispatchEvent(new Event('input'");
  });
  test('11 explanations: 3 popovers + 8 guide articles', () => {
    expect((js.match(/data-help=/g) || []).length).toBe(3);
    const guide = js.match(/var GUIDE = \[([\s\S]*?)\];/)[1];
    expect((guide.match(/\['/g) || []).length).toBe(8);
  });
  test('hold-to-compare uses existing A/B buttons', () => {
    for (const id of ['tpAB','compareOriginalBtn','compareCleanedBtn']) expect(js).toContain(id);
    expect(js).toContain('pointerdown'); expect(js).toContain('pointerup');
  });
  test('one dock: peek reserves space, no duplicate preset select', () => {
    expect(js).not.toContain('id="vipConsensusMode"');
    expect(js).toContain('vipConsensusModeChip');
    expect(js).toContain('aria-expanded'); expect(js).toContain('aria-controls="vipConsensusDockBody"');
    expect(css).toMatch(/--vip-dock-peek:60px/);
    expect(css).toMatch(/data-sheet=peek\] \.vip-dock-body\{display:none\}/);
    expect(css).toMatch(/body\{padding-bottom:calc\(var\(--vip-dock-peek\) \+ var\(--vip-actionbar\) \+ env\(safe-area-inset-bottom/);
    expect(css).toMatch(/--vip-z-dock:220/); expect(css).toMatch(/--vip-z-popover:230/);
    expect(css).toMatch(/@media \(max-width:768px\)\{:root\{--vip-actionbar:61px\}\}/);
    expect(css).not.toMatch(/bottom:var\(--vip-transport\)/);
  });
  test('desktop dock reserves space, workstation padding reset cannot occlude rack', () => {
    // engineer-console.css: body.eng-console.ws{padding:0!important} would
    // otherwise erase the rail reservation and float the dock over MASTER OUTPUT.
    const ec = read('public/app/engineer-console.css');
    expect(ec).toMatch(/body\.eng-console\.ws\s*\{[^}]*padding:\s*0\s*!important/);
    expect(css).toMatch(/@media \(min-width:1100px\)\{body\{padding-right:calc\(var\(--vip-rail\) \+ 16px\)\}/);
    expect(css).toMatch(/body\.eng-console\.ws\{padding-right:calc\(var\(--vip-rail\) \+ 16px\)!important\}/);
  });
  test('no duplicate ids introduced in shells', () => {
    for (const html of [landing, engineer]) {
      const ids = [...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]);
      expect(ids.filter((v,i)=>ids.indexOf(v)!==i)).toEqual([]);
    }
  });
  test('Dec19 virtual-phone fixes', () => {
    expect(js).toContain('vipConsensusProcess'); expect(js).toContain('Ready — file loaded');
    expect(css).toContain('#memoryProfile'); expect(css).toContain('--vip-fill');
    expect(css).toContain('white-space:nowrap'); expect(css).toContain('flex-wrap:wrap!important');
  });
});
