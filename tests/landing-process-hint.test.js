/**
 * Process-button hint authority (fix 4 §5).
 *
 * landing.js has exactly one writer of processBtn.disabled — inside
 * refreshProcessAvailability — and every state transition routes through
 * it, so the button and its explanation can never disagree. These tests
 * drive the REAL extracted function body against a fake ui object for all
 * eight transitions, plus source guards pinning the single-writer
 * invariant.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const landingJs = fs.readFileSync(path.join(root, 'public/landing.js'), 'utf8');
const landingHtml = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');

/** Strip comments so prose examples never satisfy a guard. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');

function buildRefresh() {
  const start = landingJs.indexOf('\nfunction refreshProcessAvailability(overrides = {}) {');
  if (start < 0) throw new Error('refreshProcessAvailability not found in landing.js');
  const end = landingJs.indexOf('\nasync function refreshPreflight()', start);
  if (end < 0) throw new Error('refreshPreflight not found after refreshProcessAvailability');
  const fnSource = landingJs.slice(start + 1, end);
  const factory = new Function('ui', `
    let lastPreflightAvailable = false;
    let worker = null;
    let ingested = null;
    let ingestInFlight = false;
    let processingInFlight = false;
    let stemsInstalling = false;
    let downloadInFlight = false;
    ${fnSource}
    return {
      refresh: refreshProcessAvailability,
      set(s) {
        if ('available' in s) lastPreflightAvailable = s.available;
        if ('worker' in s) worker = s.worker;
        if ('ingested' in s) ingested = s.ingested;
        if ('ingestInFlight' in s) ingestInFlight = s.ingestInFlight;
        if ('processingInFlight' in s) processingInFlight = s.processingInFlight;
        if ('stemsInstalling' in s) stemsInstalling = s.stemsInstalling;
        if ('downloadInFlight' in s) downloadInFlight = s.downloadInFlight;
      },
    };
  `);
  const ui = { processBtn: { disabled: false }, processAvailabilityHint: { textContent: '' } };
  return { ...factory(ui), ui };
}

describe('refreshProcessAvailability updates button and hint together', () => {
  test('no file yet: disabled with the import hint', () => {
    const { refresh, ui } = buildRefresh();
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Import a supported recording to enable processing.');
  });

  test('preflight ready: enabled with the Ready hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' } });
    refresh();
    expect(ui.processBtn.disabled).toBe(false);
    expect(ui.processAvailabilityHint.textContent).toBe('Ready — process your recording.');
  });

  test('model unavailable on this device: disabled with the model hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: false, worker: {}, ingested: { sourceName: 'a.wav' } });
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('The selected model is not available on this device — try another model.');
  });

  test('import begins: disabled with the decoding hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingestInFlight: true });
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Decoding your recording — please wait.');
  });

  test('processing begins: disabled with the processing hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' }, processingInFlight: true });
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Processing your audio — please wait.');
  });

  test('stems installing: disabled with the installing hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' }, stemsInstalling: true });
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Installing stems — please wait.');
  });

  test('export begins: disabled with the download hint, never Ready', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' }, downloadInFlight: true });
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Preparing your download — please wait.');
  });

  test('ingestion refusal cannot leave a Ready hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' } });
    refresh();
    expect(ui.processAvailabilityHint.textContent).toBe('Ready — process your recording.');
    // The refusal path (landing.js ~1993): disabled, ingested refused.
    refresh({ disabled: true, ingested: false });
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Import a supported recording to enable processing.');
  });

  test('cancellation restores the Ready state when a file is present', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' }, processingInFlight: true });
    refresh();
    expect(ui.processBtn.disabled).toBe(true);
    // The cancel path (landing.js ~1223): processing over, file kept.
    set({ processingInFlight: false });
    refresh({ disabled: false });
    expect(ui.processBtn.disabled).toBe(false);
    expect(ui.processAvailabilityHint.textContent).toBe('Ready — process your recording.');
  });

  test('cancellation with no file left restores the import hint', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, processingInFlight: true });
    refresh();
    set({ processingInFlight: false, ingested: null });
    refresh({ disabled: true });
    expect(ui.processBtn.disabled).toBe(true);
    expect(ui.processAvailabilityHint.textContent).toBe('Import a supported recording to enable processing.');
  });

  test('explicit disabled override wins over an otherwise-ready state', () => {
    const { refresh, set, ui } = buildRefresh();
    set({ available: true, worker: {}, ingested: { sourceName: 'a.wav' } });
    refresh({ disabled: true });
    expect(ui.processBtn.disabled).toBe(true);
    // The hint still describes the underlying state, not the override.
    expect(ui.processAvailabilityHint.textContent).toBe('Ready — process your recording.');
  });
});

describe('single-writer invariant (source guards)', () => {
  test('exactly one processBtn.disabled assignment in landing.js, inside the refresh function', () => {
    const matches = code(landingJs).match(/processBtn\.disabled\s*=/g) || [];
    expect(matches).toHaveLength(1);
    const fnStart = landingJs.indexOf('function refreshProcessAvailability');
    const assignAt = landingJs.indexOf('ui.processBtn.disabled = disabled;');
    expect(assignAt).toBeGreaterThan(fnStart);
  });

  test('all eight transitions route through refreshProcessAvailability', () => {
    const calls = code(landingJs).match(/refreshProcessAvailability\(/g) || [];
    // 1 definition + 1 preflight call + 7 transition call sites.
    expect(calls).toHaveLength(9);
    expect(landingJs).not.toContain('updateProcessAvailabilityHint');
  });

  test('the hint element exists in the Landing HTML', () => {
    expect(landingHtml).toContain('id="processAvailabilityHint"');
  });

  test('Process lives in the transport dock, not a sticky CTA (Randy, 2026-12-02)', () => {
    expect(landingHtml).not.toContain('v3-sticky-cta');
    // #processBtn starts inside #landingProcessSlot; #cancelProcessBtn sits
    // beside it in the same Processing group. placeProcess() still moves
    // Process to the collapsed bar on init — that behaviour is unchanged.
    const slot = landingHtml.match(/<div[^>]*id="landingProcessSlot"[^>]*>[\s\S]*?<\/div>/);
    expect(slot).not.toBeNull();
    expect(slot[0]).toContain('id="processBtn"');
    const slotAt = landingHtml.indexOf('id="landingProcessSlot"');
    const cancelAt = landingHtml.indexOf('id="cancelProcessBtn"');
    const statusAt = landingHtml.indexOf('id="landingTransportStatus"');
    expect(cancelAt).toBeGreaterThan(slotAt);
    expect(statusAt).toBeGreaterThan(cancelAt);
    expect(landingHtml).not.toContain('v3-row__end');
  });
});
