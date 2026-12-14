/**
 * VoiceIsolate Pro — Premium Signal-First Workspace (Engineer)
 * Implements Issue #820 unified UX for Browser/Android/Desktop
 * - Signal Canvas is center (waveform + spectrogram + overlays)
 * - Direct selection: waveform horizontal drag, spectrogram rectangle
 * - Contextual palette: Isolate, Enhance Voice, Reduce Noise, Boost Whisper, Preview
 * - Profiles: Quick, Meeting, Studio, Forensic
 * - Raw/Processed/Removed comparison
 * - Live metrics: Voice Clarity, Noise Reduction, Whisper Retention, Output dBFS
 * - 44-48dp touch targets, keyboard shortcuts, high contrast, reduced-motion
 */

import { getAudioSessionStore } from '/src/state/audioSessionStore.js';
import { getUIStore } from '/src/state/uiStore.js';
import { createPlatformAdapter } from '/src/platform/index.js';
import { ComparisonModes } from '/src/ui/tokens/design-tokens.js';
import { runCoordinatedAutoAnalysis } from '/src/pipeline/AnalysisCoordinator.js';
import { createYieldBudget } from '/src/pipeline/ui-yield.js';
import { computeSpectrogramGrid } from '/src/core/EngineerActionContract.js';

const $ = (id) => document.getElementById(id);

const sessionStore = getAudioSessionStore();
const uiStore = getUIStore();
const platform = createPlatformAdapter();

const state = {
  channelData: null,
  sampleRate: 48000,
  duration: 0,
  selection: null, // { start: 0..1, end: 0..1 } in full-file normalized coordinates
  zoom: { start: 0, end: 1 }, // visible viewport in full-file normalized coordinates
  isDragging: false,
  dragStart: 0,
  spectrogramDrag: null, // { x0,y0,x1,y1 }
};

function normToViewX(norm, w) {
  const span = Math.max(1e-6, state.zoom.end - state.zoom.start);
  return ((norm - state.zoom.start) / span) * w;
}

function viewFracToNorm(frac) {
  const clamped = Math.max(0, Math.min(1, frac));
  return state.zoom.start + clamped * (state.zoom.end - state.zoom.start);
}

function updateZoomButtonState() {
  const btn = $('btnZoomToSelection');
  if (!btn) return;
  const isZoomed = state.zoom.start > 0.0005 || state.zoom.end < 0.9995;
  btn.setAttribute('aria-pressed', String(isZoomed));
  btn.textContent = isZoomed ? 'Reset zoom' : 'Zoom to selection';
}

// ── Waveform / Spectrogram rendering (decoupled, no alloc in loop) ────────
/** Per-pixel min/max for the current file, zoom window, and canvas width. */
let wavePeaks = { channel: null, w: 0, zStart: 0, zEnd: 1, ready: false, mins: null, maxs: null };

