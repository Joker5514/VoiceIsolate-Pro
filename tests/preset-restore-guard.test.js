/**
 * Restore-path disabled-preset guard (fix 3 §4.3).
 *
 * A saved session can name a preset that has since been disabled. The
 * ordinary selector blocks it, but the restore path used to assign the
 * saved parameters and preset name without checking — routing around the
 * disabled-preset policy. These tests drive the real
 * _restoreTrackStateParams body against canned track-state rows:
 *   disabled saved preset  -> workflow default + warning, no saved values
 *   alias of a disabled    -> same (aliases resolve before the check)
 *   unknown saved preset   -> same (fail closed, never Voice Clarity)
 *   enabled / custom       -> restores normally
 */
'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const appSource = fs.readFileSync(path.join(root, 'public/app/app.js'), 'utf8').replace(/\r\n/g, '\n');

function methodSource(name, signature) {
  const start = appSource.indexOf(`\n  ${name}(${signature}) {`);
  if (start < 0) throw new Error(`method ${name}(${signature}) not found in app.js`);
  const end = appSource.indexOf('\n  }\n', start);
  return appSource.slice(start + 1, end + 4);
}

function asyncMethodSource(name, signature) {
  const start = appSource.indexOf(`\n  async ${name}(${signature}) {`);
  if (start < 0) throw new Error(`method ${name}(${signature}) not found in app.js`);
  const end = appSource.indexOf('\n  }\n', start);
  return appSource.slice(start + 1, end + 4);
}

let S; // ParameterSchema
let PRESETS;

beforeAll(async () => {
  S = await import('../src/core/ParameterSchema.js');
  const cal = await import('../src/core/PresetCalibration.js');
  PRESETS = cal.getCalibratedPresets();
  // A user custom preset, as merged into the app catalog from localStorage.
  PRESETS['My Custom'] = { ...PRESETS['Podcast Clean'] };
});

function fakeSelect(initial) {
  const names = Object.keys(PRESETS);
  const options = names.map((n) => ({ value: n, textContent: n }));
  return { options, value: initial, dispatched: 0, dispatchEvent() { this.dispatched += 1; } };
}

// Faithful mirror of public/app/app.js resolvePresetNameLocal.
function resolvePresetNameLocal(name) {
  const redirects = { 'Whisper in a Club': 'Aggressive Isolate', 'Stadium Crowd': 'Surveillance' };
  if (!name) return 'Voice Clarity';
  if (PRESETS[name] && !redirects[name]) return name;
  if (redirects[name] && PRESETS[redirects[name]]) return redirects[name];
  if (PRESETS[name]) return name;
  return redirects[name] || name || 'Voice Clarity';
}

function buildHarness(row) {
  const logs = [];
  const notes = [];
  const saves = [];
  const win = { VIP_PARAMS: {} };
  const factory = new Function(
    'PRESETS', 'WorkflowTier', 'resolvePresetNameLocal', 'structuredLog',
    'getTrackState', 'migrateParamSnapshot', 'scheduleSaveTrackState',
    'window', 'WORKER_ONLY_SPECTRAL_IDS', 'notes',
    `return class Harness {
      constructor() {
        this.params = {}; this._userTouchedSliders = new Set();
        this._sliderLocks = new Set(); this.liveChainBuilt = false;
        this.dom = { presetSel: arguments[0] };
        this._acknowledgedPresetName = null;
      }
      _isSliderLocked() { return false; }
      _setSliderUi(id, v) { this.params[id] = v; window.VIP_PARAMS[id] = v; return true; }
      _setWhisperMode() {}
      _syncBridgeParams() {}
      _scheduleSessionPersist() {}
      showNotification(msg, kind) { notes.push({ msg, kind }); }
      getEffectiveParams(p) { return { ...p }; }
      _clearWorkerOnlyParamsNotInPreset(preset) {
        if (!preset) return;
        for (const id of WORKER_ONLY_SPECTRAL_IDS) {
          if (Object.prototype.hasOwnProperty.call(preset, id)) continue;
          if (window.VIP_PARAMS) delete window.VIP_PARAMS[id];
          if (this.params) delete this.params[id];
        }
      }
      ${methodSource('applyPreset', 'name, options = {}')}
      ${asyncMethodSource('_restoreTrackStateParams', 'fileId')}
    };`,
  );
  const Harness = factory(
    PRESETS,
    { shouldSkipAutoCalibrate: () => false, getDefaultPreset: () => 'Podcast Clean' },
    resolvePresetNameLocal,
    (level, msg, data) => logs.push({ level, msg, data }),
    async () => row,
    (params) => ({ params, changed: [], warnings: [], version: 1 }),
    (fileId, state) => saves.push({ fileId, state }),
    win,
    S.WORKER_ONLY_SPECTRAL_IDS,
    notes,
  );
  const sel = fakeSelect('Podcast Clean');
  const app = new Harness(sel);
  return { app, sel, logs, notes, saves, win };
}

