/**
 * @jest-environment jsdom
 *
 * Output-panel "Master" UI pass (fix/output-master-panel).
 * jsdom tests for the DspSlider master variant + the OutputMaster controller.
 * UI-only: no DSP math, no worklet ports, no live browser.
 */
'use strict';

/* global document, KeyboardEvent, MouseEvent, WheelEvent, localStorage */

let createDspSliderRow;
let initOutputMaster;
let dbToLevel;

// Mirror of OUTPUT_MASTER_CONFIG in public/app/app.js (pinned by the source
// guards in tests/ui-fix-layout-guards.test.js — keep both in sync).
const MASTER_CONFIGS = {
  outGain: {
    tickEvery: 6, tickLabels: [-24, 0, 12], boldTicks: [0], defaultNotch: true,
    fineStep: 0.1,
    gainZones: [{ above: 0, zone: 'hot' }, { above: 9, zone: 'clip' }],
  },
  dryWet: {
    endLabels: ['DRY', 'WET'], snapPoints: [0, 50, 100], snapZone: 3, fineStep: 0.1,
  },
  ditherAmt: {
    segmented: [0, 1, 2, 3],
    segmentedLabels: ['Off', 'TPDF', 'Error feedback', 'Strong error feedback'],
    fineStep: 1,
  },
  outWidth: { detent: 100, detentZone: 3, fineStep: 0.1 },
};
const SPECS = {
  outGain: { id: 'outGain', label: 'Output Gain', min: -24, max: 12, step: 0.5, val: 0, unit: 'dB', rt: true },
  dryWet: { id: 'dryWet', label: 'Dry / Wet', min: 0, max: 100, step: 5, val: 100, unit: '%', rt: true },
  ditherAmt: { id: 'ditherAmt', label: 'Dither', min: 0, max: 3, step: 1, val: 0, unit: '', rt: false },
  outWidth: { id: 'outWidth', label: 'Output Width', min: 0, max: 200, step: 10, val: 100, unit: '%', rt: true },
};

beforeAll(async () => {
  ({ createDspSliderRow } = await import('../src/presentation/DspSlider.js'));
  ({ initOutputMaster, dbToLevel } = await import('../src/presentation/OutputMaster.js'));
});

/**
 * Build one Master row the way app.js _appendSliderRow does: widget with the
 * master config, onChange writing params + firing the record hook.
 */
function buildMasterRow(app, id, changes) {
  const widget = createDspSliderRow({
    document,
    spec: SPECS[id],
    value: SPECS[id].val,
    master: MASTER_CONFIGS[id],
    isLocked: () => !!app._locked[id],
    onToggleLock: () => { app._locked[id] = !app._locked[id]; widget.setLocked(app._locked[id]); },
    onReset: () => { app._setSliderUi(id, SPECS[id].val); },
    onChange: (cid, v, meta = {}) => {
      app.params[cid] = v;
      if (cid === 'outWidth') app.params.stereoWidth = v;
      changes.push({ id: cid, value: v, source: meta.source });
      if (OUTPUT_IDS.has(cid)) {
        app._onOutputSliderChange?.(cid, v, { source: meta.source, programmatic: meta.source === 'programmatic', dragging: !!meta.dragging });
      }
      if ((cid === 'outGain' || cid === 'limThresh') && typeof app._updateOutPeakReadout === 'function') {
        app._updateOutPeakReadout();
      }
    },
    // Mirror of app.js _appendSliderRow: the widget closes a pointer-drag
    // gesture through here so one drag records one undo entry (round 6).
    onDragEnd: (cid, from, to) => app._outputMaster?.endDrag?.(cid, from, to),
  });
  widget._testSetLockedFlag = (v) => { app._locked[id] = v; widget.setLocked(v); };
  return widget;
}

const OUTPUT_IDS = new Set(['outGain', 'dryWet', 'ditherAmt', 'outWidth']);

/**
 * Full panel harness: real #section-output nesting (#group-output wrapper,
 * .group-toolbar, #tab-out), a stub app with the _setSliderUi pipeline
 * funnel, and the 4 Master rows mounted.
 */