/** Fill wavePeaks in time-budgeted slices, then redraw if still current. */
async function computeWavePeaks(canvas, channel, w, zStart = 0, zEnd = 1) {
  const entry = {
    channel,
    w,
    zStart,
    zEnd,
    ready: false,
    mins: new Float32Array(w),
    maxs: new Float32Array(w),
  };
  wavePeaks = entry;
  const sampleOffset = Math.max(0, Math.min(channel.length - 1, Math.floor(zStart * channel.length)));
  const sampleLimit = Math.max(sampleOffset + 1, Math.min(channel.length, Math.ceil(zEnd * channel.length)));
  const visibleLen = sampleLimit - sampleOffset;
  const samplesPerPx = Math.max(1, visibleLen / w);
  const maybeYield = createYieldBudget();
  const SLICE = 1 << 16;
  for (let x = 0; x < w; x++) {
    const start = sampleOffset + Math.floor(x * samplesPerPx);
    const end = Math.min(sampleLimit, Math.max(start + 1, sampleOffset + Math.floor((x + 1) * samplesPerPx)));
    let min = 1, max = -1;
    // Sliced by samples, not columns: a narrow (or hidden) canvas has few
    // columns, each covering a large share of the file.
    for (let s = start; s < end; s += SLICE) {
      const sliceEnd = Math.min(end, s + SLICE);
      for (let i = s; i < sliceEnd; i++) {
        const v = channel[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      await maybeYield();
      if (wavePeaks !== entry) return; // new file or width
    }
    entry.mins[x] = min;
    entry.maxs[x] = max;
  }
  entry.ready = true;
  if (state.channelData?.[0] === channel) drawWaveform(canvas, state.channelData);
}

/** Coalesce pointer-driven redraws to one per frame. */
let drawFrame = 0;
function scheduleSelectionDraw(waveCanvas, specCanvas) {
  if (drawFrame) return;
  drawFrame = requestAnimationFrame(() => {
    drawFrame = 0;
    if (specCanvas) drawSpectrogram(specCanvas);
    drawWaveform(waveCanvas, state.channelData);
  });
}

function drawWaveform(canvas, data) {
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0d131b';
  ctx.fillRect(0, 0, w, h);

  if (!data || !data.length) {
    ctx.fillStyle = '#1d2a34';
    ctx.fillRect(0, h / 2 - 1, w, 2);
    return;
  }

  // One min/max per pixel column, computed once per (file, width) off the
  // input path. Rescanning the whole file here twice per call made every
  // selection pointermove a full-file pass (~1.5 s on a phone at 5 min).
  const channel = data[0];
  const peaks = wavePeaks.channel === channel
    && wavePeaks.w === w
    && wavePeaks.zStart === state.zoom.start
    && wavePeaks.zEnd === state.zoom.end
    ? wavePeaks
    : null;
  const mid = h / 2;
  if (!peaks || !peaks.ready) {
    if (!peaks) void computeWavePeaks(canvas, channel, w, state.zoom.start, state.zoom.end);
    ctx.fillStyle = '#1d2a34';
    ctx.fillRect(0, h / 2 - 1, w, 2);
  } else {
    drawWavePeaks(ctx, peaks, w, mid);
  }
  drawWaveOverlays(ctx, w, h);
}

function drawWavePeaks(ctx, peaks, w, mid) {

  ctx.strokeStyle = '#ff2d55';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    const yMin = mid + peaks.mins[x] * mid * 0.9;
    if (x === 0) ctx.moveTo(x, yMin);
    else ctx.lineTo(x, yMin);
  }
  for (let x = w - 1; x >= 0; x--) {
    ctx.lineTo(x, mid + peaks.maxs[x] * mid * 0.9);
  }
  ctx.closePath();
  ctx.fillStyle = 'rgba(46,213,229,0.18)';
  ctx.fill();
  ctx.stroke();
}

/** Selection and analysis regions: drawn even while peaks are computing. */
function drawWaveOverlays(ctx, w, h) {
  // Selection overlay (mapped through state.zoom)
  if (state.selection) {
    const x0 = Math.floor(normToViewX(state.selection.start, w));
    const x1 = Math.floor(normToViewX(state.selection.end, w));
    ctx.fillStyle = 'rgba(155,108,255,0.14)';
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
    ctx.strokeStyle = '#ff5c8a';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x0, 0, Math.max(2, x1 - x0), h);
    // Handles
    ctx.fillStyle = '#ff5c8a';
    ctx.fillRect(x0 - 3, 0, 6, h);
    ctx.fillRect(x1 - 3, 0, 6, h);
  }

  // Analysis regions overlay (speech/whisper/noise/hum)
  const regions = sessionStore.getState().regions;
  if (regions && regions.length && state.duration > 0) {
    for (const r of regions) {
      const x0 = Math.floor(normToViewX(r.start / state.duration, w));
      const x1 = Math.floor(normToViewX(r.end / state.duration, w));
      if (x1 < 0 || x0 > w) continue;
      let color = 'rgba(46,213,229,0.08)';
      if (r.type === 'whisper') color = 'rgba(155,108,255,0.10)';
      else if (r.type === 'noise' || r.type === 'background_noise') color = 'rgba(139,154,168,0.08)';
      else if (r.type === 'hum') color = 'rgba(255,185,72,0.10)';
      else if (r.type === 'music') color = 'rgba(255,90,122,0.08)';
      ctx.fillStyle = color;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
      // Confidence indicator top bar
      if (r.confidence != null) {
        const barH = 3;
        ctx.fillStyle = r.confidence > 0.7 ? '#31cf7d' : r.confidence > 0.4 ? '#ffb948' : '#ff5a7a';
        ctx.globalAlpha = 0.6 + r.confidence * 0.4;
        ctx.fillRect(x0, 0, Math.max(1, (x1 - x0) * r.confidence), barH);
        ctx.globalAlpha = 1;
      }
    }
  }
}

