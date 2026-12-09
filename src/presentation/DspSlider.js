/**
 * VoiceIsolate Pro — Accessible DSP slider row factory (Engineer Mode).
 *
 * Vanilla DOM (no React). Builds one control row with:
 *   label · range · editable numeric · unit · reset · lock · optional hint/info
 *
 * Design goals (desktop-first, shared shell with web/Android):
 *  - Native <input type="range"> for keyboard + SR support
 *  - ≥40×40 CSS px practical hit targets for lock/reset; large thumb hit area
 *  - Discrete steps from registry; PageUp/PageDown large steps; Home/End extremes
 *  - Lock-aware: external isLocked() gate blocks drag, keys, numeric, reset
 *  - No DSP math — only UI value plumbing to host callbacks
 *
 * @module dsp-slider
 */
'use strict';

import { updateHintPanelValue } from './sliderHintSync.js';

/** @typedef {import('./slider-map.js').SliderRegistryEntry} SliderRegistryEntry */

/**
 * Unit → spoken form for aria-valuetext.
 * @param {string} unit
 * @returns {string}
 */
export function spokenUnit(unit) {
  const u = String(unit || '').trim();
  if (!u) return '';
  const map = {
    dB: 'decibels',
    '%': 'percent',
    Hz: 'hertz',
    ms: 'milliseconds',
    s: 'seconds',
    ':1': 'to one',
    st: 'semitones',
    'dB/oct': 'decibels per octave',
  };
  return map[u] || u.replace(/^\s+/, '');
}

/**
 * Format display value (compact, professional).
 * @param {number} value
 * @param {{ step?: number, unit?: string }} spec
 */
