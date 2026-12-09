// src/presentation/OutputMaster.js
// ─────────────────────────────────────────────────────────────────────────────
// Output-panel "Master" UI pass (branch fix/output-master-panel).
//
// Builds the Master chrome around #section-output / #tab-out and wires the
// interaction the panel needs, without touching DSP logic, parameter IDs,
// VIP_PARAMS keys, aria-labels, or RT/Lock/Reset behaviour:
//
//   • vertical stereo L/R output meter (#vipOutMeter) next to the sliders —
//     fed by the SAME mono OUT peak the header VU uses (visuals-bootstrap.js
//     _updateLufs computes ONE mono peak from the single playback analyser;
//     there are no per-channel L/R peaks anywhere in that path, so both bars
//     are driven from that mono peak and the meter says so — no fake stereo);
//   • "Peak" readout for Output Gain (current peak + outGain,
//     flagged when it would exceed the live Limiter Threshold, limThresh);
//   • toolbar: Wide Master / A/B / Undo / Redo / Density (Comfortable↔Compact);
//   • undo/redo of the last 20 OUTPUT-group slider changes + A/B snapshot.
//
// Value changes always go through app._setSliderUi (the existing pipeline);
// this module never writes VIP_PARAMS directly. The app records user changes
// via the _onOutputSliderChange hook (see public/app/app.js) which calls
// recordChange() here.
// ─────────────────────────────────────────────────────────────────────────────

const OUTPUT_IDS = ['outGain', 'dryWet', 'ditherAmt', 'outWidth'];
const UNDO_LIMIT = 20;
const METER_HOLD_MS = 1500;
const CLIP_ON_DB = -0.5;
const CLIP_OFF_DB = -1.0;
const LS_WIDE = 'vip.output.wideMaster.v1';
const LS_DENSITY = 'vip.output.density.v1';

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

/** Same -60..0 dBFS meter scale the header VU uses (visuals-bootstrap.js). */
export function dbToLevel(db) {
  return clamp01((db + 60) / 60);
}

function safeGet(storage, key) {
  try { return storage ? storage.getItem(key) : null; } catch { return null; }
}
function safeSet(storage, key, value) {
  try { if (storage) storage.setItem(key, value); } catch { /* storage unavailable */ }
}