function buildPanel() {
  document.body.innerHTML =
    '<details class="slider-group vip-section" id="section-output" open>' +
    '<div id="group-output" class="slider-group-content vip-section-body">' +
    '<div class="group-toolbar"><button type="button" class="btn btn-outline btn-reset-group">Reset group</button></div>' +
    '<p class="group-desc">Final mastering.</p>' +
    '<div id="tab-out" class="slider-panel"></div>' +
    '<div class="vip-panel-resize-handle vip-panel-resize-handle--width" role="slider" aria-valuenow="340" aria-valuetext="340 pixels"></div>' +
    '</div></details>' +
    '<div id="hPeak">-12.0 dB</div>';
  localStorage.clear();
  const changes = [];
  const app = {
    params: { outGain: 0, dryWet: 100, ditherAmt: 0, outWidth: 100, limThresh: -1, stereoWidth: 100 },
    _locked: {},
    _sliderRows: {},
    _setSliderUi(id, value) {
      app.params[id] = value;
      const w = app._sliderRows[id]?._dspSlider;
      if (w) w.setValue(value, { silent: true });
      app._onOutputSliderChange?.(id, value, { source: 'programmatic', programmatic: true });
      // Mirror of app.js _setSliderUiInner (pinned by the source guard in
      // tests/ui-fix-layout-guards.test.js): programmatic applies refresh
      // the expected-peak readout too, or Reset/undo/A-B leave it stale.
      if ((id === 'outGain' || id === 'limThresh') && typeof app._updateOutPeakReadout === 'function') {
        app._updateOutPeakReadout();
      }
      return true;
    },
  };
  const widgets = {};
  const tabOut = document.getElementById('tab-out');
  for (const id of OUTPUT_IDS) {
    const w = buildMasterRow(app, id, changes);
    widgets[id] = w;
    app._sliderRows[id] = { _dspSlider: w };
    tabOut.appendChild(w.row);
  }
  const controller = initOutputMaster(app, { document, localStorage });
  app._outputMaster = controller; // mirror of app.js _initOutputMaster
  // Mirror of app.js _initOutputMaster: wire the record hook.
  app._onOutputSliderChange = (id, v, meta) => controller?.recordChange(id, v, meta);
  return { app, controller, widgets, changes, section: document.getElementById('section-output') };
}

function wheel(range, deltaY, opts = {}) {
  range.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true, ...opts }));
}

