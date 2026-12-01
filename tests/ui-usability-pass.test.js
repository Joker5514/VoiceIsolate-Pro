/**
 * UI usability pass (2026-11-30) — guards for the audit findings in
 * `~/workspace/voiceisolate-pro/ui-usability-audit-2026-11-30.md`.
 *
 * Same pattern as the shell guards: source-text assertions, so a later
 * edit that silently reverts a fix fails here. Regexes match code
 * constructs (calls, assignments, attribute syntax) that the prose
 * comments in the same files do not contain.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** Strip /* *\/ comments so prose examples never satisfy a guard. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
/** Strip HTML comments for markup assertions. */
const htmlCode = (s) => s.replace(/<!--[\s\S]*?-->/g, '');

const debugMenuCss = read('public/app/debug-menu.css');
const debugMenuJs = read('public/app/debug-menu.js');
const appJs = read('public/app/app.js');
const engineerHtml = read('public/app/index.html');
const landingHtml = read('public/index.html');
const styleCss = read('public/app/style.css');
const sliderThemeCss = read('public/app/slider-theme.css');
const landingV3Css = read('public/landing-v3.css');
const dsTokensCss = read('public/app/ds-tokens.css');
const processingOverlayCss = read('public/app/processing-overlay.css');

/** First <button …> tag with the given id, from comment-stripped HTML. */
function buttonTag(html, id) {
  const m = htmlCode(html).match(new RegExp(`<button[^>]*id="${id}"[^>]*>`, 's'));
  return m ? m[0] : '';
}