export function initOutputMaster(app, opts = {}) {
  const doc = opts.document || globalThis.document;
  const storage = opts.localStorage || (typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage : null);
  const section = doc.getElementById('section-output');
  const tabOut = doc.getElementById('tab-out');
  if (!section || !tabOut) return null;

  const getValue = (id) => {
    const widget = app?._sliderRows?.[id]?._dspSlider || app?.sliderRows?.[id]?._dspSlider;
    if (widget && typeof widget.getValue === 'function') return widget.getValue();
    if (app?.params && Number.isFinite(Number(app.params[id]))) return Number(app.params[id]);
    if (Number.isFinite(Number(globalThis.VIP_PARAMS?.[id]))) return Number(globalThis.VIP_PARAMS[id]);
    return undefined;
  };
  const getLimThresh = () => {
    if (app?.params && Number.isFinite(Number(app.params.limThresh))) return Number(app.params.limThresh);
    if (Number.isFinite(Number(globalThis.VIP_PARAMS?.limThresh))) return Number(globalThis.VIP_PARAMS.limThresh);
    return -1; // registry default (slider-map.js / ParameterSchema.js)
  };

  // ── Layout: wrap #tab-out + meter in .vip-master-layout ─────────────────
  // NOTE: #tab-out's parent is #group-output (.vip-section-body), NOT
  // #section-output — insert the wrapper there, not on the section.
  const tabParent = tabOut.parentElement;
  if (!tabParent) return null;
  const layout = doc.createElement('div');
  layout.className = 'vip-master-layout';
  tabParent.insertBefore(layout, tabOut);
  layout.appendChild(tabOut);

  const meter = doc.createElement('div');
  meter.className = 'vip-out-meter';
  meter.id = 'vipOutMeter';
  meter.setAttribute('role', 'img');
  meter.setAttribute(
    'aria-label',
    'Stereo output level meter. Both bars are driven by the same mono output peak; no per-channel peaks are available.',
  );
  meter.innerHTML =
    '<div class="vip-out-meter-head"><span>L</span><span>R</span></div>' +
    '<div class="vip-out-meter-bars">' +
    '<div class="vip-out-meter-bar" data-ch="L"><div class="vip-out-meter-fill"></div><div class="vip-out-meter-hold"></div></div>' +
    '<div class="vip-out-meter-bar" data-ch="R"><div class="vip-out-meter-fill"></div><div class="vip-out-meter-hold"></div></div>' +
    '</div>' +
    '<div class="vip-out-meter-scale" aria-hidden="true">' +
    '<span style="bottom:100%">0</span><span style="bottom:80%">−12</span>' +
    '<span style="bottom:60%">−24</span><span style="bottom:40%">−36</span>' +
    '<span style="bottom:20%">−48</span><span style="bottom:0%">−60</span>' +
    '</div>' +
    '<div class="vip-out-meter-clip" id="vipOutClip" aria-hidden="true">CLIP</div>' +
    '<div class="vip-out-meter-db" id="vipOutMeterDb">−∞ dBFS</div>';
  layout.appendChild(meter);

  const fills = Array.from(meter.querySelectorAll('.vip-out-meter-fill'));
  const holds = Array.from(meter.querySelectorAll('.vip-out-meter-hold'));
  const clipEl = meter.querySelector('#vipOutClip');
  const dbEl = meter.querySelector('#vipOutMeterDb');
  let holdLevel = 0;
  let holdUntil = 0;
  let clipLatched = false;

  /** Drive both bars from the single mono OUT peak (no per-channel data exists). */
  function updateMeter(peakDb) {
    if (!Number.isFinite(peakDb)) return;
    const level = dbToLevel(peakDb);
    const now = Date.now();
    if (level > holdLevel) {
      holdLevel = level;
      holdUntil = now + METER_HOLD_MS;
    } else if (now > holdUntil) {
      holdLevel = level; // hold expired — drop to the live level
    }
    for (const f of fills) f.style.transform = `scaleY(${level.toFixed(3)})`;
    for (const h of holds) h.style.bottom = `${(holdLevel * 100).toFixed(1)}%`;
    if (dbEl) {
      const txt = peakDb <= -59.5 ? '−∞ dBFS' : `${peakDb.toFixed(1)} dBFS`;
      if (dbEl.textContent !== txt) dbEl.textContent = txt;
    }
    if (clipEl) {
      if (!clipLatched && peakDb > CLIP_ON_DB) clipLatched = true;
      else if (clipLatched && peakDb < CLIP_OFF_DB) clipLatched = false;
      clipEl.classList.toggle('is-clipping', clipLatched);
    }
    meter.setAttribute('aria-label',
      `Stereo output level meter, peak ${peakDb <= -59.5 ? 'silence' : `${peakDb.toFixed(1)} dBFS`}. ` +
      'Both bars are driven by the same mono output peak; no per-channel peaks are available.');
  }

  // ── Expected-peak readout (appended to the outGain row) ──────────────────
  const outGainRow = section.querySelector('.vip-master-row[data-master-id="outGain"]');
  const readoutEl = doc.createElement('div');
  readoutEl.className = 'vip-out-peak-readout';
  readoutEl.id = 'vipOutPeakReadout';
  readoutEl.setAttribute('aria-live', 'polite');
  let lastReadoutHtml = '';
  // Value+unit tokens are wrapped so the readout never breaks mid-token
  // ("gain +12.0 / dB" wrapped at Wide Master ON, live check #4). The
  // readout may still wrap at the "·" separators, so narrow racks stay
  // intact; textContent is unchanged, so existing assertions still hold.
  const nobr = (s) => `<span class="vip-nobr">${s}</span>`;
  function updateOutPeakReadout(peakDb) {
    let peak = peakDb;
    if (!Number.isFinite(peak)) {
      // No live peak supplied (e.g. called from an onChange) — parse #hPeak.
      const hPeak = doc.getElementById('hPeak');
      const m = hPeak ? /([+-]?\d+(?:\.\d+)?)/.exec(hPeak.textContent || '') : null;
      peak = m ? Number(m[1]) : null;
    }
    const gain = getValue('outGain');
    const lim = getLimThresh();
    // ALWAYS render: with no audio loaded there is no peak yet (#hPeak is
    // "--"), and the old early return left the readout blank until audio
    // played (live check: the readout text appeared nowhere on the page).
    if (!Number.isFinite(peak) || !Number.isFinite(gain)) {
      // No peak yet: there is no number to show, but the gain term is
      // named so the readout visibly responds to gain changes instead of
      // staying '— dBFS' at +6 and +12 dB (live check: the gain→peak link
      // was invisible). The numeric expected value can only appear once a
      // peak exists (audio playing).
      const gainPart = Number.isFinite(gain)
        ? ` · gain ${nobr(`${(gain >= 0 ? '+' : '') + gain.toFixed(1)} dB`)}`
        : '';
      const html = `Peak ${nobr('— dBFS')} · limiter ${nobr(`${lim.toFixed(1)} dBFS`)}${gainPart}`;
      if (html !== lastReadoutHtml) {
        lastReadoutHtml = html;
        readoutEl.innerHTML = html;
      }
      readoutEl.classList.remove('is-over');
      return;
    }
    const expected = peak + gain;
    const over = expected > lim;
    const html = `Peak ${nobr(`${expected.toFixed(1)} dBFS`)} · limiter ${nobr(`${lim.toFixed(1)} dBFS`)}` +
      (over ? ' — over limiter' : '');
    if (html !== lastReadoutHtml) {
      lastReadoutHtml = html;
      readoutEl.innerHTML = html;
    }
    readoutEl.classList.toggle('is-over', over);
  }
  if (outGainRow) outGainRow.appendChild(readoutEl);

  // ── Toolbar buttons (Wide Master / A/B / Undo / Redo / Density) ─────────
  const toolbar = section.querySelector('.group-toolbar');
  const mkBtn = (id, label, title) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.id = id;
    b.className = 'vip-master-tool-btn';
    b.textContent = label;
    if (title) b.title = title;
    if (toolbar) toolbar.appendChild(b);
    return b;
  };
  const wideBtn = mkBtn('vipWideMasterBtn', 'Wide Master',
    'Widen the rack to 560 px so the Master rows span the full width');
  const abBtn = mkBtn('vipAbBtn', 'A/B',
    'First click snapshots the current Output values as A. Later clicks snapshot the side you are on, then switch to the other side. Double-click clears both snapshots.');
  const undoBtn = mkBtn('vipUndoBtn', 'Undo', 'Undo the last Output slider change (Ctrl+Z)');
  const redoBtn = mkBtn('vipRedoBtn', 'Redo', 'Redo the last undone Output change (Ctrl+Shift+Z)');
  const densityBtn = mkBtn('vipDensityBtn', 'Density: Comfortable',
    'Simple view / Engineer view row density (Comfortable or Compact)');

  // ── Wide Master ──────────────────────────────────────────────────────────
  // Rack width goes through the existing rack-width custom properties (the
  // same mechanism PanelResize.js writes), so the resize handles keep
  // working. TWO variables are written: the .ws workstation grid reads
  // --vip-rack-w, but the plain 3-column grid (engineer-console.css:89)
  // reads --ec-rack-w — writing only --vip-rack-w left the rack at 340px
  // on the plain grid (live check). The PanelResize width handles are
  // synced too, so "Resize rack width" stays truthful.
  // The writes land on <body>, not <html>: --ec-rack-w is declared on
  // body.eng-console (engineer-console.css:22), and a body's own
  // declaration beats the value inherited from <html> — the round-2
  // <html> write left the plain grid's track at 360px while the rack
  // element went 560px and ran off-screen (live check). Inline style on
  // <body> beats the stylesheet declaration on that same element. The
  // live /app/ grid is the neural-console skin's (neural-console.css:233),
  // whose rack track reads --vip-rack-w (no competing declaration, so
  // <body> and <html> would both reach it) — but WorkspaceBlocks can also
  // set inline column tracks with FIXED px stage/session widths, so see
  // syncColumnTracks() for the other half of the off-screen fix: stored
  // stage/session widths cap instead of fixing the track.
  function syncWidthHandles(value) {
    for (const h of doc.querySelectorAll('.vip-panel-resize-handle--width')) {
      h.setAttribute('aria-valuenow', String(value));
      h.setAttribute('aria-valuetext', `${value} pixels`);
    }
  }
  function applyWideMaster(on, { persist = true } = {}) {
    if (on) {
      doc.body?.style.setProperty('--vip-rack-w', '560px');
      doc.body?.style.setProperty('--ec-rack-w', '560px');
      syncWidthHandles(560);
      doc.body?.classList.add('vip-master-wide');
      wideBtn.setAttribute('aria-pressed', 'true');
      wideBtn.classList.add('is-active');
    } else {
      // Relinquish the body-level override: PanelResize's <html>-level
      // value (the stored rack width) shows through again. Also strip the
      // stale <html> --ec-rack-w the pre-round-3 build wrote there.
      doc.body?.style.removeProperty('--vip-rack-w');
      doc.body?.style.removeProperty('--ec-rack-w');
      doc.documentElement.style.removeProperty('--ec-rack-w');
      let restored = false;
      try {
        const saved = JSON.parse(safeGet(storage, 'vip-panel-sizes') || 'null');
        if (saved && Number.isFinite(Number(saved.rackW))) {
          doc.documentElement.style.setProperty('--vip-rack-w', `${Number(saved.rackW)}px`);
          syncWidthHandles(Number(saved.rackW));
          restored = true;
        }
      } catch { /* ignore corrupt saved sizes */ }
      if (!restored) {
        doc.documentElement.style.removeProperty('--vip-rack-w');
        syncWidthHandles(340); // PanelResize default rack width
      }
      doc.body?.classList.remove('vip-master-wide');
      wideBtn.setAttribute('aria-pressed', 'false');
      wideBtn.classList.remove('is-active');
    }
    if (persist) safeSet(storage, LS_WIDE, on ? '1' : '0');
  }
  wideBtn.addEventListener('click', () => {
    applyWideMaster(!doc.body?.classList.contains('vip-master-wide'));
  });

  // ── Density (Comfortable / Compact) ──────────────────────────────────────
  function applyDensity(compact, { persist = true } = {}) {
    doc.body?.classList.toggle('vip-density-compact', compact);
    densityBtn.textContent = compact ? 'Density: Compact' : 'Density: Comfortable';
    densityBtn.setAttribute('aria-pressed', String(compact));
    if (persist) safeSet(storage, LS_DENSITY, compact ? 'compact' : 'comfortable');
  }
  densityBtn.addEventListener('click', () => {
    applyDensity(!doc.body?.classList.contains('vip-density-compact'));
  });

  // ── Undo / redo (Output group only, last 20 user changes) ───────────────
  const lastValues = new Map();
  for (const id of OUTPUT_IDS) {
    const v = getValue(id);
    if (Number.isFinite(v)) lastValues.set(id, v);
  }
  const undoStack = [];
  const redoStack = [];
  // One pending entry per slider while a pointer drag is open: mid-drag
  // commits update it in place instead of pushing an entry each (see
  // recordChange); endDrag() pushes it once when the pointer lifts.
  const pendingDrag = new Map();
  const syncButtons = () => {
    undoBtn.disabled = undoStack.length === 0;
    redoBtn.disabled = redoStack.length === 0;
  };
  syncButtons();

  function applyValue(id, value) {
    if (typeof app?._setSliderUi === 'function') app._setSliderUi(id, value);
    // outWidth mirrors stereoWidth (see _appendSliderRow's peer sync in app.js).
    if (id === 'outWidth' && typeof app?._setSliderUi === 'function') {
      app._setSliderUi('stereoWidth', value);
    }
  }

  /** Called by the app's _onOutputSliderChange hook for every Output change. */
  function recordChange(id, value, meta = {}) {
    if (!OUTPUT_IDS.includes(id) || !Number.isFinite(value)) return;
    const prev = lastValues.get(id);
    lastValues.set(id, value);
    if (meta.programmatic) return; // presets / A-B / undo keep the map in sync only
    if (prev === undefined || prev === value) return;
    if (meta.dragging) {
      // Mid-drag input: hold the gesture as ONE pending entry instead of
      // pushing one per input event (live check #5: a 0 → +7 drag took six
      // Ctrl+Z to undo). prev is the pre-drag value on the first input of
      // the drag; later inputs only move the pending entry's `to`.
      // endDrag() pushes it when the pointer lifts.
      const pending = pendingDrag.get(id);
      if (!pending) pendingDrag.set(id, { id, from: prev, to: value });
      else pending.to = value;
      redoStack.length = 0;
      syncButtons();
      return;
    }
    undoStack.push({ id, from: prev, to: value });
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack.length = 0;
    syncButtons();
  }

  /**
   * Close a pointer-drag gesture with a single undo entry (live check #5).
   * Called by the widget's onDragEnd (pointerup / pointercancel /
   * lostpointercapture) with the pre-drag value. A click without a move
   * has from === to and records nothing.
   */
  function endDrag(id, from, to) {
    if (!OUTPUT_IDS.includes(id)) return;
    const pending = pendingDrag.get(id);
    pendingDrag.delete(id);
    const entry = pending || (Number.isFinite(from) && Number.isFinite(to) ? { id, from, to } : null);
    if (!entry || entry.from === entry.to) return;
    lastValues.set(id, entry.to);
    undoStack.push(entry);
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
    redoStack.length = 0;
    syncButtons();
  }

  function undo() {
    const entry = undoStack.pop();
    if (!entry) return false;
    applyValue(entry.id, entry.from);
    lastValues.set(entry.id, entry.from);
    redoStack.push(entry);
    syncButtons();
    return true;
  }
  function redo() {
    const entry = redoStack.pop();
    if (!entry) return false;
    applyValue(entry.id, entry.to);
    lastValues.set(entry.id, entry.to);
    undoStack.push(entry);
    syncButtons();
    return true;
  }
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  // Ctrl+Z / Ctrl+Shift+Z undo/redo for the Output group. Document-level
  // on purpose: Enter commits a typed value and blurs the number field
  // (DspSlider onNumberKeydown), and clicks on the track decorations don't
  // take focus, so by the time Ctrl+Z arrives focus is often on <body> —
  // a section-scoped listener never fires then (live check #4: Ctrl+Z did
  // nothing after a typed entry, while the Undo button worked). The guard
  // below is what keeps this from hijacking native text undo elsewhere.
  const onUndoKeydown = (ev) => {
    if (!(ev.ctrlKey || ev.metaKey) || ev.key.toLowerCase() !== 'z') return;
    // Never hijack native text undo in true free-text fields. The Master
    // rows' own number inputs hold committed numeric values (not free
    // text), and the range sliders have no native undo — so Ctrl+Z works
    // on both.
    const t = ev.target;
    const tag = t?.tagName?.toLowerCase?.();
    const type = (t?.type || '').toLowerCase();
    if (tag === 'textarea' || tag === 'select' || t?.isContentEditable) return;
    const inMasterRow = typeof t?.closest === 'function' && !!t.closest('.vip-master-row');
    if (!inMasterRow && tag === 'input' && ['number', 'text', 'search', 'tel', 'url', 'email', 'password'].includes(type)) return;
    ev.preventDefault();
    if (ev.shiftKey) redo(); else undo();
  };
  doc.addEventListener('keydown', onUndoKeydown);

  // ── A/B snapshot ─────────────────────────────────────────────────────────
  const ab = { a: null, b: null, current: null };
  const snapshotValues = () => {
    const snap = {};
    for (const id of OUTPUT_IDS) {
      const v = getValue(id);
      if (Number.isFinite(v)) snap[id] = v;
    }
    return snap;
  };
  const applyValues = (values) => {
    for (const [id, v] of Object.entries(values)) applyValue(id, v);
  };
  const syncAbButton = () => {
    abBtn.classList.toggle('is-active', ab.current !== null);
    abBtn.setAttribute('aria-pressed', String(ab.current !== null));
    abBtn.textContent = ab.current === 'a' ? 'A/B: A' : ab.current === 'b' ? 'A/B: B' : 'A/B';
  };
  function toggleAB() {
    if (!ab.a) {
      ab.a = snapshotValues();
      ab.current = 'a';
    } else if (!ab.b) {
      ab.b = snapshotValues(); // the tweaked state becomes B
      applyValues(ab.a);
      ab.current = 'a';
    } else if (ab.current === 'a') {
      ab.a = snapshotValues(); // save the tweaks made while on A
      applyValues(ab.b);
      ab.current = 'b';
    } else {
      ab.b = snapshotValues(); // save the tweaks made while on B
      applyValues(ab.a);
      ab.current = 'a';
    }
    syncAbButton();
  }
  function clearAB() {
    ab.a = null;
    ab.b = null;
    ab.current = null;
    syncAbButton();
  }
  abBtn.addEventListener('click', toggleAB);
  abBtn.addEventListener('dblclick', clearAB);

  // ── Restore persisted state ──────────────────────────────────────────────
  if (safeGet(storage, LS_WIDE) === '1') applyWideMaster(true, { persist: false });
  if (safeGet(storage, LS_DENSITY) === 'compact') applyDensity(true, { persist: false });
  // Render the expected-peak readout at once (placeholder with no audio),
  // so it is never blank on a fresh load.
  updateOutPeakReadout();

  // The app instance gets the readout updater so the live meter loop
  // (visuals-bootstrap.js) and the onChange path (app.js) can call it.
  if (app) {
    app._updateOutPeakReadout = updateOutPeakReadout;
    app._vipUpdateOutMeter = updateMeter;
  }

  return {
    element: section,
    meterEl: meter,
    readoutEl,
    updateMeter,
    updateOutPeakReadout,
    recordChange,
    endDrag,
    undo,
    redo,
    toggleAB,
    clearAB,
    applyWideMaster,
    applyDensity,
    get undoDepth() { return undoStack.length; },
    get redoDepth() { return redoStack.length; },
    get abState() { return { a: ab.a, b: ab.b, current: ab.current }; },
    dispose() {
      doc.removeEventListener('keydown', onUndoKeydown);
      if (app) {
        if (app._updateOutPeakReadout === updateOutPeakReadout) delete app._updateOutPeakReadout;
        if (app._vipUpdateOutMeter === updateMeter) delete app._vipUpdateOutMeter;
      }
    },
  };
}

export { OUTPUT_IDS };
