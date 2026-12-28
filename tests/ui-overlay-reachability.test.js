/**
 * Source guards for the Dec 26/27 overlay, spectrogram, slider, and
 * download-link UI defects. Browser geometry is covered by
 * scripts/overlay-reachability-probe.cjs.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

const overhaul = read('public/app/ui-overhaul.css');
const consensus = read('public/consensus-redesign.css');
const engineerHtml = read('public/app/index.html');
const visuals = read('public/app/visuals-bootstrap.js');
const videoExport = read('src/pipeline/video-export.js');
const sliderTheme = read('public/app/slider-theme.css');
const styleCss = read('public/app/style.css');
const engineerCss = read('public/app/engineer-console.css');
const uploadWiring = read('src/presentation/UploadWiring.js');
const dsTokens = read('public/app/ds-tokens.css');

function importantCount(css) {
  return (css.match(/!important/g) || []).length;
}

describe('overlay CSS cascade and dock reservation', () => {
  test('cascade layers are declared before component sheets', () => {
    const layers = read('public/app/css-layers.css');
    const html = read('public/app/index.html');
    expect(layers).toMatch(/@layer reset, tokens, components, layout, overrides;/);
    expect(html.indexOf('css-layers.css')).toBeGreaterThan(-1);
    expect(html.indexOf('css-layers.css')).toBeLessThan(html.indexOf('precision-studio.css'));
    expect(overhaul).toMatch(/VIP_LAYER_WRAPPED overrides/);
    expect(overhaul).toMatch(/@layer overrides/);
  });

  test('ui-overhaul.css drops the 724-flag !important war', () => {
    expect(importantCount(overhaul)).toBeLessThan(80);
  });

  test('dock reserve is a measured custom property, not a frozen 330px pad', () => {
    const js = read('public/app/engineer-console.js');
    expect(js).toMatch(/--vip-dock-reserve/);
    expect(code(overhaul)).toMatch(/var\(--vip-dock-reserve/);
    expect(code(overhaul)).not.toMatch(/scroll-padding-bottom:\s*330px/);
    expect(code(overhaul)).not.toMatch(/html body\.eng-console \{\s*--vip-dock-reserve:/);
  });

  test('workstation columns keep sticky/scroll instead of forced static overflow', () => {
    const css = code(overhaul);
    expect(css).not.toMatch(/html body\.eng-console \.ec-col[\s\S]{0,400}position:\s*static\s*!important/);
    expect(css).toMatch(/@media \(min-width:\s*1024px\) and \(min-height:\s*560px\)/);
    expect(css).toMatch(/body\.eng-console\.ws \.ec-col[\s\S]{0,240}overflow-y:\s*auto/);
  });

  test('workstation sized panels keep an internal scroll body', () => {
    expect(code(overhaul)).toMatch(/details\.vip-section\[data-vip-sized\]\[open\] > \.vip-section-body[\s\S]{0,160}overflow-y:\s*auto/);
  });

  test('desktop overlay chrome is not forced in-flow at every width', () => {
    const css = code(overhaul);
    expect(css).not.toMatch(/html body\.eng-console \.vip-block > \.vip-block-chrome \{\s*position:\s*static\s*!important/);
  });

  test('fixed docks reserve enough bottom space and do not freeze scroll-padding', () => {
    const css = code(overhaul);
    expect(css).not.toMatch(/scroll-padding-bottom:\s*330px\s*!important/);
    expect(css).toMatch(/--vip-dock-reserve/);
    expect(css).toMatch(/padding-bottom:\s*calc\(var\(--vip-dock-reserve/);
  });

  test('field nav height matches the 64px dock token used by transport lift', () => {
    expect(code(overhaul)).toMatch(/--vip-field-nav-h:\s*64px/);
    expect(code(overhaul)).toMatch(/bottom:\s*calc\(var\(--vip-field-nav-h\)/);
  });
});

describe('spectrogram and waveform visibility', () => {
  test('consensus CSS no longer forces both viz panels to display:block', () => {
    expect(consensus).not.toMatch(/#tab-spectrogram,#vizCardBody #tab-waveform\{display:block!important\}/);
    expect(consensus).not.toMatch(/#vizCardBody #tab-spectrogram,#vizCardBody #tab-waveform\{display:block!important\}/);
  });

  test('inactive viz panels are hidden and ARIA state is written by the tab driver', () => {
    expect(visuals).toMatch(/aria-hidden/);
    expect(visuals).toMatch(/\.hidden\s*=/);
    expect(engineerHtml).toMatch(/id="tab-waveform"[^>]*aria-hidden="true"/);
    expect(engineerHtml).toMatch(/id="tab-spectrogram"[^>]*aria-hidden="false"/);
  });

  test('gallery mode keeps one selected and Tab-reachable visualization tab', () => {
    expect(visuals).toMatch(/_viewMode === 'gallery'[\s\S]{0,500}aria-selected',\s*on \? 'true' : 'false'/);
    expect(visuals).not.toMatch(/_viewMode === 'gallery'[\s\S]{0,400}aria-selected',\s*'false'/);
  });
});

describe('slider track, preset chip, download link', () => {
  test('dsp-slider paints a visible track instead of a lone knob', () => {
    expect(sliderTheme).toMatch(/input\[type="range"\]\.dsp-slider[\s\S]{0,500}linear-gradient/);
    expect(code(overhaul)).not.toMatch(/html body\.eng-console input\[type="range"\] \{[^}]*background:\s*transparent\s*!important/);
  });

  test('preset chip can show Voice Clarity without a 90px ellipsis clip', () => {
    expect(consensus).toMatch(/\.vip-mode-chip\{[^}]*white-space:\s*normal/);
    expect(consensus).not.toMatch(/\.vip-mode-chip\{[^}]*text-overflow:ellipsis/);
  });

  test('offerDownloadLink opens details, scrolls clear of docks, and focuses', () => {
    expect(videoExport).toMatch(/DETAILS/);
    expect(videoExport).toMatch(/scrollIntoView/);
    expect(videoExport).toMatch(/scroll-margin-bottom|scrollMarginBottom|dockReserve|unobstruct/);
    expect(videoExport).toMatch(/focus/);
  });

  test('fallback download link uses champagne gold instead of UA blue', () => {
    expect(code(overhaul)).toMatch(/#procDownloadFallbackLink:link[\s\S]*color:\s*#F1D69A/);
    expect(code(overhaul)).toMatch(/#procDownloadFallbackLink:visited[\s\S]*color:\s*#F1D69A/);
    expect(code(overhaul)).toMatch(/#procDownloadFallbackLink:hover[\s\S]*color:\s*#FFFFFF/);
    expect(code(overhaul)).not.toMatch(/#procDownloadFallbackLink[^{]*\{[^}]*!important/);
  });
});

describe('medium UI and a11y cleanup', () => {
  test('search placeholder is short enough for the rack column', () => {
    expect(engineerHtml).toMatch(/id="sliderSearch"[^>]*placeholder="Search controls"/);
  });

  test('Save buttons can wrap on narrow viewports', () => {
    expect(engineerCss).not.toMatch(/save-row > \.vip-section-body > \.btn \{[^}]*min-width:\s*max-content/);
    expect(styleCss).not.toMatch(/\.actions-row \.btn\{[^}]*min-width:max-content/);
  });

  test('file input z-index sits on the documented scale', () => {
    expect(styleCss).not.toMatch(/z-index:\s*2147483646/);
    expect(uploadWiring).not.toMatch(/2147483646/);
    expect(dsTokens).toMatch(/--z-file-input:/);
  });

  test('visualization canvases expose accessible names', () => {
    for (const id of ['spectroCanvas', 'waveCanvas', 'engineerWaveCanvas', 'engineerSpecCanvas', 'diarCanvas']) {
      expect(engineerHtml).toMatch(new RegExp(`id="${id}"[^>]*aria-label="[^"]+"`));
    }
  });

  test('viz action buttons are not nested inside the card summary', () => {
    const summary = engineerHtml.match(/<summary class="vip-section-summary viz-hdr">[\s\S]*?<\/summary>/);
    expect(summary).not.toBeNull();
    expect(summary[0]).not.toMatch(/<button/);
    expect(engineerHtml).toMatch(/class="viz-actions"/);
  });

  test('skip link still targets the Engineer workspace landmark', () => {
    expect(engineerHtml).toMatch(/class="ec-skip-link" href="#workspace"/);
    expect(engineerHtml).toMatch(/<main class="main-grid" id="workspace"/);
    const skipAt = engineerHtml.indexOf('ec-skip-link');
    const workspaceAt = engineerHtml.indexOf('id="workspace"');
    expect(skipAt).toBeGreaterThan(-1);
    expect(workspaceAt).toBeGreaterThan(skipAt);
  });
});