function drawSpectrogram(canvas) {
  if (!canvas) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = '#0a0f16';
  ctx.fillRect(0, 0, w, h);

  if (!state.channelData || !state.channelData[0]?.length) {
    ctx.fillStyle = '#121a23';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillText('Import audio to see spectrogram · 100% on-device', 12, h / 2);
    return;
  }

  // Real STFT spectrogram computed from state.channelData[0] over [zoom.start, zoom.end].
  if (
    specBase.w === w
    && specBase.h === h
    && specBase.channel === state.channelData[0]
    && specBase.zStart === state.zoom.start
    && specBase.zEnd === state.zoom.end
  ) {
    ctx.putImageData(specBase.img, 0, 0);
    drawSpectrogramSelection(ctx, w, h);
    return;
  }

  const gridCols = Math.min(w, 256);
  const gridRows = Math.min(h, 96);
  const grid = computeSpectrogramGrid(state.channelData[0], gridCols, gridRows, {
    startNorm: state.zoom.start,
    endNorm: state.zoom.end,
  });

  const imageData = ctx.createImageData(w, h);
  const data = imageData.data;
  for (let y = 0; y < h; y++) {
    const gy = Math.min(gridRows - 1, Math.floor((y / Math.max(1, h)) * gridRows));
    const freqNorm = 1 - y / Math.max(1, h);
    for (let x = 0; x < w; x++) {
      const gx = Math.min(gridCols - 1, Math.floor((x / Math.max(1, w)) * gridCols));
      const intensity = grid[gy * gridCols + gx];
      const idx = (y * w + x) * 4;
      const r = Math.floor(10 + intensity * 48 + freqNorm * 8);
      const g = Math.floor(15 + intensity * 145 + freqNorm * 14);
      const b = Math.floor(22 + intensity * 210);
      data[idx] = Math.min(255, r);
      data[idx + 1] = Math.min(255, g);
      data[idx + 2] = Math.min(255, b);
      data[idx + 3] = 255;
    }
  }
  ctx.putImageData(imageData, 0, 0);
  specBase = {
    w,
    h,
    channel: state.channelData[0],
    zStart: state.zoom.start,
    zEnd: state.zoom.end,
    img: imageData,
  };
  drawSpectrogramSelection(ctx, w, h);
}

let specBase = { w: 0, h: 0, channel: null, zStart: 0, zEnd: 1, img: null };

function drawSpectrogramSelection(ctx, w, h) {
  // Spectrogram rectangle selection
  if (state.spectrogramDrag) {
    const { x0, y0, x1, y1 } = state.spectrogramDrag;
    const left = Math.min(x0, x1);
    const top = Math.min(y0, y1);
    const width = Math.abs(x1 - x0);
    const height = Math.abs(y1 - y0);
    ctx.fillStyle = 'rgba(155,108,255,0.18)';
    ctx.fillRect(left, top, width, height);
    ctx.strokeStyle = '#ff5c8a';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(left, top, width, height);
  }

  // Selection vertical overlay (linked to waveform selection, mapped through state.zoom)
  if (state.selection) {
    const x0 = Math.floor(normToViewX(state.selection.start, w));
    const x1 = Math.floor(normToViewX(state.selection.end, w));
    ctx.fillStyle = 'rgba(155,108,255,0.12)';
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h);
  }
}

// ── Selection handling (pointer events, <100ms feedback) ──────────────────
function getNormX(event, canvas) {
  const rect = canvas.getBoundingClientRect();
  const frac = (event.clientX - rect.left) / Math.max(1, rect.width);
  return viewFracToNorm(frac);
}

