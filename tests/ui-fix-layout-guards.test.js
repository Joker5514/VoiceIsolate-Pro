/**
 * Layout / source guards for the UI fix (fixes 1, 2, 5 §6.3).
 *
 * Pins the disclosure, the corrected version headers, the Landing
 * two-column grid, the Engineer rack-left reflow, and the debug-panel
 * stacking decision — all as source guards, since there is no Chrome
 * binary in this VM for a live layout check.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/** Strip comments so prose examples never satisfy a guard. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

const engineerHtml = read('public/app/index.html');
const engineerCss = read('public/app/engineer-console.css');
const landingHtml = read('public/index.html');
const landingCss = read('public/landing-v3.css');
const workspaceBlocksCss = read('public/workspace-blocks.css');
const uiOverhaulCss = read('public/app/ui-overhaul.css');
const neuralConsoleCss = read('public/app/neural-console.css');
const debugCss = read('public/app/debug-menu.css');
const overlayCss = read('public/app/processing-overlay.css');
const presetCalibration = read('src/core/PresetCalibration.js');
const outputMasterCss = read('public/app/output-master.css');
const outputMasterJs = read('src/presentation/OutputMaster.js');
const sliderThemeCss = read('public/app/slider-theme.css');
const panelResizeJs = read('src/presentation/PanelResize.js');
const dspSliderJs = read('src/presentation/DspSlider.js');
const appJs = read('public/app/app.js');
const visualsBootstrapJs = read('public/app/visuals-bootstrap.js');
const workspaceBlocksJs = read('src/presentation/WorkspaceBlocks.js');
const sliderMapJs = read('public/app/slider-map.js');

function duplicateIds(html) {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  return ids.filter((v, i) => ids.indexOf(v) !== i);
}

describe('provisional disclosure (fix 1)', () => {
  test('the disclosure sits between the presets header and the preset grid', () => {
    const headAt = engineerHtml.indexOf('class="presets-head"');
    const discAt = engineerHtml.indexOf('id="standardDefaultDisclosure"');
    const gridAt = engineerHtml.indexOf('class="presets-grid"');
    expect(headAt).toBeGreaterThan(-1);
    expect(discAt).toBeGreaterThan(headAt);
    expect(gridAt).toBeGreaterThan(discAt);
  });

  test('the disclosure names Voice Clarity as the canonical provisional default', () => {
    expect(engineerHtml).toMatch(/id="standardDefaultDisclosure"[\s\S]*?Canonical default: Voice Clarity — provisional, pending\s+validation on external music beds\./);
    expect(engineerCss).toContain('.standard-default-disclosure');
  });

  test('the canonical default is still provisional in the core module', () => {
    expect(presetCalibration).toContain("STANDARD_DEFAULT_STATUS = 'provisional'");
  });
});

describe('version headers (fix 2)', () => {
  const files = [
    'public/app/ai-intelligence.js',
    'public/app/batch-orchestrator.js',
    'public/app/dsp-core.js',
    'public/app/dsp-worker.js',
    'public/app/pipeline-state.js',
    'public/app/ring-buffer.js',
    'public/app/paywall.js',
    'public/app/diarization-timeline.js',
    'public/app/batch-processor.js',
    'public/app/revenuecat.js',
  ];
  test.each(files)('%s says v25.0.2 and has no v24 header', (f) => {
    const src = read(f);
    expect(src).toContain('v25.0.2');
    expect(src).not.toMatch(/v24(\.0)?\b/);
  });
});

describe('Landing layout (fix 5 §6.1)', () => {
  test('no duplicated IDs in either HTML shell', () => {
    expect(duplicateIds(landingHtml)).toEqual([]);
    expect(duplicateIds(engineerHtml)).toEqual([]);
  });

  test('two-column grid starts at 861px with main + sidebar tracks', () => {
    const block = landingCss.match(/@media \(min-width: 861px\) \{[\s\S]*?\n\}/);
    expect(block).not.toBeNull();
    expect(block[0]).toMatch(/grid-template-columns:\s*minmax\(0, 1\.55fr\)\s*minmax\(320px, 0\.85fr\)/);
    // The old 1280px session-column layout is gone.
    expect(landingCss).not.toContain('grid-template-columns: minmax(340px, 400px)');
  });

  test('every grid-targeted selector matches a real grid item (parse-level)', () => {
    // The old guard only checked the CSS text contained the selectors
    // (.toContain('.v3-workspace > #enhancePanel')) — and it PASSED while
    // the rules were dead: #enhancePanel is nested inside .v3-tilt-host,
    // #landingTransport inside #enhancePanel, and the transport is
    // reparented to document.body at runtime anyway (landing.js). So parse
    // the DOM and the CSS and compute what actually matches.
    const dom = new JSDOM(landingHtml);
    const workspace = dom.window.document.querySelector('.v3-workspace');
    expect(workspace).not.toBeNull();

    // Grid items are the workspace's direct children, expanding any
    // display:contents wrapper. Which wrappers those are comes from the
    // CSS itself, not from a hardcoded class list.
    const contentsSelectors = [...code(landingCss).matchAll(/([^{}]+)\{\s*display:\s*contents\s*;/g)]
      .map((m) => m[1].trim())
      .filter(Boolean);
    expect(contentsSelectors.length).toBeGreaterThan(0);
    const gridItems = [];
    for (const child of workspace.children) {
      const transparent = contentsSelectors.some((sel) => {
        try { return child.matches(sel); } catch { return false; }
      });
      if (transparent) gridItems.push(...child.children);
      else gridItems.push(child);
    }

    // Every `body.v3 .v3-workspace > X` selector in the 861px block must
    // match one of those grid items — otherwise the rule can never apply.
    const block = landingCss.match(/@media \(min-width: 861px\) \{[\s\S]*?\n\}/);
    expect(block).not.toBeNull();
    const targets = [...code(block[0]).matchAll(/\.v3-workspace\s*>\s*([#.][\w-]+)\s*\{/g)]
      .map((m) => m[1]);
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      const matched = gridItems.some((el) => {
        try { return el.matches(target); } catch { return false; }
      });
      expect(matched).toBe(true);
    }
  });

  test('stems are two side-by-side cards with the wave below', () => {
    expect(code(landingCss)).toMatch(/body\.v3 \.v3-lane--bg \{\s*grid-column: 2;/);
    expect(code(landingCss)).toMatch(/body\.v3 \.v3-lanes__wave \{\s*grid-column: 1 \/ -1;\s*grid-row: 2;/);
  });

  test('narrow stems lanes stack full-width (no implicit second column)', () => {
    // Phone screenshots (Dec 8): the background lane stayed pinned to
    // grid-column 2 after the grid collapsed to one column, so it landed
    // in an implicit second column squeezed beside the voice lane — the
    // two sliders read as one doubled track. The base side-by-side rules
    // above still stand; this pins the narrow reset.
    expect(code(landingCss)).toMatch(
      /@media \(max-width: 640px\) \{[\s\S]*?body\.v3 \.v3-lane--bg \{\s*grid-column: 1;\s*grid-row: 2;/,
    );
  });

  test('narrow stems hides nested lane/wave chrome when expanded', () => {
    // The voice lane, background lane, and wave are sub-blocks of the
    // mixer; each injects its own Collapse/Maximize row — eight 44px
    // buttons piled over the sliders on a phone. Only the mixer's own
    // chrome stays; a collapsed lane keeps its chrome so it can expand.
    expect(code(workspaceBlocksCss)).toMatch(
      /@media \(max-width: 640px\) \{[\s\S]*?\.v3-lane:not\(\.vip-block--collapsed\) > \.vip-block-chrome[\s\S]*?display: none;/,
    );
  });

  test('narrow neural-console tabs shrink to fit a phone viewport', () => {
    // The three mode tabs' min-content (~380px at base padding) exceeds a
    // phone viewport, and body overflow-x:hidden clips the page's right
    // edge with it (FORENSIC, the LOCAL DSP badge).
    expect(code(neuralConsoleCss)).toMatch(
      /@media \(max-width: 640px\) \{[\s\S]*?body\.eng-console\.neural-console \.nc-tab \{\s*padding: 10px 12px;/,
    );
  });

  test('narrow engineer grid is one column without the workstation class', () => {
    // The <=780px single-column rule must not require .ws: the Engineer
    // page only adds .ws on desktops (min-width 1024px), so on phones the
    // grid stacks by this rule alone. (A .ws-scoped narrow rule was tried
    // Dec 8 and never matched live.)
    expect(code(engineerCss)).toMatch(
      /@media \(max-width: 780px\) \{[\s\S]*?body\.eng-console \.main-grid\.ec-grid \{\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
  });

  test('narrow engineer columns keep their labels clear of floating chrome', () => {
    // Live phone check (Dec 8): the stage/session columns' overlay chrome
    // (a lone MAXIMIZE button) floats over the header label row and covers
    // the right-aligned micro label (WAVEFORM SCOPE, INPUT BUS). On phones
    // the chrome goes back in flow at the top of the column. The selector
    // must not require .ws — the Engineer page only adds .ws on desktops
    // (min-width 1024px), so a .ws-scoped rule never matches on a phone.
    expect(code(workspaceBlocksCss)).toMatch(
      /@media \(max-width: 780px\) \{[\s\S]*?body\.eng-console \.ec-col-stage\.vip-block--overlay > \.vip-block-chrome[\s\S]*?\{\s*position: static;/,
    );
  });

  test('transport targets are 40px with a 56px Play button', () => {
    expect(code(landingCss)).toMatch(/\.v3-workspace \.v3-transport \.v3-play \{\s*width: 56px;\s*height: 56px;/);
  });

  test('no sticky CTA remains: Process lives in the transport dock', () => {
    // Randy's call (2026-12-02): Process lives in the transport dock. The
    // .v3-sticky-cta container is gone — no empty bar holding only a hidden
    // Cancel — and its grid + sticky rules go with it. #processBtn starts
    // inside #landingProcessSlot; #cancelProcessBtn sits beside it in the
    // same Processing group; placeProcess() still moves Process to the
    // collapsed bar on init, unchanged.
    expect(landingHtml).not.toContain('v3-sticky-cta');
    expect(code(landingCss)).not.toContain('v3-sticky-cta');
    const slot = landingHtml.match(/<div[^>]*id="landingProcessSlot"[^>]*>[\s\S]*?<\/div>/);
    expect(slot).not.toBeNull();
    expect(slot[0]).toContain('id="processBtn"');
    const slotAt = landingHtml.indexOf('id="landingProcessSlot"');
    const cancelAt = landingHtml.indexOf('id="cancelProcessBtn"');
    const statusAt = landingHtml.indexOf('id="landingTransportStatus"');
    expect(cancelAt).toBeGreaterThan(slotAt);
    expect(statusAt).toBeGreaterThan(cancelAt);
  });
});

describe('Engineer layout (fix 5 §6.2)', () => {
  test('top navigation uses the clearer labels with data-nav unchanged', () => {
    expect(engineerHtml).toContain('data-nav="analyze"');
    expect(engineerHtml).toContain('data-nav="enhance"');
    expect(engineerHtml).toContain('data-nav="audit"');
    expect(engineerHtml).toContain('data-nav="analyze"><span class="vip-nav__dot" aria-hidden="true"></span>Analysis</a>');
    expect(engineerHtml).toContain('data-nav="enhance"><span class="vip-nav__dot" aria-hidden="true"></span>Rack</a>');
    expect(engineerHtml).toContain('data-nav="audit" title="Open the debug panel and run the audit"><span class="vip-nav__dot" aria-hidden="true"></span>Debug / Audit</a>');
  });

  test('the preset button shows the full real preset name', () => {
    expect(engineerHtml).toContain('data-preset="Room Echo Reduction">Room Echo Reduction</button>');
    expect(engineerHtml).not.toContain('>Room Echo</button>');
  });

  test('every Analysis action is explained in visible text, not hover-only titles', () => {
    // Fix 10 (PR #980): descriptions are visible text in the hint paragraph;
    // the buttons must NOT carry title attributes. ChatGPT's draft proposed
    // titles — reverted, because the repo's own guard forbids them and the
    // visible hint already carries the explanations (extended here with the
    // fourth action, Apply Recommendation).
    for (const id of ['btnAnalyzeFull', 'btnApplyRecommendations', 'btnAnalyzeProcessAuto', 'btnAnalyzeWhisperCollab']) {
      const tag = engineerHtml.match(new RegExp(`<button[^>]*id="${id}"[^>]*>`));
      expect(tag).not.toBeNull();
      expect(tag[0]).not.toMatch(/title="/);
    }
    expect(engineerHtml).toMatch(/Analyze: findings and recommended settings only\./);
    expect(engineerHtml).toMatch(/Analyze &amp; Process: automatically processes using the recommendation\./);
    expect(engineerHtml).toMatch(/Analyze &amp; Isolate: uses the WhisperHunter collaboration workflow\./);
    expect(engineerHtml).toMatch(/Apply Recommendation: applies the recommended settings to the current controls\./);
    // The button text itself is unchanged (singular "Recommendation").
    expect(engineerHtml).toContain('id="btnApplyRecommendations"');
    expect(engineerHtml).toContain('>Apply Recommendation</button>');
  });

  test('wide-screen rack-left reflow exists', () => {
    const block = engineerCss.match(/@media \(min-width: 1280px\) and \(min-height: 560px\) \{[\s\S]*?\n\}/);
    expect(block).not.toBeNull();
    expect(block[0]).toContain('body.eng-console.ws .ec-col-rack');
    expect(block[0]).toMatch(/\.ec-col-rack \{\s*grid-column: 1;\s*grid-row: 1 \/ span 2;/);
  });

  test('the debug panel stays above the processing overlay', () => {
    const debugZ = Number(debugCss.match(/--z-debug-panel,\s*(\d+)/)[1]);
    const overlayZ = Number(overlayCss.match(/--z-processing-overlay,\s*(\d+)/)[1]);
    expect(debugZ).toBeGreaterThan(overlayZ);
    expect(debugZ).toBe(100100);
    expect(overlayZ).toBe(99999);
  });
});

describe('Output-panel Master pass (fix/output-master-panel)', () => {
  test('output-master.css is linked in index.html after slider-theme.css', () => {
    const themeAt = engineerHtml.indexOf('href="slider-theme.css"');
    const masterAt = engineerHtml.indexOf('href="output-master.css"');
    expect(themeAt).toBeGreaterThan(-1);
    expect(masterAt).toBeGreaterThan(themeAt);
  });

  test('Master rows use a 2-line grid: label/value/icons, then full-width track', () => {
    expect(code(outputMasterCss)).toMatch(
      /#section-output \.dsp-slider-row\.vip-master-row \{[\s\S]*?grid-template-areas:\s*"label num reset lock hint info"\s*"track track track track track track"/,
    );
  });

  test('Master geometry tokens live in one place: track 12px, thumb 28px, gap 12px', () => {
    expect(code(outputMasterCss)).toMatch(/#section-output \{\s*--vip-slider-h: 12px;\s*--vip-thumb: 28px;/);
    expect(code(outputMasterCss)).toContain('--vip-gap: 12px;');
    // Shared hook is defined for the later rollout; it is not applied to
    // any other panel by this pass.
    expect(code(outputMasterCss)).toMatch(/\.vip-slider--lg \{\s*--vip-slider-h: 12px;\s*--vip-thumb: 28px;/);
  });

  test('rack max width is >= 560px in every place that sizes it', () => {
    expect(code(engineerCss)).toContain('--ec-rack-w: minmax(300px, 560px);');
    expect(code(engineerCss)).toContain('--ec-rack-w: minmax(420px, 560px);');
    expect(code(engineerCss)).toContain('clamp(300px, 19vw, 560px)');
    expect(code(workspaceBlocksJs)).toContain("var(--vip-rack-w, minmax(280px, 560px))");
    expect(code(workspaceBlocksJs)).toContain('var(--vip-rack-w, clamp(300px, 19vw, 560px))');
  });

  test('no new narrow rule is scoped to .ws (dead code on phones)', () => {
    // The Engineer page only adds .ws on desktops (min-width 1024px), so a
    // .ws-scoped narrow rule never matches on a phone (PR #991 lesson).
    // Every max-width / min-width media block in the Master sheet must be
    // .ws-free; the narrow-row layout keys off the panel width (container
    // query), not the viewport, so a 340px rack on a 1920px screen is
    // still narrow.
    const bodies = [...code(outputMasterCss).matchAll(/@media \([^{]+\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]);
    expect(bodies.length).toBeGreaterThanOrEqual(4);
    for (const body of bodies) {
      expect(body).not.toMatch(/\.ws\b/);
    }
    expect(code(outputMasterCss)).toContain('@container (max-width: 380px)');
  });

  test('outGain default notch sits at the registry default 0 dB (not 6)', () => {
    // The brief said "default 6" — wrong. The registry says 0.
    expect(code(sliderMapJs)).toMatch(/id: 'outGain'[\s\S]*?default: 0,/);
    expect(code(appJs)).toMatch(/outGain: \{[\s\S]*?defaultNotch: true,/);
    expect(code(dspSliderJs)).toContain('vip-master-notch');
    expect(code(appJs)).not.toMatch(/outGain: \{[\s\S]*?default: 6/);
  });

  test('dither is segmented buttons 0/1/2/3 (range stays in the DOM, hidden)', () => {
    expect(code(appJs)).toMatch(/ditherAmt: \{[\s\S]*?segmented: \[0, 1, 2, 3\],/);
    expect(code(dspSliderJs)).toContain('vip-master-seg-btn');
    expect(code(dspSliderJs)).toMatch(/range\.hidden = true;/);
    // The segmented group is a flex row of 44px buttons (not just any mention).
    expect(code(outputMasterCss)).toMatch(/#section-output \.vip-master-seg \{\s*display: flex;/);
  });

  test('density toggle exists and persists in localStorage', () => {
    expect(code(outputMasterJs)).toContain('vip.output.density.v1');
    expect(code(outputMasterJs)).toContain('vip-density-compact');
    expect(code(outputMasterJs)).toContain("Density: Comfortable");
    // Compact actually tightens the Master rows (not just any mention).
    expect(code(outputMasterCss)).toMatch(/body\.vip-density-compact #section-output \.dsp-slider-row\.vip-master-row \{\s*padding: 6px 10px;/);
  });

  test('Wide Master widens the rack via both rack variables and persists', () => {
    // Two grids size the rack: the .ws grid reads --vip-rack-w, the plain
    // grid (engineer-console.css:89) reads --ec-rack-w. The live check
    // showed Wide Master writing only --vip-rack-w left the rack at 340px
    // when the plain grid was active — so Wide Master must write both.
    expect(code(outputMasterJs)).toMatch(/setProperty\('--vip-rack-w', '560px'\)/);
    expect(code(outputMasterJs)).toMatch(/setProperty\('--ec-rack-w', '560px'\)/);
    // The writes land on <body>, not <html>: --ec-rack-w is declared on
    // body.eng-console (engineer-console.css:22), and a body's own
    // declaration beats the value inherited from <html> — the round-2
    // <html> write left the plain grid's track at 360px while the rack
    // element went 560px and ran off-screen (live check).
    expect(code(outputMasterJs)).toMatch(/doc\.body\?\.style\.setProperty\('--vip-rack-w', '560px'\)/);
    expect(code(outputMasterJs)).toMatch(/doc\.body\?\.style\.setProperty\('--ec-rack-w', '560px'\)/);
    expect(code(outputMasterJs)).toContain('vip-master-wide');
    expect(code(outputMasterJs)).toContain('vip.output.wideMaster.v1');
    // Wide Master also keeps the PanelResize width handles truthful.
    expect(code(outputMasterJs)).toContain('vip-panel-resize-handle--width');
    // Single-column is NOT gated on Wide Master: #tab-out is single-column
    // at every width (the ≥1800px 2-column rack split breaks Master rows).
    expect(code(outputMasterCss)).toMatch(/#section-output #tab-out \{\s*display: flex;\s*flex-direction: column;/);
    expect(code(outputMasterCss)).not.toContain('body.vip-master-wide #section-output #tab-out');
  });

  test('neural-console rack track follows --vip-rack-w; stored column widths are capped (live check: Wide Master ran the rack off-screen)', () => {
    // The live /app/ grid is the neural-console skin's (neural-console.css:233):
    // its rack track was hardcoded minmax(280px, 340px) and read NO variable,
    // so Wide Master and PanelResize could not move it at all when no inline
    // tracks were set. And when WorkspaceBlocks HAD set inline tracks, the
    // stage/session tracks were fixed px from stored widths — a wider rack
    // made the grid overflow the viewport instead of the stage shrinking
    // (rack left edge stuck at ~1560, running to ~2120 at 1920px).
    expect(code(neuralConsoleCss)).toContain('var(--vip-rack-w, minmax(280px, 340px))');
    // Stored stage/session widths cap instead of fixing the track, so the
    // stage yields when the rack widens instead of pushing the grid past
    // the viewport edge.
    expect(code(workspaceBlocksJs)).toMatch(/minmax\(0, \$\{stageW\}px\)/);
    expect(code(workspaceBlocksJs)).toMatch(/minmax\(\$\{session\.spec\.minW \|\| 240\}px, \$\{sessionW\}px\)/);
  });

  test('the live meter loop feeds the Master meter and the peak readout', () => {
    expect(code(visualsBootstrapJs)).toContain('_vipUpdateOutMeter?.(peakDb)');
    expect(code(visualsBootstrapJs)).toContain('_updateOutPeakReadout?.(peakDb)');
    expect(code(outputMasterJs)).toContain('vipOutMeter');
    // Both bars are driven by the single mono peak — the meter says so.
    expect(code(outputMasterJs)).toMatch(/Both bars are driven by the same mono output peak/);
    expect(code(outputMasterJs)).toContain('vipOutPeakReadout');
    expect(code(outputMasterJs)).toContain('limThresh');
  });

  test('undo/redo + A/B are wired through the app hook (Output group only)', () => {
    expect(code(outputMasterJs)).toContain('UNDO_LIMIT = 20');
    expect(code(outputMasterJs)).toContain('recordChange');
    expect(code(outputMasterJs)).toContain('toggleAB');
    expect(code(appJs)).toContain('this._onOutputSliderChange?.(id, v,');
    expect(code(appJs)).toContain('this._onOutputSliderChange?.(id, value,');
    expect(code(appJs)).toContain('OUTPUT_MASTER_IDS.has(id)');
    expect(code(appJs)).toContain('_initOutputMaster()');
  });

  test('Ctrl+Z works after a typed entry: document-level listener, Master-row exemption (live check #4)', () => {
    // Enter commits a typed value and blurs the number field, so focus is
    // on <body> when Ctrl+Z arrives — a section-scoped listener never
    // fires then (live check #4: Ctrl+Z did nothing after typing +6).
    expect(code(outputMasterJs)).toContain("doc.addEventListener('keydown'");
    // The Master rows' own number inputs hold committed values, not free
    // text — Ctrl+Z must reach panel undo from them.
    expect(code(outputMasterJs)).toContain("closest('.vip-master-row')");
    // True free-text fields still keep native undo.
    expect(code(outputMasterJs)).toContain("tag === 'textarea'");
  });

  test('a slider drag records ONE undo entry (live check #5: 0→+7 took six Ctrl+Z)', () => {
    // Each input event during a drag used to push its own undo entry, so
    // one Ctrl+Z only stepped 7 → 6. The widget remembers the pre-drag
    // value at pointerdown, marks mid-drag commits, and closes the
    // gesture with a single entry at pointerup.
    expect(code(dspSliderJs)).toContain('dragStartValue');
    expect(code(dspSliderJs)).toContain('onDragEnd');
    expect(code(dspSliderJs)).toContain('dragging: dragStartValue !== null');
    // app.js forwards the flag and the gesture-end hook.
    expect(code(appJs)).toContain('dragging: !!meta.dragging');
    expect(code(appJs)).toContain('onDragEnd');
    // OutputMaster coalesces mid-drag commits into one pending entry.
    expect(code(outputMasterJs)).toContain('pendingDrag');
    expect(code(outputMasterJs)).toContain('endDrag');
  });

  test('peak readout value+unit tokens never break across lines (live check #4)', () => {
    expect(code(outputMasterJs)).toContain('vip-nobr');
    expect(code(outputMasterCss)).toContain('.vip-nobr');
    expect(code(outputMasterCss)).toMatch(/\.vip-out-peak-readout \.vip-nobr\s*\{\s*white-space:\s*nowrap/);
  });

  test('peak readout uses the short "Peak" wording (live check #5: wrapped at Wide ON +12)', () => {
    // "Expected peak — dBFS · limiter -1.0 dBFS · gain +12.0 dB" is one
    // character too long for one line at Wide Master ON (it fits at +0.0
    // and wraps at +12). Dropping "Expected" saves 9 characters; the
    // limiter/gain values and the no-break token spans stay.
    expect(code(outputMasterJs)).toContain('Peak ${nobr(');
    expect(code(outputMasterJs)).not.toContain('Expected peak');
    expect(code(outputMasterJs)).toContain('· gain');
  });

  test('Master config is passed only for the 4 Output sliders', () => {
    expect(code(appJs)).toMatch(/master: OUTPUT_MASTER_CONFIG\[s\.id\],/);
    expect(code(appJs)).toMatch(/const OUTPUT_MASTER_CONFIG = \{[\s\S]*?outGain: \{[\s\S]*?tickEvery: 6,[\s\S]*?dryWet: \{[\s\S]*?outWidth: \{[\s\S]*?detent: 100, detentZone: 3,/);
  });

  test('#tab-out is single-column at every width (live check: 2-col split at 1920px)', () => {
    // engineer-console.css makes .ec-col-rack .slider-panel a 2-column grid
    // at >=1800px. Master rows are full-width by design, so #tab-out must
    // opt out of that split unconditionally — the old code only did it
    // while Wide Master was ON, leaving the default view broken.
    expect(code(outputMasterCss)).toMatch(/#section-output #tab-out \{\s*display: flex;\s*flex-direction: column;/);
    expect(code(engineerCss)).toMatch(/@media \(min-width: 1800px\)[\s\S]*?\.ec-col-rack \.slider-panel \{\s*display: grid;\s*grid-template-columns: 1fr 1fr;/);
  });

  test('Master narrow rows stay a GRID: base pins display:grid !important (live check: label invisible, track under meter)', () => {
    // ROOT CAUSE (live check #3): the round-3 narrow layout set
    // `display: flex` on the rows — but the base rule pins
    // `.dsp-slider-row { display: grid !important; }`
    // (slider-theme.css:849), so the flex rules were dead code and the
    // rows stayed on the 6-column Master grid at every width. At the
    // default 340px rack the fixed columns (72px number + 4x40px icons +
    // gaps = 272px) exceed the ~232px slider column, so the minmax(0,1fr)
    // label collapsed to 0 (invisible) and the full-width track row
    // overflowed ~40px right, under the meter. Narrow layouts must
    // therefore stay GRID and change only the template — never fight the
    // !important with a display swap.
    expect(code(sliderThemeCss)).toMatch(/\.dsp-slider-row \{[^}]*display: grid !important;/);
    // No display:flex on a Master row itself anywhere in the Master
    // sheet (descendant rules like the track-wrap's own flex are fine —
    // only the row's display matters, and the pattern anchors on the
    // row as the rule's subject, allowing only an attribute selector
    // between the class and the brace).
    expect(code(outputMasterCss)).not.toMatch(/\.dsp-slider-row\.vip-master-row(\s*\[[^\]]*\])*\s*\{[^}]*display:\s*flex;/);
    // Narrow template (container query + <=1024px fallback): 2 columns.
    // Line 1: label + number (the label finally gets its own line with
    // the value — it cannot share line 1 with the 4x40px icons inside
    // ~232px). Line 2: full-width track, so it can never run under the
    // meter. Icons on their own rows (reset+lock, hint+info).
    expect(code(outputMasterCss)).toMatch(/@container \(max-width: 380px\) \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\) minmax\(72px, auto\);/);
    expect(code(outputMasterCss)).toMatch(/@container \(max-width: 380px\) \{[\s\S]*?"label num"/);
    expect(code(outputMasterCss)).toMatch(/@container \(max-width: 380px\) \{[\s\S]*?"track track"/);
    expect(code(outputMasterCss)).toMatch(/@container \(max-width: 380px\) \{[\s\S]*?"reset lock"/);
    expect(code(outputMasterCss)).toMatch(/@container \(max-width: 380px\) \{[\s\S]*?"hint info"/);
    expect(code(outputMasterCss)).toMatch(/@media \(max-width: 1024px\) \{[\s\S]*?grid-template-columns: minmax\(0, 1fr\) minmax\(72px, auto\);/);
    expect(code(outputMasterCss)).toMatch(/@media \(max-width: 1024px\) \{[\s\S]*?"label num"/);
    expect(code(outputMasterCss)).toMatch(/@media \(max-width: 1024px\) \{[\s\S]*?"track track"/);
  });

  test('output meter keeps right padding inside the rack (live check: R bar at the rack edge)', () => {
    // At the 340px rack the R bar sat at the rack's extreme right edge
    // with essentially no padding. The meter is a fixed-width grid
    // column, so its own right MARGIN (not padding — the track is fixed)
    // gives the R bar breathing room inside the rack at both widths.
    expect(code(outputMasterCss)).toMatch(/#section-output \.vip-out-meter \{[^}]*margin-right: 6px;/);
  });

  test('programmatic applies refresh the expected-peak readout (live check: Reset left a stale gain)', () => {
    // The readout refresh lived only in the widget's onChange callback
    // (app.js onChange), which fires for user gestures. Reset, presets,
    // undo/redo and A/B all go through _setSliderUiInner with a SILENT
    // setValue, so the readout kept the old gain until reload (live
    // check: Reset from +12 to 0 left "gain +12.0 dB"). The refresh must
    // happen in _setSliderUiInner itself, for outGain and limThresh.
    expect(code(appJs)).toMatch(/_setSliderUiInner\(id, rawValue, \{ notify = true, force = false \} = \{\}\) \{[\s\S]*?if \(\(id === 'outGain' \|\| id === 'limThresh'\) && typeof this\._updateOutPeakReadout === 'function'\) \{\s*this\._updateOutPeakReadout\(\);/);
  });

  test('gain-zone track rules beat the base fill rules (live check: no amber at +6 dB)', () => {
    // paint() sets data-gain-zone on the row, but the old zone selectors
    // were (1,4,1) against the base fill rules at (1,5,1) (and (1,6,1) for
    // .realtime) — so the amber/red gradients never won in Chromium.
    // The zone selectors must mirror the base selectors plus the attribute,
    // with a .realtime variant, and come after the base rules.
    const css = code(outputMasterCss);
    const baseWebkit = '#section-output .dsp-slider-row.vip-master-row .dsp-slider-track-wrap input[type="range"].dsp-slider::-webkit-slider-runnable-track';
    const zoneWebkit = '#section-output .dsp-slider-row.vip-master-row[data-gain-zone="hot"] .dsp-slider-track-wrap input[type="range"].dsp-slider::-webkit-slider-runnable-track';
    expect(css).toContain(zoneWebkit);
    expect(css).toContain(zoneWebkit.replace('.dsp-slider::-webkit', '.dsp-slider.realtime::-webkit'));
    expect(css).toContain('#section-output .dsp-slider-row.vip-master-row[data-gain-zone="clip"] .dsp-slider-track-wrap input[type="range"].dsp-slider::-webkit-slider-runnable-track');
    expect(css.indexOf(zoneWebkit)).toBeGreaterThan(css.indexOf(baseWebkit));
    const zoneMoz = '#section-output .dsp-slider-row.vip-master-row[data-gain-zone="hot"] .dsp-slider-track-wrap input[type="range"].dsp-slider::-moz-range-progress';
    expect(css).toContain(zoneMoz);
  });

  test('PanelResize never clobbers Wide Master (live check: rack reverted to 340px)', () => {
    // PanelResize re-applies the stored rack width on init, on window
    // resize, and on workstation-mode changes — any of those after the
    // Wide Master click overwrote 560px with the stored 340px. Every
    // re-apply path must leave --vip-rack-w alone while body.vip-master-wide
    // is present.
    const js = code(panelResizeJs);
    expect(js).toContain("classList.contains('vip-master-wide')");
    expect(js).toMatch(/const wideMasterOn = \(\) =>/);
    // applyStored + onResize both skip the rack re-apply while wide…
    expect(js.match(/!wideMasterOn\(\) && Number\.isFinite\(sizes\.rackW\)/g)).toHaveLength(2);
    // …and clearApplied does not strip the variable while wide.
    expect(js).toMatch(/if \(!wideMasterOn\(\)\) doc\.documentElement\.style\.removeProperty\(RACK_WIDTH_VAR\);/);
  });

  test('expected-peak readout renders a placeholder with no audio (live check: readout missing)', () => {
    // updateOutPeakReadout returned early when no peak was available, so
    // the readout stayed empty until audio played. It must always show:
    // a placeholder with no peak, the computed value once one exists.
    // (Round 5: the placeholder's value+unit tokens are nobr spans, so
    // the literal 'Peak — dBFS' is split in source — pin the
    // dash+unit token instead.)
    expect(code(outputMasterJs)).toContain("nobr('— dBFS')");
    expect(code(outputMasterJs)).toMatch(/updateOutPeakReadout\(\);/);
    // With no peak the placeholder must still name the gain, so the readout
    // visibly responds to gain changes instead of staying '— dBFS' at +6
    // and +12 dB (live check: the gain→peak link was invisible).
    expect(code(outputMasterJs)).toContain('· gain');
  });

  test('Master layout reserves real space for the meter (live check: meter overlapped the track)', () => {
    // The 1fr slider column must be allowed to shrink below its content
    // min-width, or it pushes the 72px meter out of the rack and clips it.
    expect(code(outputMasterCss)).toMatch(/#section-output \.vip-master-layout > \* \{\s*min-width: 0;/);
    expect(code(outputMasterCss)).toMatch(/#section-output #tab-out > \* \{\s*min-width: 0;/);
  });
});

describe('bottom dock collapse (live check, mobile 390x844: collapsed dock stayed a tall slab)', () => {
  // MAXIMIZE and the resize grips write an inline px height and
  // .vip-block--sized on the block. setCollapsed only closes the <details>,
  // so the stale height kept the closed dock 280px tall: the bar floated
  // mid-slab, the chrome sat 100px above it, and the slab covered the
  // content above. Verified in Chromium at 390, 768 and 1280.
  const css = code(workspaceBlocksCss);
  const closedRule = css.match(/details\.vip-block:not\(\[open\]\) \{([^}]*)\}/);

  test('closed details blocks size to their summary whatever inline height is set', () => {
    expect(closedRule).not.toBeNull();
    // !important is the point: the stale value is an inline style.
    expect(closedRule[1]).toMatch(/height:\s*auto\s*!important;/);
    expect(closedRule[1]).toMatch(/overflow:\s*visible;/);
  });

  test('the closed-details rule is keyed on [open], not the JS-only collapsed class', () => {
    // A tap on the summary closes the details without COLLAPSE, and the
    // toggle handler adds the class only after the event, so the class
    // alone is not enough.
    expect(closedRule).not.toBeNull();
    expect(closedRule[0]).not.toContain('vip-block--collapsed');
  });

  test('closed details blocks hide the injected chrome and the resize grips', () => {
    // Chrome and grips are siblings of the summary with their own display
    // rules; pin them hidden so collapse leaves only the bar on any engine.
    expect(css).toMatch(/details\.vip-block:not\(\[open\]\) > :is\(\.vip-block-chrome, \.vip-block-handle\) \{\s*display:\s*none\s*!important;/);
  });

  test('ui-overhaul re-hides closed-details chrome at higher specificity (Engineer blocks overlay)', () => {
    // Dec 26 2026 live measurement (Chromium 360/390/768/1024/1440):
    // ui-overhaul.css loads after workspace-blocks.css and its
    // `html body.eng-console .vip-block > .vip-block-chrome
    // { display:flex !important }` out-specifies the closed-details hide
    // rule above, so Collapse/Maximize/Move chrome rendered inside closed
    // blocks (ecIntegrityCard, ecOutputSafety, section-save,
    // section-analysis, section-target-speaker) and spilled 83-143px over
    // the next block. The overhaul sheet must re-hide it, keyed on
    // :not([open]), after the in-flow chrome rule.
    const css2 = code(uiOverhaulCss);
    const inFlowAt = css2.indexOf('html body.eng-console .vip-block > .vip-block-chrome');
    const rehide = css2.match(/html body\.eng-console details\.vip-block:not\(\[open\]\) > \.vip-block-chrome,\s*html body\.eng-console details\.vip-block:not\(\[open\]\) > \.vip-block-handle \{\s*display:\s*none\s*!important;/);
    expect(inFlowAt).toBeGreaterThan(-1);
    expect(rehide).not.toBeNull();
    expect(css2.indexOf(rehide[0])).toBeGreaterThan(inFlowAt);
  });

  test('the dock is a <details> block wired through WorkspaceBlocks, chrome and grips are its children', () => {
    expect(engineerHtml).toMatch(/<details[^>]*\bid="section-transport"/);
    expect(code(workspaceBlocksJs)).toContain("selector: '#section-transport'");
    // Chrome and grips are appended to the block element itself, so the
    // selectors above match the runtime tree (no portal or reparent).
    expect(code(workspaceBlocksJs)).toContain('el.appendChild(chrome);');
    expect(code(workspaceBlocksJs)).toContain('el.appendChild(block.heightHandle);');
  });

  test('COLLAPSE still toggles open and the collapsed class and leaves the stored height alone', () => {
    // Expand must bring the previous size back, so the fix is CSS-only and
    // setCollapsed keeps record.h and the inline height.
    const js = code(workspaceBlocksJs);
    const start = js.indexOf('function setCollapsed(block, collapsed) {');
    const end = js.indexOf('function toggleMaximize(block) {');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = js.slice(start, end);
    expect(fn).toContain("block.el.classList.toggle('vip-block--collapsed', collapsed);");
    expect(fn).toContain("if (block.el.tagName === 'DETAILS') block.el.open = !collapsed;");
    expect(fn).not.toMatch(/clearHeight|style\.height|removeProperty\('height'\)/);
  });

  test('the closed rule adds no animation or transition (reduced-motion safe)', () => {
    expect(closedRule).not.toBeNull();
    expect(closedRule[1]).not.toMatch(/transition|animation/);
  });

  test('the summary bar stays visible and Process stays on it while the dock is closed', () => {
    expect(css).not.toMatch(/details\.vip-block:not\(\[open\]\) > summary/);
    // fde6cd40 (shipped): Process lives on the always-visible bar open or
    // closed — inside the expanded panel it sat below the scroll fold on
    // phones. The old conditional moved it into the panel slot when open.
    const js = read('public/app/engineer-console.js');
    expect(js).toContain('const target = barSlot || slot;');
    expect(js).not.toContain('card && card.open ? slot');
  });
});

describe('bottom dock MAXIMIZE and grip (live check, mobile 390x844: bar buried, grip over the bar)', () => {
  // Chromium 157 at 390x844 with touch emulation. MAXIMIZE left the summary
  // bar at y=821 under the tab bar at y=780, and the open dock's 44px grip
  // (absolute, bottom:0) covered the whole bar so play and seek taps hit
  // the grip. A short grip drag also pushed the Stems dock bar out of the
  // dock. Layout is browser-verified; these pin the rules that produce it.
  const css = code(workspaceBlocksCss);
  const js = code(workspaceBlocksJs);

  test('one grip-size token drives the grip height, and touch widens it to 44px', () => {
    expect(css).toMatch(/\.vip-block \{[^}]*--vip-grip-size:\s*14px;/);
    expect(css).toMatch(/\.vip-block-handle--height \{[^}]*height:\s*var\(--vip-grip-size\);/);
    const coarse = css.match(/@media \(pointer: coarse\) \{[\s\S]*?\n\}\n/);
    expect(coarse).not.toBeNull();
    expect(coarse[0]).toMatch(/\.vip-block \{\s*--vip-grip-size:\s*44px;/);
  });

  test('an open overlay dock reserves the grip strip under its bar', () => {
    // !important: premium-audio-control.css sets padding:0 at higher specificity.
    expect(css).toMatch(/\.vip-block--overlay:is\(\[data-vip-axes="height"\], \[data-vip-axes="both"\]\)\[open\] \{\s*padding-bottom:\s*var\(--vip-grip-size\)\s*!important;/);
  });

  test('the reserved strip is only for an open block: a closed one still sizes to its bar', () => {
    expect(css).not.toMatch(/vip-block--overlay[^{]*:not\(\[open\]\)[^{]*\{[^}]*padding-bottom/);
    expect(css).toMatch(/details\.vip-block:not\(\[open\]\) \{[^}]*height:\s*auto\s*!important;/);
  });

  test('a sized open dock is a column: panel flexes and scrolls, the bar stays below it', () => {
    expect(css).toMatch(/details\.pac\.vip-block--sized\[open\] \{\s*display:\s*flex\s*!important;\s*flex-direction:\s*column;\s*flex-wrap:\s*nowrap;/);
    // The panel's own 46vh/320px cap and auto height are what buried the bar.
    expect(css).toMatch(/details\.pac\.vip-block--sized\[open\] > \.pac-panel \{[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;[^}]*max-height:\s*none\s*!important;[^}]*overflow:\s*auto\s*!important;/);
    expect(css).toMatch(/details\.pac\.vip-block--sized\[open\] > summary \{\s*order:\s*3;/);
  });

  test('engines that wrap details content in ::details-content get the same column', () => {
    expect(css).toMatch(/details\.pac\.vip-block--sized\[open\]::details-content \{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*flex:\s*1 1 0;[^}]*min-height:\s*0;/);
  });

  test('the sized-dock rules add no animation or transition (reduced-motion safe)', () => {
    const start = css.indexOf('details.pac.vip-block--sized[open] {');
    const end = css.indexOf('#enhancePanel > .v3-tilt');
    expect(start).toBeGreaterThan(-1);
    expect(css.slice(start, end)).not.toMatch(/transition|animation/);
  });

  test('a fixed dock is capped by the room above its own bottom offset, not by spec.maxH', () => {
    expect(js).toContain('function dockSpace(el)');
    expect(js).toContain("cs.position !== 'fixed'");
    expect(js).toContain('viewportHeight() - (Number.isFinite(bottom) ? bottom : 0) - DOCK_TOP_GAP');
    expect(js).toMatch(/const space = el \? dockSpace\(el\) : null;\s*if \(space != null\) \{/);
  });

  test('every height cap call site passes the element, so the fixed-dock cap applies', () => {
    expect(js).not.toMatch(/maxHeight\(block\.spec\)/);
    expect(js.match(/maxHeight\(block\.spec, block\.el\)/g).length).toBeGreaterThanOrEqual(3);
  });

  test('a fixed dock keeps a measured floor so the bar never leaves the dock', () => {
    expect(js).toContain('function dockFloor(block)');
    expect(js).toContain('const floor = Math.max(block.spec.minH || 88, dockFloor(block));');
    expect(js).toContain('const value = clampDimension(px, floor, limit);');
  });

  test('the dock grip drag gets no headroom past the viewport', () => {
    expect(js).toContain('dockSpace(block.el) != null');
  });

  test('tap targets stay 44px on touch: buttons and the grip keep their coarse-pointer minimum', () => {
    expect(css).toMatch(/\.vip-block-btn,\s*\.vip-workspace-reset,\s*\.vip-block-handle--height \{\s*min-height:\s*44px;\s*height:\s*44px;/);
  });
});