export function formatSliderDisplay(value, spec = {}) {
  const step = Number(spec.step);
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  let text;
  if (Number.isFinite(step) && step > 0 && step < 1) {
    const decimals = Math.min(4, Math.max(1, String(step).split('.')[1]?.length || 1));
    text = n.toFixed(decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  } else if (Number.isFinite(step) && step >= 1) {
    text = String(Math.round(n));
  } else {
    text = Number.isInteger(n) ? String(n) : n.toFixed(2);
  }
  const unit = spec.unit != null ? String(spec.unit) : '';
  return unit ? `${text}${unit.startsWith(' ') || unit.startsWith(':') ? unit : unit}` : text;
}

/**
 * Build meaningful aria-valuetext: "Noise reduction, 18 decibels".
 * @param {string} label
 * @param {number} value
 * @param {string} [unit]
 */
export function buildAriaValueText(label, value, unit) {
  const spoken = spokenUnit(unit);
  const num = Number.isFinite(Number(value)) ? String(Number(value)) : String(value);
  if (spoken) return `${label}, ${num} ${spoken}`;
  return `${label}, ${num}`;
}

/**
 * Snap value to step within [min, max].
 * @param {number} raw
 * @param {number} min
 * @param {number} max
 * @param {number} step
 */
export function clampSnap(raw, min, max, step) {
  let v = Number(raw);
  if (!Number.isFinite(v)) v = min;
  v = Math.min(max, Math.max(min, v));
  if (Number.isFinite(step) && step > 0) {
    const steps = Math.round((v - min) / step);
    v = min + steps * step;
    // Fix float noise for 0.5 steps etc.
    const decimals = Math.min(6, (String(step).split('.')[1] || '').length);
    if (decimals > 0) v = Number(v.toFixed(decimals));
    else v = Math.round(v);
    v = Math.min(max, Math.max(min, v));
  }
  return v;
}

/** Canonical conversion used by UI state, persistence, snapshots, and DSP. */
export function normalizeSliderValue(raw, spec = {}, fallback = spec.default ?? spec.val ?? spec.min ?? 0) {
  const min = Number(spec.min);
  const max = Number(spec.max);
  const step = Number(spec.step);
  const safeMin = Number.isFinite(min) ? min : 0;
  const safeMax = Number.isFinite(max) ? max : Number.POSITIVE_INFINITY;
  const numericFallback = Number(fallback);
  const candidate = Number.isFinite(Number(raw)) ? Number(raw) : numericFallback;
  return clampSnap(Number.isFinite(candidate) ? candidate : 0, safeMin, safeMax, step);
}

/**
 * Search / filter helpers for Engineer control browser.
 * @param {object} entry registry-like { id, label, tip, hint, aliases?, group? }
 * @param {string} query
 */
export function sliderMatchesQuery(entry, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  const aliases = Array.isArray(entry.aliases) ? entry.aliases : [];
  const hay = [
    entry.id,
    entry.label,
    entry.tip,
    entry.hint,
    entry.group,
    entry.key,
    ...aliases,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return hay.includes(q);
}

/** Default alias dictionary keyed by param id (search / SR). */
export const SLIDER_SEARCH_ALIASES = Object.freeze({
  nrAmount: ['denoise', 'noise reduction', 'nr', 'hiss', 'snr'],
  nrSensitivity: ['denoise', 'sensitivity', 'noise profile'],
  nrSpectralSub: ['spectral subtraction', 'wiener'],
  nrFloor: ['noise floor', 'gain floor'],
  nrSmoothing: ['smooth', 'warble'],
  gateThresh: ['gate', 'noise gate', 'threshold'],
  gateRange: ['gate depth', 'mute depth'],
  gateAttack: ['gate open'],
  gateRelease: ['gate close'],
  voiceIso: ['voice', 'isolation', 'ml mask', 'separate'],
  bgSuppress: ['background', 'ambience', 'stem', 'music'],
  voiceFocusLo: ['focus', 'band', 'speech low'],
  voiceFocusHi: ['focus', 'band', 'speech high'],
  derevAmt: ['de-reverb', 'dereverb', 'room', 'echo'],
  derevDecay: ['reverb', 'decay', 'room'],
  deEssFreq: ['de-ess', 'deess', 'sibilance', 'ess'],
  deEssAmt: ['de-ess', 'deess', 'sibilance'],
  hpFreq: ['highpass', 'high-pass', 'rumble', 'hpf'],
  lpFreq: ['lowpass', 'low-pass', 'lpf'],
  compThresh: ['compressor', 'dynamics', 'threshold'],
  compRatio: ['compressor', 'ratio'],
  limThresh: ['limiter', 'ceiling', 'clip'],
  dryWet: ['mix', 'blend', 'wet'],
  outGain: ['gain', 'volume', 'level', 'output'],
  whisperLift: ['whisper', 'forensic'],
  crowdNull: ['crowd', 'murmur', 'stadium'],
  bassCrush: ['kick', 'sub', 'bass'],
  stereoWidth: ['width', 'stereo', 'mono'],
  formantShift: ['formant', 'vowel', 'character'],
  harmRecov: ['harmonic', 'reconstruction', 'recover'],
});

/**
 * Create one accessible Engineer Mode slider row.
 *
 * @param {object} options
 * @param {object} options.spec - min/max/step/val|default/label/unit/id/rt/desc
 * @param {number} [options.value]
 * @param {boolean} [options.locked]
 * @param {() => boolean} [options.isLocked]
 * @param {(id: string, value: number, meta: { source: string, dragging?: boolean }) => void} options.onChange
 * @param {(id: string) => void} [options.onToggleLock]
 * @param {(id: string) => void} [options.onReset]
 * @param {(id: string, from: number, to: number) => void} [options.onDragEnd]
 *   Called when a pointer-drag gesture on the range ends (pointerup /
 *   pointercancel / lostpointercapture), with the pre-drag value — so one
 *   drag records one undo entry instead of one per input event.
 * @param {object} [options.master] Master variant (Output panel only):
 *   tickEvery/tickLabels/boldTicks/defaultNotch, snapPoints/snapZone,
 *   detent/detentZone, segmented/segmentedLabels, endLabels, fineStep,
 *   gainZones. Absent for every other row.
 * @param {Document} [options.document]
 * @param {string} [options.groupLabel] parent group for filter announcements
 * @returns {{ row: HTMLElement, range: HTMLInputElement, number: HTMLInputElement, setValue: Function, setLocked: Function, dispose: Function }}
 */
export function createDspSliderRow(options) {
  const doc = options.document || globalThis.document;
  const spec = options.spec || {};
  const id = spec.id;
  if (!id) throw new TypeError('[DspSlider] spec.id is required');

  const min = Number(spec.min);
  const max = Number(spec.max);
  const step = Number(spec.step) > 0 ? Number(spec.step) : 1;
  const def = Number.isFinite(Number(spec.val))
    ? Number(spec.val)
    : Number.isFinite(Number(spec.default))
      ? Number(spec.default)
      : min;
  const label = spec.label || id;
  const unit = spec.unit != null ? String(spec.unit) : '';
  const isLockedFn = typeof options.isLocked === 'function'
    ? options.isLocked
    : () => !!options.locked;

  // ── Master variant (Output panel only) ───────────────────────────────────
  // Opt-in via options.master. Everything else (lock/reset/RT/onChange) is
  // untouched; non-Master rows never see these code paths.
  // master: {
  //   tickEvery, tickLabels, boldTicks, defaultNotch,   // outGain ticks
  //   snapPoints, snapZone, detent, detentZone,         // snap-assist
  //   segmented, segmentedLabels,                       // dither buttons
  //   endLabels,                                        // dryWet DRY/WET
  //   fineStep,                                         // wheel Shift step
  //   gainZones,                                        // outGain amber/red
  // }
  // Declared up here (before the DOM building below) because the
  // decorations block and paint() both reference them.
  const master = options.master || null;
  const masterDisposers = [];
  let segGroup = null;
  let segButtons = [];
  let valueTip = null;

  let value = normalizeSliderValue(
    options.value != null ? options.value : def,
    { min, max, step, default: def },
    def,
  );

  // Pre-drag value, remembered at pointerdown so one drag records one undo
  // entry (live check #5: a 0 → +7 drag pushed one entry per input event,
  // so one Ctrl+Z only stepped 7 → 6). Null outside a pointer drag; while
  // set, range commits carry meta.dragging so the recorder can hold the
  // gesture as a single pending entry until onDragEnd closes it.
  let dragStartValue = null;

  const row = doc.createElement('div');
  row.className = 'sr-row slider-row dsp-slider-row';
  row.dataset.sliderId = id;
  row.dataset.locked = 'false';
  if (master) {
    row.classList.add('vip-master-row');
    row.dataset.masterId = id;
  }
  if (options.groupLabel) row.dataset.groupLabel = options.groupLabel;
  if (spec.group) row.dataset.group = spec.group;

  const labelEl = doc.createElement('label');
  labelEl.className = 'sr-label';
  labelEl.htmlFor = `sl_${id}`;
  labelEl.textContent = label;
  if (spec.desc || spec.tip) labelEl.title = spec.desc || spec.tip || '';

  if (spec.rt) {
    const badge = doc.createElement('span');
    badge.className = 'rt-badge';
    badge.textContent = 'RT';
    badge.title = 'Real-time Live-Mix parameter';
    labelEl.appendChild(badge);
  }

  const trackWrap = doc.createElement('div');
  trackWrap.className = 'dsp-slider-track-wrap';

  const range = doc.createElement('input');
  range.type = 'range';
  range.id = `sl_${id}`;
  range.name = id;
  range.dataset.sliderId = id;
  range.className = 'dsp-slider';
  if (spec.rt) range.classList.add('realtime');
  range.min = String(min);
  range.max = String(max);
  range.step = String(step);
  range.value = String(value);
  range.setAttribute('aria-label', label);
  range.setAttribute('aria-valuemin', String(min));
  range.setAttribute('aria-valuemax', String(max));
  range.setAttribute('aria-valuenow', String(value));
  range.setAttribute('aria-valuetext', buildAriaValueText(label, value, unit));
  range.setAttribute('autocomplete', 'off');

  const pct = max > min ? ((value - min) / (max - min)) * 100 : 0;
  range.style.setProperty('--pct', `${pct.toFixed(1)}%`);

  trackWrap.appendChild(range);

  // ── Master decorations (ticks, end labels, tooltip, segmented) ─────────
  if (master) {
    // Major tick marks at master.tickEvery (e.g. every 6 dB) + labels.
    if (Number.isFinite(master.tickEvery) && master.tickEvery > 0) {
      const ticksEl = doc.createElement('div');
      ticksEl.className = 'vip-master-ticks';
      ticksEl.setAttribute('aria-hidden', 'true');
      const span = max - min;
      const decimals = Math.max(0, (String(master.tickEvery).split('.')[1] || '').length);
      for (let tv = min; tv <= max + 1e-9; tv += master.tickEvery) {
        const rounded = Number(tv.toFixed(decimals));
        if (rounded < min - 1e-9 || rounded > max + 1e-9) continue;
        const tick = doc.createElement('span');
        tick.className = 'vip-master-tick';
        tick.style.left = `${(((rounded - min) / span) * 100).toFixed(2)}%`;
        if (Array.isArray(master.boldTicks) && master.boldTicks.includes(rounded)) {
          tick.classList.add('is-major');
        }
        if (Array.isArray(master.tickLabels) && master.tickLabels.includes(rounded)) {
          const lab = doc.createElement('span');
          lab.className = 'vip-master-tick-label';
          lab.textContent = rounded > 0 ? `+${rounded}` : String(rounded);
          tick.appendChild(lab);
        }
        ticksEl.appendChild(tick);
      }
      // Default notch: a distinct marker at the registry default, placed
      // on the track itself (child of the wrap, centered on the 12px track).
      // Positioned by --notch-pct (0..1); CSS maps it onto thumb travel.
      if (master.defaultNotch && Number.isFinite(def)) {
        const notch = doc.createElement('span');
        notch.className = 'vip-master-notch';
        notch.setAttribute('aria-hidden', 'true');
        notch.style.setProperty('--notch-pct', (((def - min) / span) || 0).toFixed(3));
        notch.title = `Default ${def}${unit}`;
        trackWrap.appendChild(notch);
      }
      trackWrap.appendChild(ticksEl);
    }
    // End labels (e.g. DRY / WET).
    if (Array.isArray(master.endLabels) && master.endLabels.length === 2) {
      const ends = doc.createElement('div');
      ends.className = 'vip-master-ends';
      ends.setAttribute('aria-hidden', 'true');
      const left = doc.createElement('span');
      left.textContent = master.endLabels[0];
      const right = doc.createElement('span');
      right.textContent = master.endLabels[1];
      ends.appendChild(left);
      ends.appendChild(right);
      trackWrap.appendChild(ends);
    }
    // Floating value tooltip while dragging.
    valueTip = doc.createElement('div');
    valueTip.className = 'vip-master-tip';
    valueTip.setAttribute('aria-hidden', 'true');
    trackWrap.appendChild(valueTip);
    // Segmented buttons replace the slider (Dither: discrete 0/1/2/3).
    // The range stays in the DOM (hidden) so the row contract — ids, aria,
    // setValue, presets — is unchanged; only the presentation swaps.
    if (Array.isArray(master.segmented) && master.segmented.length > 0) {
      range.hidden = true;
      range.setAttribute('aria-hidden', 'true');
      range.tabIndex = -1;
      row.classList.add('vip-master-row--segmented');
      segGroup = doc.createElement('div');
      segGroup.className = 'vip-master-seg';
      segGroup.setAttribute('role', 'radiogroup');
      segGroup.setAttribute('aria-label', `${label} mode`);
      master.segmented.forEach((n, i) => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'vip-master-seg-btn';
        b.setAttribute('role', 'radio');
        b.dataset.segValue = String(n);
        b.textContent = String(n);
        const modeName = Array.isArray(master.segmentedLabels) ? master.segmentedLabels[i] : '';
        b.title = modeName ? `${label} ${n} — ${modeName}` : `${label} ${n}`;
        b.setAttribute('aria-label', modeName ? `${label} ${n}, ${modeName}` : `${label} ${n}`);
        segGroup.appendChild(b);
        segButtons.push(b);
      });
      trackWrap.appendChild(segGroup);
    }
  }

  const numWrap = doc.createElement('div');
  numWrap.className = 'dsp-slider-num-wrap';

  const number = doc.createElement('input');
  number.type = 'number';
  number.className = 'sr-val dsp-slider-number';
  number.id = `val_${id}`;
  number.min = String(min);
  number.max = String(max);
  // Binary step 0.1 makes Chrome flag legal values (for example 1.3 with
  // min 1) as stepMismatch / :invalid. Keep the range on the real grid.
  // commit() still clampSnaps, so the DSP value cannot drift off-step.
  number.step = step === 0.1 ? 'any' : String(step);
  number.value = String(value);
  number.setAttribute('aria-label', `${label} value`);
  number.inputMode = step < 1 ? 'decimal' : 'numeric';
  number.autocomplete = 'off';

  const unitEl = doc.createElement('span');
  unitEl.className = 'dsp-slider-unit';
  unitEl.textContent = unit;
  unitEl.setAttribute('aria-hidden', 'true');

  numWrap.appendChild(number);
  if (unit) numWrap.appendChild(unitEl);

  const resetBtn = doc.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'slider-reset-btn';
  resetBtn.setAttribute('aria-label', `Reset ${label} to default`);
  resetBtn.title = `Reset ${label} to ${def}${unit}`;
  resetBtn.innerHTML = '<span aria-hidden="true">↺</span>';

  const lockBtn = doc.createElement('button');
  lockBtn.type = 'button';
  lockBtn.className = 'slider-lock-btn';
  lockBtn.setAttribute('aria-pressed', 'false');
  lockBtn.setAttribute('aria-label', `Lock ${label}`);
  lockBtn.title = 'Lock control (ignore presets and accidental edits)';
  lockBtn.innerHTML = [
    '<svg class="lock-icon lock-icon--locked" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">',
    '<path fill="currentColor" d="M17 8h-1V6a4 4 0 10-8 0v2H7a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2V10a2 2 0 00-2-2zm-7-2a2 2 0 114 0v2h-4V6zm7 14H7V10h10v10z"/>',
    '</svg>',
    '<svg class="lock-icon lock-icon--unlocked" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">',
    '<path fill="currentColor" d="M17 8h-1V6a4 4 0 00-8 0h2a2 2 0 114 0v2H7a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2V10a2 2 0 00-2-2zm0 12H7V10h10v10z"/>',
    '</svg>',
  ].join('');

  const pageStep = Math.max(step, (max - min) / 10);

  function paint(v, { announce = true } = {}) {
    value = v;
    const shown = formatSliderDisplay(v, { step, unit });
    range.value = String(v);
    number.value = String(v);
    const p = max > min ? ((v - min) / (max - min)) * 100 : 0;
    range.style.setProperty('--pct', `${p.toFixed(1)}%`);
    range.setAttribute('aria-valuenow', String(v));
    number.setAttribute('aria-valuenow', String(v));
    number.setAttribute('aria-valuetext', shown);
    if (announce) {
      range.setAttribute('aria-valuetext', `${buildAriaValueText(label, v, unit)}. ${shown}`);
    }
    // Master decorations follow the value.
    if (master) {
      if (Array.isArray(master.gainZones)) {
        let zone = '';
        for (const z of master.gainZones) {
          if (Number.isFinite(z.above) && v > z.above) zone = z.zone || '';
        }
        row.dataset.gainZone = zone;
      }
      if (segButtons.length) {
        for (const b of segButtons) {
          const on = Number(b.dataset.segValue) === v;
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-checked', String(on));
          b.tabIndex = on ? 0 : -1;
        }
      }
      if (valueTip && valueTip.classList.contains('is-visible')) {
        const tipStep = Number.isFinite(master.fineStep) && master.fineStep > 0 ? master.fineStep : step;
        // Unitless 0..1 fraction; CSS maps it onto thumb travel
        // (half-thumb inset each side) via --tip-pct.
        valueTip.style.setProperty('--tip-pct', (max > min ? (v - min) / (max - min) : 0).toFixed(3));
        valueTip.textContent = formatSliderDisplay(v, { step: tipStep, unit });
      }
    }
    const hint = row.querySelector('.slider-hint');
    if (hint) updateHintPanelValue(hint, { min, max, value: v, unit });
  }

  function commit(raw, source, opts = {}) {
    if (isLockedFn()) {
      paint(value);
      return false;
    }
    const snapStep = Number.isFinite(opts.snapStep) && opts.snapStep > 0 ? opts.snapStep : step;
    let next = normalizeSliderValue(raw, { min, max, step: snapStep, default: def }, def);
    // Master snap-assist, applied after the step snap: a center detent
    // (outWidth 100 ±3) or snap points (dryWet 0/50/100).
    if (master) {
      if (Number.isFinite(master.detent) && Number.isFinite(master.detentZone)) {
        if (Math.abs(next - master.detent) <= master.detentZone) next = master.detent;
      }
      if (Array.isArray(master.snapPoints) && Number.isFinite(master.snapZone)) {
        for (const sp of master.snapPoints) {
          if (Math.abs(next - sp) <= master.snapZone) { next = sp; break; }
        }
      }
    }
    if (next === value && source !== 'reset') {
      paint(next);
      return false;
    }
    paint(next);
    if (typeof options.onChange === 'function') {
      // Mid-drag range commits are marked so the undo recorder can hold
      // the gesture as one pending entry; every other source records
      // exactly one entry per commit (typed, wheel, keyboard, reset).
      options.onChange(id, next, { source, dragging: dragStartValue !== null && source === 'range' });
    }
    return true;
  }

  function setLocked(locked) {
    const on = !!locked;
    row.dataset.locked = on ? 'true' : 'false';
    row.classList.toggle('slider-locked', on);
    row.classList.toggle('is-locked', on);
    lockBtn.classList.toggle('is-locked', on);
    lockBtn.setAttribute('aria-pressed', String(on));
    lockBtn.setAttribute('aria-label', on ? `Unlock ${label}` : `Lock ${label}`);
    lockBtn.title = on
      ? `Unlock ${label} (allow preset and edit changes)`
      : `Lock ${label} (ignore presets and accidental edits)`;
    range.classList.toggle('slider-input-locked', on);
    number.classList.toggle('slider-input-locked', on);
    range.readOnly = on;
    number.readOnly = on;
    range.setAttribute('aria-disabled', on ? 'true' : 'false');
    number.setAttribute('aria-disabled', on ? 'true' : 'false');
    // Master segmented buttons lock with the row (visual + aria).
    for (const b of segButtons) {
      b.disabled = on;
      b.setAttribute('aria-disabled', String(on));
    }
    if (on) {
      range.setAttribute('aria-readonly', 'true');
      number.setAttribute('aria-readonly', 'true');
    } else {
      range.removeAttribute('aria-readonly');
      number.removeAttribute('aria-readonly');
    }
    resetBtn.disabled = on;
  }

  const onPointerDown = (ev) => {
    if (isLockedFn()) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    // Master: explicit pointer capture so a drag never drops off-track.
    if (master && typeof range.setPointerCapture === 'function') {
      try { range.setPointerCapture(ev.pointerId); } catch { /* synthetic pointer */ }
    }
    // Remember the pre-drag value for the single undo entry the gesture
    // will record at pointerup. A second pointerdown while one drag is
    // already open (multi-touch) must not overwrite it.
    if (dragStartValue === null) dragStartValue = value;
    doc.body?.classList.add('is-slider-dragging');
  };
  const onPointerUp = () => {
    doc.body?.classList.remove('is-slider-dragging');
    // Close the pointer-drag gesture: one undo entry for the whole drag.
    // A click without a move has from === to and records nothing; the
    // recorder (options.onDragEnd) no-ops on that. Runs on pointerup,
    // pointercancel and lostpointercapture — the second of pointerup +
    // lostpointercapture is a no-op because dragStartValue is already null.
    if (dragStartValue !== null) {
      const from = dragStartValue;
      dragStartValue = null;
      if (typeof options.onDragEnd === 'function') options.onDragEnd(id, from, value);
    }
  };
  const onRangeInput = () => commit(range.value, 'range');
  const onRangeKeydown = (ev) => {
    if (isLockedFn()) {
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(ev.key)) {
        ev.preventDefault();
      }
      return;
    }
    if (ev.key === 'PageUp') {
      ev.preventDefault();
      commit(value + pageStep, 'keyboard');
    } else if (ev.key === 'PageDown') {
      ev.preventDefault();
      commit(value - pageStep, 'keyboard');
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      commit(min, 'keyboard');
    } else if (ev.key === 'End') {
      ev.preventDefault();
      commit(max, 'keyboard');
    }
  };
  const onNumberChange = () => commit(number.value, 'number');
  const onNumberKeydown = (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      commit(number.value, 'number');
      number.blur();
    }
  };
  const onReset = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (isLockedFn()) return;
    if (typeof options.onReset === 'function') options.onReset(id);
    else commit(def, 'reset');
  };
  const onLock = (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (typeof options.onToggleLock === 'function') options.onToggleLock(id);
  };

  range.addEventListener('pointerdown', onPointerDown);
  range.addEventListener('pointerup', onPointerUp);
  range.addEventListener('pointercancel', onPointerUp);
  range.addEventListener('lostpointercapture', onPointerUp);
  range.addEventListener('input', onRangeInput);
  range.addEventListener('keydown', onRangeKeydown);
  number.addEventListener('change', onNumberChange);
  number.addEventListener('keydown', onNumberKeydown);
  number.addEventListener('blur', onNumberChange);
  resetBtn.addEventListener('click', onReset);
  lockBtn.addEventListener('click', onLock);

  // ── Master interaction: wheel, tooltip, label reset, segmented ─────────
  if (master) {
    // Wheel steers a FOCUSED slider only — never hijack page scroll.
    // ±1 step; Shift = fine (master.fineStep); Alt/Ctrl/Meta = coarse (×10).
    const onRangeWheel = (ev) => {
      if (doc.activeElement !== range) return;
      if (isLockedFn()) {
        ev.preventDefault();
        return;
      }
      ev.preventDefault();
      const dir = ev.deltaY < 0 ? 1 : -1;
      let stepSize = step;
      let snapStep = step;
      if (ev.shiftKey && Number.isFinite(master.fineStep) && master.fineStep > 0) {
        stepSize = master.fineStep;
        snapStep = master.fineStep;
      } else if (ev.altKey || ev.ctrlKey || ev.metaKey) {
        stepSize = step * 10;
        snapStep = step;
      }
      commit(value + dir * stepSize, 'wheel', { snapStep });
    };
    range.addEventListener('wheel', onRangeWheel, { passive: false });
    masterDisposers.push(() => range.removeEventListener('wheel', onRangeWheel));

    // Floating value tooltip while dragging.
    const showTip = () => {
      if (!valueTip || isLockedFn()) return;
      valueTip.classList.add('is-visible');
      paint(value);
    };
    const hideTip = () => {
      if (!valueTip) return;
      valueTip.classList.remove('is-visible');
    };
    range.addEventListener('pointerdown', showTip);
    range.addEventListener('pointerup', hideTip);
    range.addEventListener('pointercancel', hideTip);
    range.addEventListener('blur', hideTip);
    masterDisposers.push(() => {
      range.removeEventListener('pointerdown', showTip);
      range.removeEventListener('pointerup', hideTip);
      range.removeEventListener('pointercancel', hideTip);
      range.removeEventListener('blur', hideTip);
    });

    // Double-click the label resets to default (thumb already does).
    const onLabelDblclick = (ev) => {
      ev.preventDefault();
      if (!isLockedFn()) commit(def, 'reset');
    };
    labelEl.addEventListener('dblclick', onLabelDblclick);
    masterDisposers.push(() => labelEl.removeEventListener('dblclick', onLabelDblclick));

    // Segmented group: click + arrow-key radio behaviour (delegated).
    if (segGroup) {
      const onSegClick = (ev) => {
        const btn = ev.target?.closest?.('.vip-master-seg-btn');
        if (!btn || isLockedFn()) return;
        commit(Number(btn.dataset.segValue), 'segmented');
      };
      const onSegKeydown = (ev) => {
        const btn = ev.target?.closest?.('.vip-master-seg-btn');
        if (!btn) return;
        const idx = segButtons.indexOf(btn);
        if (idx < 0) return;
        let next = -1;
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = Math.min(segButtons.length - 1, idx + 1);
        else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = Math.max(0, idx - 1);
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = segButtons.length - 1;
        else return;
        ev.preventDefault();
        segButtons[next].focus();
        if (!isLockedFn()) commit(Number(segButtons[next].dataset.segValue), 'segmented');
      };
      segGroup.addEventListener('click', onSegClick);
      segGroup.addEventListener('keydown', onSegKeydown);
      masterDisposers.push(() => {
        segGroup.removeEventListener('click', onSegClick);
        segGroup.removeEventListener('keydown', onSegKeydown);
      });
    }
  }

  // Double-click range → default (common DAW pattern)
  range.addEventListener('dblclick', (ev) => {
    ev.preventDefault();
    if (!isLockedFn()) commit(def, 'reset');
  });

  row.appendChild(labelEl);
  row.appendChild(trackWrap);
  row.appendChild(numWrap);
  row.appendChild(resetBtn);
  row.appendChild(lockBtn);

  setLocked(isLockedFn());
  paint(value);

  return {
    row,
    range,
    number,
    resetBtn,
    lockBtn,
    get value() {
      return value;
    },
    setValue(v, { silent = false } = {}) {
      const next = normalizeSliderValue(v, { min, max, step, default: def }, def);
      paint(next);
      if (!silent && typeof options.onChange === 'function') {
        options.onChange(id, next, { source: 'programmatic' });
      }
    },
    setLocked,
    dispose() {
      range.removeEventListener('pointerdown', onPointerDown);
      range.removeEventListener('pointerup', onPointerUp);
      range.removeEventListener('pointercancel', onPointerUp);
      range.removeEventListener('lostpointercapture', onPointerUp);
      range.removeEventListener('input', onRangeInput);
      range.removeEventListener('keydown', onRangeKeydown);
      number.removeEventListener('change', onNumberChange);
      number.removeEventListener('keydown', onNumberKeydown);
      number.removeEventListener('blur', onNumberChange);
      resetBtn.removeEventListener('click', onReset);
      lockBtn.removeEventListener('click', onLock);
      for (const fn of masterDisposers) {
        try { fn(); } catch { /* already detached */ }
      }
      masterDisposers.length = 0;
      doc.body?.classList.remove('is-slider-dragging');
    },
  };
}

export default {
  createDspSliderRow,
  clampSnap,
  formatSliderDisplay,
  buildAriaValueText,
  spokenUnit,
  sliderMatchesQuery,
  SLIDER_SEARCH_ALIASES,
};