function updateSelectionInfo() {
  const el = $('selectionInfo');
  if (!el) return;
  if (!state.selection) {
    el.textContent = 'Drag on waveform to select · drag rectangle on spectrogram · handles to resize · timestamp shown';
    return;
  }
  const startSec = state.selection.start * state.duration;
  const endSec = state.selection.end * state.duration;
  const dur = endSec - startSec;
  const fmt = (s) => {
    const m = Math.floor(s / 60);
    const sec = s % 60;
    return `${m}:${sec.toFixed(2).padStart(5, '0')}`;
  };
  el.textContent = `${fmt(startSec)} → ${fmt(endSec)} · ${dur.toFixed(2)}s selected · Raw immutable`;
}

function showContextPalette(x, y) {
  const palette = $('regionActionPalette');
  if (!palette) return;
  palette.style.left = `${x}px`;
  palette.style.top = `${y}px`;
  palette.classList.add('vip-context-palette--visible');
}

function hideContextPalette() {
  const palette = $('regionActionPalette');
  if (!palette) return;
  palette.classList.remove('vip-context-palette--visible');
}

function setSelection(start, end) {
  const s = Math.min(start, end);
  const e = Math.max(start, end);
  if (Math.abs(e - s) < 0.005) {
    state.selection = null;
    hideContextPalette();
  } else {
    state.selection = { start: s, end: e };
    sessionStore.selectRegion({ id: 'manual-selection', start: s * state.duration, end: e * state.duration, startNorm: s, endNorm: e });
  }
  updateSelectionInfo();
  drawWaveform($('engineerWaveCanvas'), state.channelData);
  drawSpectrogram($('engineerSpecCanvas'));
  // Show contextual palette at selection center
  if (state.selection) {
    const canvas = $('engineerWaveCanvas');
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      const midViewFrac = Math.max(0, Math.min(1, normToViewX((state.selection.start + state.selection.end) / 2, 1)));
      const centerX = rect.left + midViewFrac * rect.width;
      const centerY = rect.top + rect.height / 2;
      // Position palette near selection but inside viewport
      showContextPalette(Math.max(8, Math.min(window.innerWidth - 320, centerX - 100)), centerY + 20);
    }
  }
}

function wireSelection() {
  const waveCanvas = $('engineerWaveCanvas');
  const specCanvas = $('engineerSpecCanvas');
  if (!waveCanvas) return;

  // Waveform horizontal drag
  waveCanvas.addEventListener('pointerdown', (e) => {
    waveCanvas.setPointerCapture(e.pointerId);
    state.isDragging = true;
    state.dragStart = getNormX(e, waveCanvas);
    state.selection = { start: state.dragStart, end: state.dragStart };
    e.preventDefault();
  });

  waveCanvas.addEventListener('pointermove', (e) => {
    if (!state.isDragging) return;
    const current = getNormX(e, waveCanvas);
    state.selection = { start: Math.min(state.dragStart, current), end: Math.max(state.dragStart, current) };
    // One redraw per frame, however many pointer events arrive.
    scheduleSelectionDraw(waveCanvas, null);
    updateSelectionInfo();
  });

  waveCanvas.addEventListener('pointerup', (e) => {
    if (!state.isDragging) return;
    state.isDragging = false;
    const current = getNormX(e, waveCanvas);
    setSelection(state.dragStart, current);
    try { waveCanvas.releasePointerCapture(e.pointerId); } catch {}
  });

  // Spectrogram rectangle drag
  if (specCanvas) {
    specCanvas.addEventListener('pointerdown', (e) => {
      specCanvas.setPointerCapture(e.pointerId);
      const rect = specCanvas.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width) * specCanvas.width;
      const y = ((e.clientY - rect.top) / rect.height) * specCanvas.height;
      state.spectrogramDrag = { x0: x, y0: y, x1: x, y1: y };
      e.preventDefault();
    });

    specCanvas.addEventListener('pointermove', (e) => {
      if (!state.spectrogramDrag) return;
      const rect = specCanvas.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / rect.width) * specCanvas.width;
      const y = ((e.clientY - rect.top) / rect.height) * specCanvas.height;
      state.spectrogramDrag.x1 = x;
      state.spectrogramDrag.y1 = y;
      // Also update waveform selection from spectrogram X (mapped through zoom)
      const startNorm = viewFracToNorm(Math.min(state.spectrogramDrag.x0, state.spectrogramDrag.x1) / Math.max(1, specCanvas.width));
      const endNorm = viewFracToNorm(Math.max(state.spectrogramDrag.x0, state.spectrogramDrag.x1) / Math.max(1, specCanvas.width));
      state.selection = { start: startNorm, end: endNorm };
      scheduleSelectionDraw(waveCanvas, specCanvas);
    });

    specCanvas.addEventListener('pointerup', (e) => {
      if (!state.spectrogramDrag) return;
      const drag = state.spectrogramDrag;
      state.spectrogramDrag = null;
      const startNorm = viewFracToNorm(Math.min(drag.x0, drag.x1) / Math.max(1, specCanvas.width));
      const endNorm = viewFracToNorm(Math.max(drag.x0, drag.x1) / Math.max(1, specCanvas.width));
      setSelection(startNorm, endNorm);
      try { specCanvas.releasePointerCapture(e.pointerId); } catch {}
    });
  }

  // Clear on Escape
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      state.selection = null;
      state.spectrogramDrag = null;
      hideContextPalette();
      drawWaveform(waveCanvas, state.channelData);
      drawSpectrogram(specCanvas);
      updateSelectionInfo();
    }
  });

  // Click outside to hide palette
  document.addEventListener('pointerdown', (e) => {
    const palette = $('regionActionPalette');
    const canvasHost = $('unifiedSignalCanvas');
    if (!palette || !canvasHost) return;
    if (!canvasHost.contains(e.target) && !palette.contains(e.target)) {
      hideContextPalette();
    }
  });
}