describe('E1 — debug panel no longer covers the rack column', () => {
  test('the ws grid reserves the panel width while it is open', () => {
    const m = code(debugMenuCss).match(
      /body\.eng-console\.ws\.vip-debug-open\s+\.main-grid\.ec-grid\s*\{[^}]*padding-right:\s*(\d+)px/,
    );
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBeGreaterThanOrEqual(450);
  });

  test('Fix 1 — the reserve applies only at >=980px; below that the panel is a drawer', () => {
    const css = code(debugMenuCss);
    expect(css).toMatch(/@media \(min-width: 980px\)\s*\{[^}]*padding-right:\s*462px/s);
    expect(css).toMatch(/@media \(max-width: 979px\)\s*\{[^}]*padding-right:\s*0/s);
    // The drawer width rule targets the real panel id, not ChatGPT's
    // guessed .dbg selector.
    expect(css).toMatch(/#vip-debug-panel\s*\{[^}]*width:\s*min\(440px, calc\(100vw - 24px\)\)/s);
    expect(css).not.toMatch(/\.dbg\s*\{[^}]*width:\s*min\(440px/);
  });

  test('openPanel/closePanel/enforceDebugDismissed sync the body class', () => {
    const js = code(debugMenuJs);
    expect(js).toMatch(/function syncDebugOpenClass\(\)/);
    expect(js).toMatch(/document\.body\.classList\.toggle\('vip-debug-open', _open\)/);
    // The helper is called from all three close/open paths, not just defined.
    const calls = (js.match(/syncDebugOpenClass\(\);/g) || []).length;
    expect(calls).toBeGreaterThanOrEqual(3);
  });
});

describe('E2 — audit score is persisted, not toast-only', () => {
  test('the debug-panel footer carries a score chip', () => {
    expect(debugMenuJs).toContain('id="dbgAuditScore"');
    expect(code(debugMenuCss)).toMatch(/\.dbg-audit-score\s*\{/);
  });

  test('a run writes the score into the chip and exposes it', () => {
    const js = code(debugMenuJs);
    expect(js).toMatch(/getElementById\('dbgAuditScore'\)/);
    expect(js).toMatch(/scoreEl\.textContent = score/);
    expect(js).toMatch(/getLastAuditScore: \(\) => _lastAuditScore/);
  });

  test('the debug Export report carries the score', () => {
    expect(code(debugMenuJs)).toMatch(/audit:\s*_lastAuditScore,/);
  });

  test('Fix 5 — the Audit Log download keeps its array contract', () => {
    const js = code(appJs);
    expect(js).toMatch(/const content = JSON\.stringify\(this\.forensicLog, null, 2\);/);
    expect(js).not.toMatch(/entries: this\.forensicLog,/);
    expect(js).not.toMatch(/VIP_DEBUG_MENU\?\.getLastAuditScore\?\.\(\)/);
  });

  test('Fix 4 — the last audit result is a normalized {status, score, at} object', () => {
    const js = code(debugMenuJs);
    expect(js).toMatch(/_lastAuditScore = \{ status: 'passed', score, at: new Date\(\)\.toISOString\(\) \};/);
    expect(js).toMatch(/_lastAuditScore = \{ status: 'failed', score: null, at: new Date\(\)\.toISOString\(\), error: 'Audit failed' \};/);
    // The old failure shape ({ score: 'Audit failed', ... }) is gone.
    expect(js).not.toMatch(/_lastAuditScore = \{ score: 'Audit failed'/);
  });
});

describe('E3 — disabled presets are visibly disabled', () => {
  test('init marks disabled presets from the canonical PRESETS data', () => {
    const js = code(appJs);
    expect(js).toMatch(/this\._markDisabledPresets\(\);/);
    expect(js).toMatch(/_markDisabledPresets\(\) \{/);
    expect(js).toMatch(/btn\.disabled = true;/);
    expect(js).toMatch(/btn\.title = reason;/);
    expect(js).toMatch(/opt\.disabled = true;/);
  });

  test('a disabled preset button shows a Disabled badge', () => {
    expect(code(styleCss)).toMatch(
      /\.presets-grid \.btn-preset:disabled::after\s*\{\s*content:\s*" · Disabled"/,
    );
  });

  test('Fix 3 — the disabled reason is in aria-label and in visible text', () => {
    const js = code(appJs);
    expect(js).toMatch(/btn\.setAttribute\('aria-label', `\$\{btn\.textContent\.trim\(\)\}\. Disabled\. \$\{reason\}`\);/);
    expect(js).toMatch(/getElementById\('disabledPresetsNote'\)/);
    expect(js).toMatch(/Disabled pending re-qualification: /);
  });
});

describe('E4 — RUN AUDIT is discoverable from the Engineer nav', () => {
  test('the nav has an Audit entry', () => {
    expect(htmlCode(engineerHtml)).toMatch(/data-nav="audit"/);
  });

  test('the Audit entry opens the debug panel', () => {
    const js = code(debugMenuJs);
    expect(js).toMatch(/querySelector\('\[data-nav="audit"\]'\)/);
    expect(js).toMatch(/openPanel\('user'\)/);
  });
});

describe('E5 — one primary Analyze action, each button explained', () => {
  test('Fix 10 — visible labels: Analyze primary, Analyze & Process, Analyze & Isolate outline', () => {
    // buttonTag returns only the opening tag, so labels need the element.
    const label = (id) => {
      const m = htmlCode(engineerHtml).match(new RegExp(`<button[^>]*id="${id}"[^>]*>([^<]*)<`, 's'));
      return m ? m[1] : '';
    };
    expect(label('btnAnalyzeFull')).toBe('Analyze');
    expect(label('btnAnalyzeProcessAuto')).toBe('Analyze &amp; Process');
    expect(label('btnAnalyzeWhisperCollab')).toBe('Analyze &amp; Isolate');
    expect(label('btnApplyRecommendations')).toBe('Apply Recommendation');
    const hunter = buttonTag(engineerHtml, 'btnAnalyzeWhisperCollab');
    expect(hunter).toMatch(/btn-outline/);
    expect(hunter).not.toMatch(/btn-primary/);
    expect(buttonTag(engineerHtml, 'btnAnalyzeFull')).toMatch(/btn-primary/);
  });

  test('Fix 10 — the action descriptions are visible text, not hover-only titles', () => {
    const html = htmlCode(engineerHtml);
    expect(html).toContain('class="analysis-action-hint"');
    expect(html).toMatch(/Analyze: findings and recommended settings only\./);
    expect(html).toMatch(/Analyze &amp; Process: automatically processes using the recommendation\./);
    expect(html).toMatch(/Analyze &amp; Isolate: uses the WhisperHunter collaboration workflow\./);
    for (const id of ['btnAnalyzeFull', 'btnAnalyzeProcessAuto', 'btnAnalyzeWhisperCollab']) {
      expect(buttonTag(engineerHtml, id)).not.toMatch(/title="/);
    }
  });
});

describe('E6 — reset uses one in-app chooser, not native confirms', () => {
  test('the chooser modal exists with both choices', () => {
    const html = htmlCode(engineerHtml);
    expect(html).toContain('id="resetChooserModal"');
    expect(html).toContain('id="resetUnlockedChoiceBtn"');
    expect(html).toContain('id="resetAllChoiceBtn"');
    expect(html).toContain('id="resetChooserLocked"');
  });

  test('Reset Controls opens the chooser; no native confirm remains', () => {
    const js = code(appJs);
    expect(js).toMatch(/this\._openResetChooser\(\)/);
    expect(js).toMatch(/Locked sliders \(\$\{lockedIds\.length\}\)/);
    expect(js).not.toContain('Reset unlocked controls to defaults?');
    expect(js).not.toContain('Reset ALL controls including locked sliders?');
  });

  test('Fix 7 — the chooser traps focus and restores the opener', () => {
    const js = code(appJs);
    expect(js).toMatch(/this\._resetChooserPreviousFocus = document\.activeElement;/);
    expect(js).toMatch(/this\._resetChooserPreviousFocus = null;/);
    expect(js).toMatch(/document\.activeElement === first/);
    expect(js).toMatch(/last\.focus\(\)/);
    expect(js).toMatch(/previous\.focus\(\)/);
  });

  test('Fix 8 — the separate Reset Unlocked Only button is gone', () => {
    expect(code(appJs)).not.toContain('resetUnlockedBtn');
    expect(htmlCode(engineerHtml)).not.toContain('resetUnlockedBtn');
    // The chooser's own choice button (a different id) still exists.
    expect(htmlCode(engineerHtml)).toContain('id="resetUnlockedChoiceBtn"');
  });
});

describe('E7/L3/L5 — hit targets are at least 40px (debug footer 32px)', () => {
  test('Fix 12 — 40px is scoped to the action zones, not every .btn', () => {
    const css = code(styleCss);
    expect(css).not.toMatch(/\.btn\{[^}]*min-height:\s*40px/);
    expect(css).toMatch(/\.analysis-actions \.btn,/);
    expect(css).toMatch(/\.actions-row \.btn,/);
    expect(css).toMatch(/\.modal-content \.btn,/);
    expect(css).toMatch(/\.control-reset-row \.btn,/);
    expect(css).toMatch(/\.presets-grid \.btn-preset\{[^}]*min-height:\s*40px/);
  });

  test('search clear and filter chips are 40px', () => {
    const css = code(sliderThemeCss);
    expect(css).toMatch(/\.control-search-clear\s*\{[^}]*min-height:\s*40px/);
    expect(css).toMatch(/\.slider-filter-chip\s*\{[^}]*min-height:\s*40px/);
  });

  test('debug footer buttons are at least 32px', () => {
    const m = code(debugMenuCss).match(/\.dbg-btn\s*\{[^}]*min-height:\s*(\d+)px/);
    expect(m).not.toBeNull();
    expect(Number(m[1])).toBeGreaterThanOrEqual(32);
  });

  test('landing transport and workspace buttons are 40px', () => {
    const css = code(landingV3Css);
    expect(css).toMatch(/\.v3-transport \.vip-iconbtn\s*\{[^}]*width:\s*40px[^}]*height:\s*40px[^}]*min-height:\s*40px/);
    expect(css).toMatch(/\.v3-play\s*\{[^}]*width:\s*40px[^}]*height:\s*40px[^}]*min-height:\s*40px/);
    expect(css).toMatch(/\.v3-workspace \.vip-btn[^{]*\{[^}]*min-height:\s*40px/);
  });
});

describe('E8/L4 — disabled buttons explain themselves', () => {
  test('Fix 9 — Audit Log title matches the real lifecycle (after Process)', () => {
    const btn = buttonTag(engineerHtml, 'auditLogBtn');
    expect(btn).toMatch(/title="Available after Process — downloads the local processing audit log"/);
    expect(btn).toMatch(/aria-describedby="auditLogDesc"/);
    expect(htmlCode(engineerHtml)).toContain('id="auditLogDesc"');
  });

  test('Fix 11 — the Landing Process button names its visible reason element', () => {
    expect(buttonTag(landingHtml, 'processBtn')).toMatch(
      /aria-describedby="quickCleanStatus processAvailabilityHint"/,
    );
    const html = htmlCode(landingHtml);
    expect(html).toMatch(/<p id="processAvailabilityHint"[^>]*role="status"[^>]*aria-live="polite">/);
    expect(html).toContain('Import a supported recording to enable processing.');
  });
});

describe('S2 — toasts never eat pointer input (regression pin)', () => {
  test('.toast-region keeps pointer-events none', () => {
    expect(code(styleCss)).toMatch(/\.toast-region\s*\{[^}]*pointer-events:\s*none/);
  });
});

describe('S3 — the overlay stack is tokenized with room to spare', () => {
  test('the tokens exist and the panel sits above the overlay', () => {
    const panel = code(dsTokensCss).match(/--z-debug-panel:\s*(\d+);/);
    const overlay = code(dsTokensCss).match(/--z-processing-overlay:\s*(\d+);/);
    expect(panel).not.toBeNull();
    expect(overlay).not.toBeNull();
    expect(Number(panel[1]) - Number(overlay[1])).toBeGreaterThanOrEqual(100);
  });

  test('both layers consume their token with a fallback', () => {
    expect(code(debugMenuCss)).toMatch(/z-index:\s*var\(--z-debug-panel, 100100\);/);
    expect(code(processingOverlayCss)).toMatch(
      /z-index:\s*var\(--z-processing-overlay, 99999\);/,
    );
  });
});
