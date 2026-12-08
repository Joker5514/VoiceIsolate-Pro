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
const neuralConsoleCss = read('public/app/neural-console.css');
const debugCss = read('public/app/debug-menu.css');
const overlayCss = read('public/app/processing-overlay.css');
const presetCalibration = read('src/core/PresetCalibration.js');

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

  test('narrow engineer grid is one column for workstation bodies', () => {
    // Live phone check (Dec 8): the <=780px single-column rule loses to
    // the later <=1279px two-column rule for .ws bodies (higher
    // specificity), so the Engineer grid stayed two columns on a phone
    // and the column headings clipped at the right edge. This pins the
    // later narrow override, placements included.
    expect(code(engineerCss)).toMatch(
      /@media \(max-width: 780px\) \{[\s\S]*?body\.eng-console\.ws \.main-grid\.ec-grid \{\s*grid-template-columns: minmax\(0, 1fr\);/,
    );
    expect(code(engineerCss)).toMatch(
      /@media \(max-width: 780px\) \{[\s\S]*?body\.eng-console\.ws \.ec-col-rack \{\s*grid-column: 1;\s*grid-row: auto;/,
    );
  });

  test('narrow engineer columns keep their labels clear of floating chrome', () => {
    // Live phone check (Dec 8): the stage/session columns' overlay chrome
    // (a lone MAXIMIZE button) floats over the header label row and covers
    // the right-aligned micro label (WAVEFORM SCOPE, INPUT BUS). On phones
    // the chrome goes back in flow at the top of the column.
    expect(code(workspaceBlocksCss)).toMatch(
      /@media \(max-width: 780px\) \{[\s\S]*?\.ec-col-stage\.vip-block--overlay > \.vip-block-chrome[\s\S]*?position: static;/,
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