// ── Contextual actions ────────────────────────────────────────────────────
function wireContextualActions() {
  const palette = $('regionActionPalette');
  if (!palette) return;

  palette.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (!state.selection) return;

    const startSec = state.selection.start * state.duration;
    const endSec = state.selection.end * state.duration;

    // The store already holds this selection (in seconds): setSelection()
    // pushes it through sessionStore.selectRegion on pointerup.
    // Trigger processing via existing engineer pipeline if available
    if (window.__vipEngineerProcessSelection) {
      window.__vipEngineerProcessSelection({ action, startSec, endSec, startNorm: state.selection.start, endNorm: state.selection.end });
    } else {
      // Fallback: toast
      const detail = `${action} ${startSec.toFixed(2)}s → ${endSec.toFixed(2)}s`;
      console.log('[VIP][premium] contextual action', detail);
      // Update status
      const badge = $('vip-proc-badge');
      if (badge) {
        const label = badge.querySelector('.vip-pb-label');
        if (label) label.textContent = `${action} on selection ${detail} · local`;
      }
    }

    // Haptic for Android
    if (platform && platform.vibrate) {
      platform.vibrate(20);
    }

    hideContextPalette();
  });
}

// ── Profiles ──────────────────────────────────────────────────────────────
function wireProfiles() {
  const container = $('engineerProfiles');
  if (!container) return;
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-profile]');
    if (!btn) return;
    const profile = btn.dataset.profile;
    container.querySelectorAll('[data-profile]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    sessionStore.setProfile(profile);
    // Android: haptic confirmation on profile selection (no-op on Browser/Desktop)
    platform.hapticConfirm?.('selection');
    // Apply profile to existing DSP controls if engineer app has it
    if (window.__vipApplyProfile) {
      window.__vipApplyProfile(profile);
    }
    // Update UI store
    uiStore.setActiveProfile?.(profile);
  });
}