describe('restore validates the saved preset before restoring values', () => {
  test('disabled saved preset falls back to the workflow default', async () => {
    const { app, sel, notes, win } = buildHarness({
      params: { gateThresh: -10 },
      presetName: 'Aggressive Isolate',
      meta: {},
    });
    await app._restoreTrackStateParams('file-1');
    expect(app._activePresetName).toBe('Podcast Clean');
    expect(sel.value).toBe('Podcast Clean');
    // The disabled preset's saved values were never restored.
    expect(win.VIP_PARAMS.gateThresh).toBe(PRESETS['Podcast Clean'].gateThresh);
    expect(win.VIP_PARAMS.gateThresh).not.toBe(-10);
    expect(notes.some((n) => n.kind === 'warn' && n.msg.includes('Aggressive Isolate') && n.msg.includes('Podcast Clean'))).toBe(true);
  });

  test('alias of a disabled preset falls back the same way', async () => {
    const { app, sel, notes, win } = buildHarness({
      params: { gateThresh: -10 },
      presetName: 'Whisper in a Club',
      meta: {},
    });
    await app._restoreTrackStateParams('file-1');
    expect(app._activePresetName).toBe('Podcast Clean');
    expect(sel.value).toBe('Podcast Clean');
    expect(win.VIP_PARAMS.gateThresh).not.toBe(-10);
    expect(notes.some((n) => n.kind === 'warn' && n.msg.includes('Whisper in a Club'))).toBe(true);
  });

  test('unknown saved preset falls back instead of becoming Voice Clarity', async () => {
    const { app, sel, win } = buildHarness({
      params: { gateThresh: -10 },
      presetName: 'Voice Clarty',
      meta: {},
    });
    await app._restoreTrackStateParams('file-1');
    expect(app._activePresetName).toBe('Podcast Clean');
    expect(sel.value).toBe('Podcast Clean');
    expect(win.VIP_PARAMS.gateThresh).not.toBe(-10);
  });

  test('enabled saved preset restores its saved values', async () => {
    const { app, sel, notes, win } = buildHarness({
      params: { gateThresh: -60 },
      presetName: 'Podcast Clean',
      meta: {},
    });
    await app._restoreTrackStateParams('file-1');
    expect(app._activePresetName).toBe('Podcast Clean');
    expect(sel.value).toBe('Podcast Clean');
    expect(win.VIP_PARAMS.gateThresh).toBe(-60);
    expect(notes.some((n) => n.kind === 'warn' && n.msg.includes('unavailable'))).toBe(false);
  });

  test('ordinary custom preset still restores successfully', async () => {
    const { app, sel, notes, win } = buildHarness({
      params: { gateThresh: -61 },
      presetName: 'My Custom',
      meta: {},
    });
    await app._restoreTrackStateParams('file-1');
    expect(app._activePresetName).toBe('My Custom');
    expect(sel.value).toBe('My Custom');
    expect(win.VIP_PARAMS.gateThresh).toBe(-61);
    expect(notes.some((n) => n.kind === 'warn' && n.msg.includes('unavailable'))).toBe(false);
  });
});
