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
  test('only the active spectrogram or waveform panel is displayed', () => {
    expect(css).toMatch(/#vizCardBody #tab-spectrogram\.panel\.active/);
    expect(css).toMatch(/#vizCardBody \.panel\[data-viz-panel\]:not\(\.active\)\{display:none\}/);
    expect(css).not.toMatch(/#tab-spectrogram,#vizCardBody #tab-waveform\{display:block!important\}/);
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
    expect(ec).toMatch(/body\.eng-console\.ws\s*\{[^}]*padding:\s*0/);
    expect(css).toMatch(/@media \(min-width:1100px\)\{body\{padding-right:calc\(var\(--vip-rail\) \+ 16px\)\}/);
    expect(css).toMatch(/body\.eng-console\.ws\{padding-right:calc\(var\(--vip-rail\) \+ 16px\)\}/);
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
    expect(css).toContain('white-space:nowrap'); expect(css).toContain('flex-wrap:wrap');
  });
});

describe('ui/cleanup-audit layout + a11y guards', () => {
  test('landing reserves the desktop rail column but keeps the header full-bleed', () => {
    // landing-v3.css body.v3{padding:0} defeats the plain body reservation.
    expect(read('public/landing-v3.css')).toMatch(/body\.v3\s*\{[^}]*padding:\s*0/);
    expect(css).toMatch(/body\.v3\{padding-right:calc\(var\(--vip-rail\) \+ 16px\)\}/);
    // The rail starts below the header; narrowing the header clipped its links
    // at 1280/1440 (landing-header-geometry.test.js).
    expect(css).toMatch(/body\.v3>header\.titlebar\{margin-right:calc\(-1 \* \(var\(--vip-rail\) \+ 16px\)\)\}/);
    expect(landing).toContain('<header class="titlebar ps-titlebar v3-header">');
  });
  test('Signal Canvas view switch wraps beside the desktop rail', () => {
    expect(css).toContain('#unifiedSignalCanvas [data-header]{flex-wrap:wrap');
    expect(css).not.toMatch(/#unifiedSignalCanvas \[data-header\]\{flex-wrap:wrap!important/);
  });
  test('engineer pinned playback bar lift lives in ui-overhaul overrides, not dead layout rule', () => {
    expect(engineer).toContain('id="section-transport"');
    // Dec 28 audit P1-2: the consensus (@layer layout) lift could never beat
    // ui-overhaul (@layer overrides) and was deleted; the live lift is the
    // <=1199.98px transport bottom in ui-overhaul.css.
    expect(css).not.toMatch(/body\.eng-console #section-transport\.transport-card\{bottom:/);
    const overhaul = fs.readFileSync(path.join(__dirname, '../public/app/ui-overhaul.css'), 'utf8');
    expect(overhaul).toMatch(/details#section-transport\.card\.transport-card\.pac \{[\s\S]*?bottom: calc\(var\(--vip-field-nav-h\)/);
  });
  test('landing inference hint wraps on phones', () => {
    expect(css).toMatch(/@media \(max-width:600px\)\{\.ort-provider-hint\{white-space:normal/);
  });
  test('browse labels do not carry a disallowed role=button', () => {
    expect(landing).not.toMatch(/id="browseBtn"[^>]*role="button"/);
    expect(engineer).not.toMatch(/id="fileBtn"[^>]*role="button"/);
  });
  test('accessible names of upload zone and Clear Local Data include their visible text', () => {
    for (const html of [landing, engineer]) {
      const zone = html.match(/<div id="uploadZone"[^>]*aria-label="([^"]+)"/);
      expect(zone).not.toBeNull();
      const title = html.match(/<p class="upload-title">([^<]+)<\/p>/)[1];
      expect(zone[1].toLowerCase()).toContain(title.toLowerCase());
      expect(zone[1].toLowerCase()).toContain('browse files');
      const clear = html.match(/id="clearLocalDataBtn"[\s\S]*?aria-label="([^"]+)"/);
      expect(clear).not.toBeNull();
      expect(clear[1].toLowerCase()).toContain('clear local data');
    }
  });
  test('scrollable landing pipeline is keyboard focusable', () => {
    expect(landing).toMatch(/<ol class="v3-pipeline"[^>]*tabindex="0"/);
  });
  test('workspace block resize handles expose aria-valuenow before any resize', () => {
    const wb = read('src/presentation/WorkspaceBlocks.js');
    expect(wb).toContain("!block.heightHandle.hasAttribute('aria-valuenow')");
    expect(wb).toContain("!block.widthHandle.hasAttribute('aria-valuenow')");
  });
});