// ── Comparison Raw/Processed/Removed ──────────────────────────────────────
function wireComparison() {
  const container = $('engineerCompareToggle');
  if (!container) return;
  container.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-compare]');
    if (!btn) return;
    const mode = btn.dataset.compare;
    container.querySelectorAll('[data-compare]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    const modeMap = { raw: ComparisonModes.RAW, processed: ComparisonModes.PROCESSED, removed: ComparisonModes.REMOVED };
    const mapped = modeMap[mode] || mode;
    sessionStore.setComparisonMode(mapped);
    // Also trigger existing A/B if available
    if (window.__vipSetComparisonMode) {
      window.__vipSetComparisonMode(mapped);
    }
  });

  // Subscribe to session store for external changes
  // Global subscribers receive (event, payload, state) — see audioSessionStore._emit
  sessionStore.subscribe((event, payload, state) => {
    const currentMode = state.comparisonMode;
    if (!currentMode) return;
    const reverseMap = { [ComparisonModes.RAW]: 'raw', [ComparisonModes.PROCESSED]: 'processed', [ComparisonModes.REMOVED]: 'removed' };
    const key = reverseMap[currentMode] || currentMode;
    container.querySelectorAll('[data-compare]').forEach((b) => {
      b.setAttribute('aria-pressed', String(b.dataset.compare === key));
    });
  });
}

// ── Live Metrics ──────────────────────────────────────────────────────────
function updateLiveMetrics(metrics) {
  if (!metrics) return;
  const setMetric = (id, value, fillId, max = 100) => {
    const el = $(id);
    const fill = $(fillId);
    if (el) el.textContent = value;
    if (fill) {
      const num = parseFloat(value);
      const pct = isNaN(num) ? 0 : Math.min(100, Math.max(0, (num / max) * 100));
      fill.style.width = `${pct}%`;
    }
  };

  // Cleared values (new upload) render "--" so the previous file's numbers never linger.
  const fin = (v) => typeof v === 'number' && Number.isFinite(v);
  setMetric('metricVoiceClarity', fin(metrics.voiceClarity) ? `${Math.round(metrics.voiceClarity)}%` : '--', 'metricVoiceClarityFill');
  setMetric('metricNoiseReduction', fin(metrics.noiseReduction) ? `${metrics.noiseReduction.toFixed(1)} dB` : '-- dB', 'metricNoiseReductionFill', 60);
  setMetric('metricWhisperRetention', fin(metrics.whisperRetention) ? `${Math.round(metrics.whisperRetention)}%` : '--', 'metricWhisperRetentionFill');
  // Output = the exported file: integrated LUFS + 4x true peak, "--" until an export.
  const expLufs = metrics.exportLufs;
  const expTp = metrics.exportTruePeakDb;
  setMetric('metricOutputDb', fin(expLufs)
    ? `${expLufs.toFixed(1)} LUFS${fin(expTp) ? ` · ${expTp.toFixed(1)} dBTP` : ''}`
    : '-- LUFS', 'metricOutputDbFill', 1);

  // Deep metrics
  const deepMap = {
    deepSnr: metrics.snrDb != null ? `${metrics.snrDb.toFixed(1)}` : null,
    deepRms: metrics.rms != null ? metrics.rms.toFixed(4) : null,
    deepPeak: metrics.peak != null ? metrics.peak.toFixed(4) : null,
    deepLufs: metrics.lufs != null ? metrics.lufs.toFixed(1) : null,
    deepVoices: metrics.voices != null ? String(metrics.voices) : null,
    deepDuration: metrics.duration != null ? `${metrics.duration.toFixed(2)}s` : null,
  };
  for (const [id, val] of Object.entries(deepMap)) {
    if (val != null) {
      const el = $(id);
      if (el) el.textContent = val;
    }
  }
  if (metrics.lufs != null) {
    const level = $('hLUFS');
    if (level) level.textContent = metrics.lufs.toFixed(1);
  }
  if (metrics.voices != null) {
    const voices = $('hVoices');
    if (voices) voices.textContent = String(metrics.voices);
  }
}

function wireLiveMetrics() {
  // Global subscribers receive (event, payload, state) — see audioSessionStore._emit
  sessionStore.subscribe((event, payload, state) => {
    if (state.metrics) updateLiveMetrics(state.metrics);
    if (state.analysis) {
      // Update overlay list — regions live at the top level of the session
      const list = $('analysisOverlayList');
      if (list && state.regions) {
        list.innerHTML = '';
        for (const r of state.regions.slice(0, 12)) {
          const div = document.createElement('div');
          div.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:4px 8px;background:#121a23;border:1px solid #1d2a34;border-radius:4px;font:500 11px/1 ui-sans-serif, system-ui, sans-serif;';
          div.innerHTML = `<span style="color:#c5ced6;">${r.type} ${r.start?.toFixed ? r.start.toFixed(1) + 's' : ''}</span><span style="color:${r.confidence > 0.7 ? '#31cf7d' : r.confidence > 0.4 ? '#ffb948' : '#ff5a7a'};">${Math.round((r.confidence || 0) * 100)}%</span>`;
          list.appendChild(div);
        }
      }
    }
  });
}