describe('DspSlider master variant', () => {
  test('outGain ticks every 6 dB, bold 0 dB tick, labels, default notch at 0', () => {
    const w = createDspSliderRow({
      document, spec: SPECS.outGain, value: 0, master: MASTER_CONFIGS.outGain, onChange: () => {},
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    const ticks = [...w.row.querySelectorAll('.vip-master-tick')];
    expect(ticks).toHaveLength(7); // -24 -18 -12 -6 0 6 12
    const major = w.row.querySelector('.vip-master-tick.is-major');
    expect(major).not.toBeNull();
    expect(major.style.left).toBe('66.67%'); // 0 dB sits 24/36 across
    const labels = [...w.row.querySelectorAll('.vip-master-tick-label')].map((el) => el.textContent);
    expect(labels).toEqual(['-24', '0', '+12']);
    const notch = w.row.querySelector('.vip-master-notch');
    expect(notch).not.toBeNull();
    expect(notch.style.getPropertyValue('--notch-pct')).toBe('0.667'); // registry default 0, NOT 6
    expect(w.row.classList.contains('vip-master-row')).toBe(true);
    expect(w.row.dataset.masterId).toBe('outGain');
    w.dispose();
  });

  test('gain zones: amber above 0 dB, red above +9 dB, none at/below 0', () => {
    const w = createDspSliderRow({
      document, spec: SPECS.outGain, value: 0, master: MASTER_CONFIGS.outGain, onChange: () => {},
    });
    expect(w.row.dataset.gainZone).toBe('');
    w.setValue(-6, { silent: true });
    expect(w.row.dataset.gainZone).toBe('');
    w.setValue(6, { silent: true });
    expect(w.row.dataset.gainZone).toBe('hot');
    w.setValue(10, { silent: true });
    expect(w.row.dataset.gainZone).toBe('clip');
    w.setValue(9, { silent: true });
    expect(w.row.dataset.gainZone).toBe('hot'); // +9 is the boundary: red only ABOVE it
    w.dispose();
  });

  test('wheel over a focused slider: ±1 step, Shift fine 0.1, Alt coarse x10', () => {
    const changes = [];
    const w = createDspSliderRow({
      document, spec: SPECS.outGain, value: 0, master: MASTER_CONFIGS.outGain,
      onChange: (_id, v, meta) => changes.push({ v, source: meta.source }),
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    // Unfocused wheel must not hijack page scroll.
    wheel(w.range, -100);
    expect(changes).toHaveLength(0);
    expect(w.value).toBe(0);
    w.range.focus();
    wheel(w.range, -100); // up = +1 step
    expect(w.value).toBe(0.5);
    expect(changes.at(-1)).toEqual({ v: 0.5, source: 'wheel' });
    wheel(w.range, 100); // down = -1 step
    expect(w.value).toBe(0);
    wheel(w.range, -100, { shiftKey: true }); // fine 0.1
    expect(w.value).toBe(0.1);
    wheel(w.range, -100, { altKey: true }); // coarse 0.5 * 10 = 5, snapped to the 0.5 grid
    expect(w.value).toBe(5);
    wheel(w.range, 100, { ctrlKey: true }); // coarse down
    expect(w.value).toBe(0);
    w.dispose();
  });

  test('wheel on a locked slider does nothing', () => {
    const changes = [];
    const locked = { v: true };
    const w = createDspSliderRow({
      document, spec: SPECS.outGain, value: 0, master: MASTER_CONFIGS.outGain,
      isLocked: () => locked.v, onChange: () => changes.push(1),
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    w.range.focus();
    wheel(w.range, -100);
    expect(w.value).toBe(0);
    expect(changes).toHaveLength(0);
    w.dispose();
  });

  test('dryWet snap-assist holds 0/50/100 against fine wheel moves', () => {
    const w = createDspSliderRow({
      document, spec: SPECS.dryWet, value: 100, master: MASTER_CONFIGS.dryWet, onChange: () => {},
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    w.range.focus();
    wheel(w.range, 100, { shiftKey: true }); // fine down from 100 -> snaps back to 100
    expect(w.value).toBe(100);
    w.setValue(95, { silent: true });
    for (let i = 0; i < 10; i++) wheel(w.range, -100, { shiftKey: true });
    expect(w.value).toBeCloseTo(96, 5); // 95 + 10 x 0.1, still outside the ±3 zone
    for (let i = 0; i < 10; i++) wheel(w.range, -100, { shiftKey: true });
    expect(w.value).toBe(100); // 97.0 is within ±3 of 100 -> snaps to 100
    w.setValue(60, { silent: true });
    wheel(w.range, -100); // plain step: 60 -> 65 (no snap point nearby)
    expect(w.value).toBe(65);
    const ends = w.row.querySelector('.vip-master-ends');
    expect(ends.textContent).toMatch(/DRY/);
    expect(ends.textContent).toMatch(/WET/);
    w.dispose();
  });

  test('outWidth center detent at 100 with ±3 snap zone', () => {
    const w = createDspSliderRow({
      document, spec: SPECS.outWidth, value: 100, master: MASTER_CONFIGS.outWidth, onChange: () => {},
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    w.range.focus();
    wheel(w.range, 100, { shiftKey: true }); // fine down from 100 -> detent holds 100
    expect(w.value).toBe(100);
    w.setValue(102, { silent: true });
    wheel(w.range, 100, { shiftKey: true }); // 101.9 -> within ±3 -> detent pulls to 100
    expect(w.value).toBe(100);
    w.setValue(110, { silent: true });
    wheel(w.range, 100); // plain step: 110 -> 100 lands on the detent exactly
    expect(w.value).toBe(100);
    w.dispose();
  });

  test('dither renders segmented buttons 0/1/2/3 and keeps the range in the DOM', () => {
    const changes = [];
    const w = createDspSliderRow({
      document, spec: SPECS.ditherAmt, value: 0, master: MASTER_CONFIGS.ditherAmt,
      onChange: (_id, v, meta) => changes.push({ v, source: meta.source }),
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    const buttons = [...w.row.querySelectorAll('.vip-master-seg-btn')];
    expect(buttons.map((b) => b.textContent)).toEqual(['0', '1', '2', '3']);
    expect(buttons[0].classList.contains('is-active')).toBe(true);
    expect(buttons[0].getAttribute('aria-checked')).toBe('true');
    expect(buttons[0].getAttribute('role')).toBe('radio');
    // The range stays (hidden) so ids/aria/setValue/presets keep working.
    expect(w.range.hidden).toBe(true);
    expect(w.range.getAttribute('aria-hidden')).toBe('true');
    expect(w.range.tabIndex).toBe(-1);
    buttons[2].click();
    expect(w.value).toBe(2);
    expect(changes.at(-1)).toEqual({ v: 2, source: 'segmented' });
    expect(buttons[2].classList.contains('is-active')).toBe(true);
    expect(buttons[0].classList.contains('is-active')).toBe(false);
    // Arrow-key radio behaviour.
    buttons[2].focus();
    buttons[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(w.value).toBe(3);
    w.dispose();
  });

  test('floating tooltip shows while dragging and hides on release', () => {
    const w = createDspSliderRow({
      document, spec: SPECS.outGain, value: 3, master: MASTER_CONFIGS.outGain, onChange: () => {},
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    const tip = w.row.querySelector('.vip-master-tip');
    expect(tip).not.toBeNull();
    expect(tip.classList.contains('is-visible')).toBe(false);
    w.range.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(tip.classList.contains('is-visible')).toBe(true);
    expect(tip.style.getPropertyValue('--tip-pct')).toBe('0.750'); // (3+24)/36
    expect(tip.textContent).toMatch(/3/);
    w.range.dispatchEvent(new Event('pointerup', { bubbles: true }));
    expect(tip.classList.contains('is-visible')).toBe(false);
    w.dispose();
  });

  test('double-click on the label resets to the registry default', () => {
    const w = createDspSliderRow({
      document, spec: SPECS.outGain, value: 0, master: MASTER_CONFIGS.outGain, onChange: () => {},
    });
    document.body.innerHTML = '';
    document.body.appendChild(w.row);
    w.setValue(8, { silent: true });
    expect(w.value).toBe(8);
    w.row.querySelector('.sr-label').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(w.value).toBe(0);
    w.dispose();
  });

  test('a row without master config gets no Master decorations', () => {
    const w = createDspSliderRow({
      document,
      spec: { id: 'nrAmount', label: 'NR Amount', min: 0, max: 100, step: 5, val: 50, unit: '%' },
      value: 50, onChange: () => {},
    });
    expect(w.row.classList.contains('vip-master-row')).toBe(false);
    expect(w.row.querySelector('.vip-master-ticks')).toBeNull();
    expect(w.row.querySelector('.vip-master-tip')).toBeNull();
    expect(w.row.querySelector('.vip-master-seg')).toBeNull();
    w.dispose();
  });
});

describe('OutputMaster controller', () => {
  test('init builds layout, meter, toolbar buttons and the peak readout', () => {
    const { controller, section } = buildPanel();
    expect(controller).not.toBeNull();
    const layout = section.querySelector('.vip-master-layout');
    expect(layout).not.toBeNull();
    expect(layout.contains(document.getElementById('tab-out'))).toBe(true);
    const meter = document.getElementById('vipOutMeter');
    expect(meter).not.toBeNull();
    expect(meter.querySelectorAll('.vip-out-meter-fill')).toHaveLength(2);
    expect(meter.querySelector('#vipOutClip')).not.toBeNull();
    expect(meter.getAttribute('aria-label')).toMatch(/mono output peak/);
    for (const id of ['vipWideMasterBtn', 'vipAbBtn', 'vipUndoBtn', 'vipRedoBtn', 'vipDensityBtn']) {
      expect(document.getElementById(id)).not.toBeNull();
    }
    expect(document.getElementById('vipUndoBtn').disabled).toBe(true);
    expect(document.getElementById('vipRedoBtn').disabled).toBe(true);
    const readout = document.getElementById('vipOutPeakReadout');
    expect(readout).not.toBeNull();
    expect(document.querySelector('.vip-master-row[data-master-id="outGain"]').contains(readout)).toBe(true);
  });

  test('undo/redo records the last 20 user changes; programmatic applies do not push', () => {
    const { app, controller, widgets } = buildPanel();
    const drag = (id, v) => {
      widgets[id].range.value = String(v);
      widgets[id].range.dispatchEvent(new Event('input', { bubbles: true }));
    };
    drag('outGain', 6);
    drag('dryWet', 75);
    expect(controller.undoDepth).toBe(2);
    expect(controller.redoDepth).toBe(0);
    expect(app.params.outGain).toBe(6);
    // Programmatic apply (preset / A-B / undo path) keeps the map in sync only.
    app._setSliderUi('outGain', 3);
    expect(controller.undoDepth).toBe(2);
    expect(app.params.outGain).toBe(3);
    // The next user change records FROM the programmatic value.
    drag('outGain', 9);
    expect(controller.undoDepth).toBe(3);
    expect(controller.undo()).toBe(true);
    expect(app.params.outGain).toBe(3);
    expect(controller.redoDepth).toBe(1);
    expect(controller.redo()).toBe(true);
    expect(app.params.outGain).toBe(9);
    // Undo stack caps at 20 (step-5 values so every drag actually changes).
    for (let i = 0; i < 25; i++) drag('dryWet', 100 - (i + 1) * 5);
    expect(controller.undoDepth).toBe(20);
  });

  test('Ctrl+Z / Ctrl+Shift+Z undo from the number field, the range, and after blur — but never hijack free-text undo', () => {
    const { app, controller, widgets, section } = buildPanel();
    widgets.outGain.range.value = '6';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    expect(controller.undoDepth).toBe(1);
    // Live check #4: Ctrl+Z after a typed entry did nothing. The Master
    // rows' own number inputs hold committed values (not free text), so
    // Ctrl+Z on them performs panel undo.
    widgets.outGain.number.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(0);
    expect(controller.undoDepth).toBe(0);
    expect(section).not.toBeNull();
    // Ctrl+Shift+Z on the number field redoes.
    widgets.outGain.number.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(6);
    expect(controller.undoDepth).toBe(1);
    // Ctrl+Z on the range still performs panel undo.
    widgets.outGain.range.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(0);
    // True free-text fields outside the panel keep native undo: Ctrl+Z
    // must NOT touch the panel stack from them.
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect(controller.undoDepth).toBe(0);
    expect(app.params.outGain).toBe(0);
    const search = document.createElement('input');
    search.type = 'search';
    document.body.appendChild(search);
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect(controller.undoDepth).toBe(0);
    // Enter commits a typed value and blurs the field, so focus is on
    // <body> when Ctrl+Z arrives (live check #4) — panel undo must still
    // fire from there.
    widgets.outGain.range.dispatchEvent(new KeyboardEvent('keydown', { key: 'Z', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(6);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(0);
    expect(controller.undoDepth).toBe(0);
  });

  test('peak readout never breaks a value+unit token across lines (live check #4)', () => {
    const { widgets } = buildPanel();
    document.getElementById('hPeak').textContent = '--'; // no audio: placeholder branch
    widgets.outGain.range.value = '12';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    const readout = document.getElementById('vipOutPeakReadout');
    // textContent is unchanged — the tokens are spans, not different text.
    expect(readout.textContent).toBe('Peak — dBFS · limiter -1.0 dBFS · gain +12.0 dB');
    expect(readout.innerHTML).toContain('<span class="vip-nobr">+12.0 dB</span>');
    expect(readout.innerHTML).toContain('<span class="vip-nobr">-1.0 dBFS</span>');
    expect(readout.innerHTML).toContain('<span class="vip-nobr">— dBFS</span>');
  });

  test('A/B snapshots A, then B, and switches between them; double-click clears', () => {
    const { app, controller, widgets } = buildPanel();
    const abBtn = document.getElementById('vipAbBtn');
    abBtn.click(); // snapshot A = {0, 100, 0, 100}
    expect(abBtn.textContent).toBe('A/B: A');
    widgets.outGain.range.value = '6';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    expect(app.params.outGain).toBe(6);
    abBtn.click(); // snapshot B = tweaked state, apply A
    expect(app.params.outGain).toBe(0);
    expect(abBtn.textContent).toBe('A/B: A');
    widgets.dryWet.range.value = '50';
    widgets.dryWet.range.dispatchEvent(new Event('input', { bubbles: true }));
    abBtn.click(); // save tweaked A, apply B
    expect(app.params.outGain).toBe(6);
    expect(app.params.dryWet).toBe(100);
    expect(abBtn.textContent).toBe('A/B: B');
    abBtn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    expect(abBtn.textContent).toBe('A/B');
    expect(controller.abState.current).toBeNull();
  });

  test('Wide Master widens the rack via --vip-rack-w and persists', () => {
    const { app } = buildPanel();
    expect(app).not.toBeNull();
    const wideBtn = document.getElementById('vipWideMasterBtn');
    const handle = document.querySelector('.vip-panel-resize-handle--width');
    localStorage.setItem('vip-panel-sizes', JSON.stringify({ rackW: 400 }));
    wideBtn.click();
    // Round 3: the vars are written on <body>, not <html> — --ec-rack-w is
    // declared on body.eng-console (engineer-console.css:22), and a body's
    // own declaration beats the value inherited from <html>, so the round-2
    // <html> write left the plain grid's track at 360px (live check).
    expect(document.body.style.getPropertyValue('--vip-rack-w')).toBe('560px');
    // The plain (non-.ws) grid reads --ec-rack-w — Wide Master must write
    // it too, or the rack stays put on that layout (live check).
    expect(document.body.style.getPropertyValue('--ec-rack-w')).toBe('560px');
    expect(document.documentElement.style.getPropertyValue('--ec-rack-w')).toBe('');
    expect(handle.getAttribute('aria-valuenow')).toBe('560');
    expect(document.body.classList.contains('vip-master-wide')).toBe(true);
    expect(localStorage.getItem('vip.output.wideMaster.v1')).toBe('1');
    expect(wideBtn.getAttribute('aria-pressed')).toBe('true');
    wideBtn.click();
    expect(document.body.style.getPropertyValue('--vip-rack-w')).toBe('');
    expect(document.body.style.getPropertyValue('--ec-rack-w')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--vip-rack-w')).toBe('400px'); // stored size restored on <html>
    expect(document.documentElement.style.getPropertyValue('--ec-rack-w')).toBe('');
    expect(handle.getAttribute('aria-valuenow')).toBe('400');
    expect(document.body.classList.contains('vip-master-wide')).toBe(false);
    expect(localStorage.getItem('vip.output.wideMaster.v1')).toBe('0');
  });

  test('expected-peak readout shows the gain term with no peak, and the numeric value with a peak', () => {
    const { app, controller } = buildPanel();
    const readout = document.getElementById('vipOutPeakReadout');
    expect(readout).not.toBeNull();
    // No peak: #hPeak is '--' → the placeholder names the gain, so the
    // readout visibly responds to gain changes (live check: it stayed
    // '— dBFS' at +6 and +12 dB).
    document.getElementById('hPeak').textContent = '--';
    controller.updateOutPeakReadout();
    expect(readout.textContent).toBe('Peak — dBFS · limiter -1.0 dBFS · gain +0.0 dB');
    app._setSliderUi('outGain', 6);
    controller.updateOutPeakReadout();
    expect(readout.textContent).toBe('Peak — dBFS · limiter -1.0 dBFS · gain +6.0 dB');
    // Mocked peak: numeric expected = peak + gain, flagged over the limiter.
    // (The numeric live path needs real audio; the browser was told not to
    // upload any, so this jsdom check is the verification for the math.)
    document.getElementById('hPeak').textContent = '+2.0 dB';
    controller.updateOutPeakReadout();
    expect(readout.textContent).toBe('Peak 8.0 dBFS · limiter -1.0 dBFS — over limiter');
    expect(readout.classList.contains('is-over')).toBe(true);
    // Back under the limiter: no flag.
    document.getElementById('hPeak').textContent = '-12.0 dB';
    controller.updateOutPeakReadout();
    expect(readout.textContent).toBe('Peak -6.0 dBFS · limiter -1.0 dBFS');
    expect(readout.classList.contains('is-over')).toBe(false);
  });

  test('Reset, undo and A/B restore refresh the expected-peak readout (live check: stale gain after Reset)', () => {
    const { app, controller, widgets } = buildPanel();
    const readout = document.getElementById('vipOutPeakReadout');
    document.getElementById('hPeak').textContent = '--'; // no audio: placeholder names the gain
    // User drags gain to +12: the onChange path refreshes the readout.
    widgets.outGain.range.value = '12';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    expect(app.params.outGain).toBe(12);
    expect(readout.textContent).toBe('Peak \u2014 dBFS \u00b7 limiter -1.0 dBFS \u00b7 gain +12.0 dB');
    // Reset is a programmatic apply (via _setSliderUi): the readout must
    // follow without a reload. The old pipeline never called the updater
    // on this path, so it stayed at "gain +12.0 dB" (live check).
    widgets.outGain.resetBtn.click();
    expect(app.params.outGain).toBe(0);
    expect(readout.textContent).toBe('Peak \u2014 dBFS \u00b7 limiter -1.0 dBFS \u00b7 gain +0.0 dB');
    // Undo of a change refreshes it too.
    widgets.outGain.range.value = '6';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    expect(readout.textContent).toBe('Peak \u2014 dBFS \u00b7 limiter -1.0 dBFS \u00b7 gain +6.0 dB');
    controller.undo();
    expect(app.params.outGain).toBe(0);
    expect(readout.textContent).toBe('Peak \u2014 dBFS \u00b7 limiter -1.0 dBFS \u00b7 gain +0.0 dB');
    // A/B switch refreshes it too.
    controller.toggleAB(); // snapshots A (gain 0)
    widgets.outGain.range.value = '12';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    controller.toggleAB(); // snapshots B (gain 12), switches back to A (gain 0)
    expect(app.params.outGain).toBe(0);
    expect(readout.textContent).toBe('Peak \u2014 dBFS \u00b7 limiter -1.0 dBFS \u00b7 gain +0.0 dB');
  });

  test('a slider drag records ONE undo entry; one Ctrl+Z undoes the whole drag (live check #5)', () => {
    const { app, controller, widgets } = buildPanel();
    const readout = document.getElementById('vipOutPeakReadout');
    document.getElementById('hPeak').textContent = '--'; // no audio: placeholder names the gain
    expect(controller.undoDepth).toBe(0);
    // Simulate a pointer drag: pointerdown at 0, input events 0 → +7,
    // pointerup. Each input event used to push its own undo entry, so one
    // Ctrl+Z only stepped 7 → 6 (six presses to reach 0).
    widgets.outGain.range.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    for (const v of [1, 2, 4, 6, 7]) {
      widgets.outGain.range.value = String(v);
      widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    }
    expect(app.params.outGain).toBe(7);
    widgets.outGain.range.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    expect(controller.undoDepth).toBe(1);
    // One Ctrl+Z undoes the whole drag (not one step of it), and the
    // readout follows.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(0);
    expect(readout.textContent).toBe('Peak — dBFS · limiter -1.0 dBFS · gain +0.0 dB');
    expect(controller.undoDepth).toBe(0);
    expect(controller.redoDepth).toBe(1);
    // Redo restores the whole drag too.
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true }));
    expect(app.params.outGain).toBe(7);
    expect(controller.undoDepth).toBe(1);
  });

  test('density toggle switches Comfortable/Compact and persists', () => {
    buildPanel();
    const densityBtn = document.getElementById('vipDensityBtn');
    expect(densityBtn.textContent).toBe('Density: Comfortable');
    densityBtn.click();
    expect(document.body.classList.contains('vip-density-compact')).toBe(true);
    expect(densityBtn.textContent).toBe('Density: Compact');
    expect(localStorage.getItem('vip.output.density.v1')).toBe('compact');
    densityBtn.click();
    expect(document.body.classList.contains('vip-density-compact')).toBe(false);
    expect(localStorage.getItem('vip.output.density.v1')).toBe('comfortable');
  });

  test('meter drives both bars from the mono peak, holds the peak, latches clip', () => {
    const { controller } = buildPanel();
    const meter = document.getElementById('vipOutMeter');
    const fills = [...meter.querySelectorAll('.vip-out-meter-fill')];
    const holds = [...meter.querySelectorAll('.vip-out-meter-hold')];
    controller.updateMeter(-6); // (-6+60)/60 = 0.9
    expect(fills[0].style.transform).toBe('scaleY(0.900)');
    expect(fills[1].style.transform).toBe('scaleY(0.900)');
    expect(holds[0].style.bottom).toBe('90%');
    expect(document.getElementById('vipOutMeterDb').textContent).toBe('-6.0 dBFS');
    expect(document.getElementById('vipOutClip').classList.contains('is-clipping')).toBe(false);
    controller.updateMeter(-30); // live level drops, hold stays
    expect(fills[0].style.transform).toBe('scaleY(0.500)');
    expect(holds[0].style.bottom).toBe('90%');
    controller.updateMeter(0); // over the -0.5 dBFS clip threshold
    expect(document.getElementById('vipOutClip').classList.contains('is-clipping')).toBe(true);
    controller.updateMeter(-0.7); // hysteresis: inside the -0.5..-1.0 band, stays latched
    expect(document.getElementById('vipOutClip').classList.contains('is-clipping')).toBe(true);
    controller.updateMeter(-1.5); // below the -1.0 release threshold: unlatches
    expect(document.getElementById('vipOutClip').classList.contains('is-clipping')).toBe(false);
  });

  test('expected-peak readout flags when gain would push the peak over limThresh', () => {
    const { app, controller, widgets } = buildPanel();
    const readout = document.getElementById('vipOutPeakReadout');
    // #hPeak says -12.0 dB, outGain 0 -> expected -12.0, limiter -1: no flag.
    controller.updateOutPeakReadout();
    expect(readout.textContent).toMatch(/Peak -12\.0 dBFS · limiter -1\.0 dBFS/);
    expect(readout.classList.contains('is-over')).toBe(false);
    // Live peak -3 dB with outGain 0 -> expected -3.0: still under.
    controller.updateOutPeakReadout(-3);
    expect(readout.textContent).toMatch(/Peak -3\.0 dBFS/);
    expect(readout.classList.contains('is-over')).toBe(false);
    // Same peak with outGain +6 -> expected +3.0: over the -1 limiter.
    widgets.outGain.range.value = '6';
    widgets.outGain.range.dispatchEvent(new Event('input', { bubbles: true }));
    expect(app.params.outGain).toBe(6);
    controller.updateOutPeakReadout(-3);
    expect(readout.textContent).toMatch(/Peak 3\.0 dBFS · limiter -1\.0 dBFS — over limiter/);
    expect(readout.classList.contains('is-over')).toBe(true);
  });

  test('expected-peak readout shows a placeholder with no audio (never blank)', () => {
    const { controller } = buildPanel();
    const readout = document.getElementById('vipOutPeakReadout');
    // Fresh load with no audio: #hPeak is "--", so no peak is known — the
    // readout must still render (live check: it was missing entirely).
    // Round 3: the placeholder names the gain, so it visibly responds to
    // gain changes (live check: it stayed '— dBFS' at +6 and +12 dB).
    document.getElementById('hPeak').textContent = '--';
    controller.updateOutPeakReadout();
    expect(readout.textContent).toBe('Peak — dBFS · limiter -1.0 dBFS · gain +0.0 dB');
    expect(readout.classList.contains('is-over')).toBe(false);
    // Once a peak exists it computes again, with the flag when over.
    controller.updateOutPeakReadout(-3);
    expect(readout.textContent).toMatch(/Peak -3\.0 dBFS · limiter -1\.0 dBFS/);
    expect(readout.classList.contains('is-over')).toBe(false);
  });

  test('dbToLevel uses the same -60..0 dBFS scale as the header VU', () => {
    expect(dbToLevel(-60)).toBe(0);
    expect(dbToLevel(-30)).toBe(0.5);
    expect(dbToLevel(0)).toBe(1);
    expect(dbToLevel(6)).toBe(1);
    expect(dbToLevel(-90)).toBe(0);
  });
});