// ── Zoom / Clear / Playback ───────────────────────────────────────────────
function wireInspectorActions() {
  $('btnZoomToSelection')?.addEventListener('click', () => {
    const isZoomed = state.zoom.start > 0.0005 || state.zoom.end < 0.9995;
    if (isZoomed && (!state.selection || (
      Math.abs(state.selection.start - state.zoom.start) < 0.001
      && Math.abs(state.selection.end - state.zoom.end) < 0.001
    ))) {
      state.zoom = { start: 0, end: 1 };
    } else if (state.selection && state.selection.end - state.selection.start >= 0.005) {
      state.zoom = {
        start: Math.max(0, Math.min(1, state.selection.start)),
        end: Math.max(0, Math.min(1, state.selection.end)),
      };
    } else {
      window._vipApp?.showNotification?.('Drag a region on the waveform first to zoom.', 'info');
      return;
    }
    uiStore.setZoom?.(state.zoom);
    updateZoomButtonState();
    drawWaveform($('engineerWaveCanvas'), state.channelData);
    drawSpectrogram($('engineerSpecCanvas'));
  });

  $('btnClearSelection')?.addEventListener('click', () => {
    state.selection = null;
    state.spectrogramDrag = null;
    state.zoom = { start: 0, end: 1 };
    window.__vipStopSelectionPreview?.();
    uiStore.setZoom?.(state.zoom);
    updateZoomButtonState();
    hideContextPalette();
    drawWaveform($('engineerWaveCanvas'), state.channelData);
    drawSpectrogram($('engineerSpecCanvas'));
    updateSelectionInfo();
  });

  $('btnSelectedPlayback')?.addEventListener('click', () => {
    if (!state.selection || !(state.duration > 0)) {
      window._vipApp?.showNotification?.(
        state.duration > 0
          ? 'Drag a region on the waveform first to play selection.'
          : 'Import an audio file first to play selection.',
        'info',
      );
      return;
    }
    const startSec = state.selection.start * state.duration;
    const endSec = state.selection.end * state.duration;
    if (window.__vipPlaySelection) {
      window.__vipPlaySelection(startSec, endSec);
    }
  });
}

// ── Automatic analysis on import ──────────────────────────────────────────
/** Abort handle of the current import's analysis. */
let importAnalysis = null;

async function handleFileImported(detail) {
  const { channelData, sampleRate, duration } = detail;
  // One import reaches here up to three times (vip:fileImported, app.js's
  // direct call, signal-canvas-integration's forward). Each used to run its
  // own full-file analysis and waveform passes in the import task.
  if (channelData?.[0] && channelData[0] === state.channelData?.[0]) return;
  importAnalysis?.abort();
  const abort = new AbortController();
  importAnalysis = abort;
  state.channelData = channelData;
  state.sampleRate = sampleRate;
  state.duration = duration || (channelData[0]?.length / sampleRate) || 0;
  state.selection = null;
  state.spectrogramDrag = null;
  state.zoom = { start: 0, end: 1 };
  updateZoomButtonState();
  updateSelectionInfo();

  drawWaveform($('engineerWaveCanvas'), channelData);
  drawSpectrogram($('engineerSpecCanvas'));

  try {
    sessionStore.startAnalysis();
    const result = await runCoordinatedAutoAnalysis(channelData, sampleRate, {
      signal: abort.signal,
      maybeYield: createYieldBudget(),
      contentFingerprint: window._vipApp?._provenance?.getSourceDescriptor?.()?.sha256 || undefined,
      // VIP-007: existing diarization path for the speaker overlay — loaded
      // lazily so this module's import graph stays light.
      detectSpeakers: (clean, sr, opts) => import('/src/pipeline/SpeakerDetection.js')
        .then((m) => m.detectSpeakers(clean, sr, opts)),
      onProgress: (pct, extra) => {
        if (!abort.signal.aborted) sessionStore.updateAnalysisProgress(pct, extra);
      },
    });
    if (abort.signal.aborted) return;
    if (window._vipApp && result.snapshot) {
      window._vipApp._lastAnalysisSnapshot = result.snapshot;
    }
    sessionStore.setAnalysisResult(result);
    drawWaveform($('engineerWaveCanvas'), channelData);
  } catch (e) {
    if (e?.name !== 'AbortError' && e?.name !== 'StaleAnalysisError') {
      console.warn('[VIP][premium] auto analysis failed', e);
    }
  }
}

// ── Navigation active state ───────────────────────────────────────────────
function wireNav() {
  const nav = document.querySelector('.vip-engineer-nav');
  if (!nav) return;
  nav.addEventListener('click', (e) => {
    const item = e.target.closest('[data-nav]');
    if (!item) return;
    nav.querySelectorAll('[data-nav]').forEach((el) => el.classList.remove('vip-engineer-nav__item--active'));
    item.classList.add('vip-engineer-nav__item--active');
  });
}

// ── Platform adapter ──────────────────────────────────────────────────────
function initPlatform() {
  try {
    platform.init?.();
    // Keyboard shortcuts
    platform.setupKeyboardShortcuts?.({
      playPause: () => window.__vipTogglePlay?.(),
      abToggle: () => {
        const modes = [ComparisonModes.RAW, ComparisonModes.PROCESSED, ComparisonModes.REMOVED];
        const current = sessionStore.getState().comparisonMode;
        const idx = modes.indexOf(current);
        const next = modes[(idx + 1) % modes.length];
        sessionStore.setComparisonMode(next);
      },
      clearSelection: () => {
        state.selection = null;
        hideContextPalette();
        drawWaveform($('engineerWaveCanvas'), state.channelData);
        drawSpectrogram($('engineerSpecCanvas'));
      },
      toggleLoop: () => window.__vipToggleLoop?.(),
      cropIn: () => window.__vipCropIn?.(),
      cropOut: () => window.__vipCropOut?.(),
      // Desktop: keys 1-4 select Quick/Meeting/Studio/Forensic profiles
      selectProfile: (profile) => {
        // A profile whose preset is disabled stays off for the keyboard too.
        const target = $('engineerProfiles')?.querySelector('[data-profile="' + profile + '"]');
        if (target && target.disabled) return;
        sessionStore.setProfile(profile);
        // Sync profile button aria-pressed state in the DOM
        const container = $('engineerProfiles');
        if (container) {
          container.querySelectorAll('[data-profile]').forEach((b) => {
            b.setAttribute('aria-pressed', String(b.dataset.profile === profile));
          });
        }
        if (window.__vipApplyProfile) window.__vipApplyProfile(profile);
        uiStore.setActiveProfile?.(profile);
      },
    });
  } catch (e) {
    console.warn('[VIP][premium] platform init failed', e);
  }
}

// ── Boot ───────────────────────────────────────────────────────────────────
function init() {
  wireSelection();
  wireContextualActions();
  wireProfiles();
  wireComparison();
  wireLiveMetrics();
  wireInspectorActions();
  wireNav();
  initPlatform();

  // Listen for file import from existing engineer app
  window.addEventListener('vip:fileImported', (e) => {
    handleFileImported(e.detail);
  });

  // Also listen for existing app's ingestion if it exposes channelData differently
  window.addEventListener('vip:engineerFileImported', (e) => {
    handleFileImported(e.detail);
  });

  // Initial draw
  drawWaveform($('engineerWaveCanvas'), null);
  drawSpectrogram($('engineerSpecCanvas'));

  console.log('[VIP][premium] Engineer workspace initialized — signal-first, 100% local');
}

// Expose for existing app to call
window.__vipPremiumWorkspace = { init, handleFileImported, setSelection, drawWaveform, drawSpectrogram, state };

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
