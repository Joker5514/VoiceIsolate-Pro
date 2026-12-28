/**
 * visuals-bootstrap.js
 * Wires visualization tabs to the playback analyser from vip-fixes.js.
 * Supports single-tab mode and gallery (show-all) mode.
 */
(function (global) {
  'use strict';

  if (global.__VIP_VISUALS_BOOT__) return;
  global.__VIP_VISUALS_BOOT__ = true;

  const $ = (id) => document.getElementById(id);
  const qsa = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const PREMIUM_TABS = ['aura', 'topo', 'swarm', 'liquid'];
  const CLUSTERS_TAB = 'clusters';

  /* ── State ────────────────────────────────────────────────────────────── */
  let _rafId = 0;
  let _running = false;
  let _activeTab = 'spectrogram';
  let _viewMode = 'single';
  let _premiumHandles = new Map();
  let _vizEngine = null;
  let _specX = 0;
  let _lufsShortBuf = [];
  let _lufsIntBuf = [];
  let _loudnessMeter = null;
  function _bs1770Meter() {
    const api = global.VIPLoudness;
    if (!api || typeof api.createLoudnessMeter !== 'function') return null;
    if (!_loudnessMeter) _loudnessMeter = api.createLoudnessMeter();
    return _loudnessMeter;
  }
  let _syntheticDiarHistory = [];
  let _lastDiarSpeaker = 0;
  let _lastDiarSegStart = 0;
  let _lastSpeakerState = null;
  let _vizFullscreen = false;
  let _vizMinimized = false;
  let _roRaf = 0;
  let _roScheduled = false;
  let _freqScratch = null;
  let _timeScratch = null;
  let _waveBaseCache = new WeakMap();
  // Per-buffer min/max column envelope: waveCanvas and waveOrigCanvas draw the
  // same input buffer, so scan each buffer once per width (~100 ms per scan on
  // a 15-minute file). Reset together with _waveBaseCache.
  let _waveEnvCache = new WeakMap();
  let _playheadPxCache = new WeakMap();

  function _getPlayOffset() {
    const app = global._vipApp;
    if (app && typeof app._getTransportPosition === 'function') {
      return app._getTransportPosition();
    }
    if (app && app._fixPlayState && typeof app._fixPlayState.elapsed === 'function') {
      return app._fixPlayState.elapsed();
    }
    return (app && app.playOffset) || 0;
  }

  function _getAnalyser() {
    if (global._vipPlayAnalyser) return global._vipPlayAnalyser;
    const app = global._vipApp;
    if (app && typeof app._ensurePlaybackAnalyser === 'function') {
      try { return app._ensurePlaybackAnalyser(); } catch (_) {}
    }
    const bridge = app && app._bridge;
    if (bridge && typeof bridge.getAnalyser === 'function') {
      try {
        const an = bridge.getAnalyser();
        if (an) {
          global._vipPlayAnalyser = an;
          return an;
        }
      } catch (_) {}
    }
    if (app && app._fixPlayState && app._fixPlayState.analyser) {
      global._vipPlayAnalyser = app._fixPlayState.analyser;
      return global._vipPlayAnalyser;
    }
    return null;
  }

  function _isTabDrawTarget(tab) {
    if (_viewMode === 'gallery') return true;
    return tab === _activeTab;
  }

  function _panelVisible(tabName) {
    const panel = $('tab-' + tabName);
    if (!panel) return false;
    if (_viewMode === 'gallery') return true;
    return panel.classList.contains('active');
  }

  /* ── Static waveform render (cached — playhead overlays only during playback) ── */
  function _waveCacheKey(audioBuf, color) {
    return (audioBuf.length || 0) + ':' + (audioBuf.sampleRate || 0) + ':' + (color || '');
  }

  // Exact min/max per pixel column over every sample. Long stems are scanned
  // in time-budgeted chunks (one blocking pass was ~120 ms per 5 min of
  // audio); until then callers get null and are redrawn when it is ready.
  const WAVE_SYNC_MAX_SAMPLES = 48000 * 30;
  // Per buffer, per pixel width: canvases of different sizes share a stem.
  const _waveEnvPending = new WeakMap();
  // Last buffer each canvas asked to draw: a scan finishing for a buffer the
  // canvas has since moved on from must not repaint it.
  const _canvasWaveBuffer = new WeakMap();

  function _scanEnvelopeColumns(data, step, env, x0, x1) {
    for (let x = x0; x < x1; x++) {
      let min = 1.0;
      let max = -1.0;
      const base = x * step;
      const end = Math.min(base + step, data.length);
      for (let i = base; i < end; i++) {
        const v = data[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      env.min[x] = min;
      env.max[x] = max;
    }
  }

  function _waveEnvelope(audioBuf, w, canvas, onReady) {
    let byWidth = _waveEnvCache.get(audioBuf);
    const hit = byWidth && byWidth.get(w);
    if (hit) return hit;
    const data = audioBuf.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / w));
    const env = { w, min: new Float32Array(w), max: new Float32Array(w) };
    const store = () => {
      byWidth = _waveEnvCache.get(audioBuf);
      if (!byWidth) {
        byWidth = new Map();
        _waveEnvCache.set(audioBuf, byWidth);
      }
      byWidth.set(w, env);
    };
    if (data.length <= WAVE_SYNC_MAX_SAMPLES) {
      _scanEnvelopeColumns(data, step, env, 0, w);
      store();
      return env;
    }
    let pendingByWidth = _waveEnvPending.get(audioBuf);
    if (!pendingByWidth) {
      pendingByWidth = new Map();
      _waveEnvPending.set(audioBuf, pendingByWidth);
    }
    // One redraw per canvas: the playhead loop asks again every frame, and
    // the latest callback for a canvas replaces the earlier one.
    let pending = pendingByWidth.get(w);
    if (pending) {
      if (onReady && canvas) pending.waiters.set(canvas, onReady);
      return null;
    }
    pending = { waiters: new Map() };
    if (onReady && canvas) pending.waiters.set(canvas, onReady);
    pendingByWidth.set(w, pending);
    const BUDGET_MS = 8;
    let x = 0;
    const runSlice = () => {
      const t0 = performance.now();
      while (x < w && performance.now() - t0 < BUDGET_MS) {
        const x1 = Math.min(w, x + 16);
        _scanEnvelopeColumns(data, step, env, x, x1);
        x = x1;
      }
      if (x < w) {
        setTimeout(runSlice, 0);
        return;
      }
      pendingByWidth.delete(w);
      store();
      for (const cb of pending.waiters.values()) {
        try { cb(); } catch (_) { /* a stale canvas must not block others */ }
      }
    };
    setTimeout(runSlice, 0);
    return null;
  }

  function _drawWaveformBase(canvas, audioBuf, color) {
    if (!canvas || !audioBuf || !audioBuf.getChannelData) return false;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    const { w, h } = _resizeCanvas(canvas, 70);
    const cacheKey = _waveCacheKey(audioBuf, color);
    const cached = _waveBaseCache.get(canvas);
    if (cached && cached.key === cacheKey && cached.w === w && cached.h === h) {
      ctx.putImageData(cached.image, 0, 0);
      return true;
    }

    _canvasWaveBuffer.set(canvas, audioBuf);
    const env = _waveEnvelope(audioBuf, w, canvas, () => {
      if (_canvasWaveBuffer.get(canvas) === audioBuf) _drawWaveformBase(canvas, audioBuf, color);
    });
    const mid = h / 2;

    ctx.fillStyle = '#030306';
    ctx.fillRect(0, 0, w, h);
    if (!env) {
      // Envelope still being built: background + centre line, not cached.
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.beginPath();
      ctx.moveTo(0, mid);
      ctx.lineTo(w, mid);
      ctx.stroke();
      return false;
    }
    ctx.strokeStyle = color || '#ff2d55';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, mid);
    for (let x = 0; x < w; x++) {
      const yMin = mid - env.max[x] * mid * 0.92;
      const yMax = mid - env.min[x] * mid * 0.92;
      ctx.moveTo(x + 0.5, yMin);
      ctx.lineTo(x + 0.5, yMax);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.beginPath();
    ctx.moveTo(0, mid);
    ctx.lineTo(w, mid);
    ctx.stroke();

    try {
      _waveBaseCache.set(canvas, {
        key: cacheKey,
        w,
        h,
        image: ctx.getImageData(0, 0, w, h),
      });
    } catch (_) {}
    _playheadPxCache.delete(canvas);
    return true;
  }

  function _drawWaveformOnto(canvas, audioBuf, color) {
    _drawWaveformBase(canvas, audioBuf, color);
  }

  function _drawPlayhead(canvas, buffer, color, positionSec) {
    if (!canvas || !buffer) return;
    const dur = buffer.duration || 1;
    const offset = (typeof positionSec === 'number' && Number.isFinite(positionSec))
      ? positionSec
      : _getPlayOffset();
    const px = Math.round((offset / Math.max(1e-6, dur)) * (canvas.width || 1));
    const lastPx = _playheadPxCache.get(canvas);
    // Skip full canvas restore when the playhead has not moved a pixel.
    if (lastPx === px && _waveBaseCache.get(canvas)) return;
    if (!_drawWaveformBase(canvas, buffer, color)) return;
    _playheadPxCache.set(canvas, px);
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.strokeStyle = '#ff2a2a';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, 0);
    ctx.lineTo(px, canvas.height);
    ctx.stroke();
  }

  function paintPlayheads(positionSec) {
    const app = global._vipApp;
    if (!app) return;
    const inBuf = app.inputBuffer || app.origBuffer;
    const outBuf = app.outputBuffer || app.procBuffer;
    if (_isTabDrawTarget('waveform') && inBuf) {
      _drawPlayhead($('waveCanvas'), inBuf, '#ff2d55', positionSec);
    }
    if (_isTabDrawTarget('abcompare')) {
      if (inBuf) _drawPlayhead($('waveOrigCanvas'), inBuf, '#ff2d55', positionSec);
      if (outBuf) _drawPlayhead($('waveProcCanvas'), outBuf, '#69ff47', positionSec);
    }
  }

  function drawStaticVisuals() {
    _waveBaseCache = new WeakMap();
    _waveEnvCache = new WeakMap();
    _playheadPxCache = new WeakMap();
    _resetCanvasDimCache();
    const app = global._vipApp;
    if (!app) return;
    const inBuf = app.inputBuffer || app.origBuffer;
    const outBuf = app.outputBuffer || app.procBuffer;
    _drawWaveformOnto($('waveCanvas'), inBuf, '#ff2d55');
    _drawWaveformOnto($('waveOrigCanvas'), inBuf, '#ff2d55');
    _drawWaveformOnto($('waveProcCanvas'), outBuf, '#69ff47');

    const specBuf = outBuf || inBuf;
    if (specBuf && typeof global.VIP_drawStaticSpectrogram === 'function') {
      const spec2d = $('spectro2DCanvas');
      const spec3d = $('spectroCanvas');
      try {
        global.VIP_drawStaticSpectrogram(spec2d, specBuf);
        if (spec2d && spec3d && spec2d.width) {
          const ctx = spec3d.getContext('2d');
          if (ctx) {
            _resizeCanvas(spec3d, 200);
            ctx.drawImage(spec2d, 0, 0, spec3d.width, spec3d.height);
          }
        }
      } catch (_) {}
    }
  }

  /* ── Canvas helpers ───────────────────────────────────────────────────── */
  function _measureCanvasCss(canvas, fallbackH) {
    // Prefer layout box of the panel / container so Electron desktop and
    // gallery grids size correctly (getBoundingClientRect can be 0 while
    // parent is still laying out, or inflated when overflow is clipped).
    const parent = canvas.parentElement;
    const panel = canvas.closest?.('.panel, .viz-card-body, .spectro3d-container') || parent;
    const rect = canvas.getBoundingClientRect();
    const parentW = Math.max(
      parent?.clientWidth || 0,
      panel?.clientWidth || 0,
      canvas.offsetWidth || 0,
      canvas.clientWidth || 0,
    );
    // Cap to the viz card content width so we never paint wider than the column.
    const card = canvas.closest?.('.viz-card, .col-right');
    const cardW = card ? Math.max(0, card.clientWidth - 8) : 0;
    let cssW = Math.round(rect.width > 2 ? rect.width : parentW);
    if (cardW > 0) cssW = Math.min(cssW || cardW, cardW);
    if (!cssW || cssW < 2) cssW = Math.max(parentW, 280);
    cssW = Math.max(1, Math.min(cssW, 4096));

    const styleH = parseInt(getComputedStyle(canvas).height, 10);
    let cssH = Math.round(
      rect.height > 2
        ? rect.height
        : (styleH || canvas.clientHeight || fallbackH || 240),
    );
    cssH = Math.max(1, Math.min(cssH || fallbackH || 240, 2048));
    return { cssW, cssH };
  }

  function _resizeCanvas(canvas, fallbackH) {
    if (!canvas) return { w: 1, h: 1, cssW: 1, cssH: 1 };
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const { cssW, cssH } = _measureCanvasCss(canvas, fallbackH);
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    const prev = canvas.dataset.vipCssSize || '';
    const next = cssW + 'x' + cssH;
    if (canvas.width !== w || canvas.height !== h || prev !== next) {
      canvas.width = w;
      canvas.height = h;
      // Fluid CSS width so grid/desktop column resizes reflow correctly;
      // height stays explicit so empty canvases keep their slot.
      canvas.style.width = '100%';
      canvas.style.maxWidth = '100%';
      canvas.style.height = cssH + 'px';
      canvas.dataset.vipCssSize = next;
      _playheadPxCache.delete(canvas);
    }
    return { w, h, cssW, cssH };
  }

  function _resetCanvasDimCache() {
    _spectroDims = null;
    _freqDims = null;
  }

  function _resizeVisibleCanvases() {
    const targets = [
      ['spectro2DCanvas', 240],
      ['spectroCanvas', 200],
      ['freqCanvas', 80],
      ['waveCanvas', 70],
      ['waveOrigCanvas', 70],
      ['waveProcCanvas', 70],
      ['diarCanvas', 80],
      ['auraCanvas', 180],
      ['liquidCanvas', 180],
    ];
    let changed = false;
    for (const [id, h] of targets) {
      const c = $(id);
      if (!c || !_panelVisible(_canvasTabFor(id))) continue;
      const prev = c.dataset.vipCssSize || '';
      _resizeCanvas(c, h);
      if ((c.dataset.vipCssSize || '') !== prev) changed = true;
    }
    if (changed) {
      _resetCanvasDimCache();
      _waveBaseCache = new WeakMap();
      _playheadPxCache = new WeakMap();
    }
  }

  function _resizePremiumContainers() {
    for (const handle of _premiumHandles.values()) {
      if (handle && typeof handle.resize === 'function') {
        try { handle.resize(); } catch (_) {}
      }
    }
  }

  function _canvasTabFor(id) {
    const map = {
      spectro2DCanvas: 'spectrogram',
      spectroCanvas: 'spectrogram',
      freqCanvas: 'spectrogram',
      waveCanvas: 'waveform',
      waveOrigCanvas: 'abcompare',
      waveProcCanvas: 'abcompare',
      diarCanvas: CLUSTERS_TAB,
      auraCanvas: 'aura',
      liquidCanvas: 'liquid',
    };
    return map[id] || _activeTab;
  }

  /* ── Spectrogram + frequency bars ─────────────────────────────────────── */
  let _spectroDims = null;
  /** Reused 1×H ImageData — avoids per-frame GC from createImageData. */
  let _spectroColImg = null;
  let _spectroColH = 0;
  let _lufsDomFrame = 0;
  let _mirrorFrame = 0;

  function _drawSpectro2DColumn(canvas, freqBytes) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (!_spectroDims || _spectroDims.canvas !== canvas) {
      _spectroDims = { canvas, ..._resizeCanvas(canvas, 240) };
    }
    const { w, h } = _spectroDims;
    try {
      ctx.drawImage(canvas, 1, 0, w - 1, h, 0, 0, w - 1, h);
    } catch (_) {
      ctx.clearRect(0, 0, w, h);
    }
    const colX = w - 1;
    const N = freqBytes.length;
    const lut = global.VIP_INFERNO_LUT;
    if (!_spectroColImg || _spectroColH !== h) {
      _spectroColImg = ctx.createImageData(1, h);
      _spectroColH = h;
    }
    const colImg = _spectroColImg;
    for (let y = 0; y < h; y++) {
      const t = 1 - (y / h);
      const idx = Math.min(N - 1, Math.floor(Math.pow(t, 2.0) * (N - 1)));
      const v = freqBytes[idx] / 255;
      let r = 0;
      let g = 0;
      let b = 0;
      if (lut) {
        const li = Math.min(255, Math.floor(v * 255)) * 3;
        r = lut[li];
        g = lut[li + 1];
        b = lut[li + 2];
      } else {
        r = Math.min(255, Math.floor(v * 320));
        g = Math.min(255, Math.floor((1 - Math.abs(v - 0.55)) * 220));
        b = Math.min(255, Math.floor((1 - v) * 220));
      }
      const pixelIdx = y * 4;
      colImg.data[pixelIdx] = r;
      colImg.data[pixelIdx + 1] = g;
      colImg.data[pixelIdx + 2] = b;
      colImg.data[pixelIdx + 3] = 255;
    }
    ctx.putImageData(colImg, colX, 0);
    _specX = (_specX + 1) % w;
  }

  function _mirrorSpectro3D() {
    // 3D mirror is decorative — half rate is enough and cuts GPU blit cost.
    _mirrorFrame = (_mirrorFrame + 1) % 2;
    if (_mirrorFrame !== 0) return;
    const src = $('spectro2DCanvas');
    const dst = $('spectroCanvas');
    if (!src || !dst || !src.width) return;
    const ctx = dst.getContext('2d');
    if (!ctx) return;
    _resizeCanvas(dst, 200);
    ctx.drawImage(src, 0, 0, dst.width, dst.height);
  }

  let _freqDims = null;

  function _drawFreqBars(canvas, freqBytes) {
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (!_freqDims || _freqDims.canvas !== canvas) {
      _freqDims = { canvas, ..._resizeCanvas(canvas, 80) };
    }
    const { w, h } = _freqDims;
    ctx.fillStyle = 'rgba(3,3,6,0.45)';
    ctx.fillRect(0, 0, w, h);

    const N = freqBytes.length;
    const bars = 64;
    const step = Math.max(1, Math.floor(N / bars));
    const barW = w / bars;
    for (let b = 0; b < bars; b++) {
      let sum = 0;
      const base = b * step;
      const end = Math.min(base + step, N);
      for (let i = base; i < end; i++) sum += freqBytes[i];
      const avg = sum / (end - base);
      const v = avg / 255;
      const barH = v * h * 0.92;
      const hue = 180 - (b / bars) * 160;
      ctx.fillStyle = 'hsla(' + hue.toFixed(0) + ',95%,55%,0.9)';
      ctx.fillRect(b * barW + 1, h - barH, Math.max(1, barW - 2), barH);
    }
  }

  /* ── LUFS + header meters ─────────────────────────────────────────────── */
  function _updateLufs(timeBytes) {
    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < timeBytes.length; i++) {
      const s = (timeBytes[i] - 128) / 128;
      const a = Math.abs(s);
      if (a > peak) peak = a;
      sumSq += s * s;
    }
    const ms = sumSq / timeBytes.length;
    _lufsShortBuf.push(ms);
    _lufsIntBuf.push(ms);
    if (_lufsShortBuf.length > 24) _lufsShortBuf.shift();
    if (_lufsIntBuf.length > 180) _lufsIntBuf.shift();

    const meanShort = _lufsShortBuf.reduce((a, b) => a + b, 0) / Math.max(1, _lufsShortBuf.length);
    const meanInt = _lufsIntBuf.reduce((a, b) => a + b, 0) / Math.max(1, _lufsIntBuf.length);
    const meter = _bs1770Meter();
    if (meter) {
      const floats = new Float32Array(timeBytes.length);
      for (let i = 0; i < timeBytes.length; i++) floats[i] = (timeBytes[i] - 128) / 128;
      meter.push(floats);
    }

    // DOM meter updates at ~15–20 Hz is plenty; buffer math stays every frame.
    _lufsDomFrame = (_lufsDomFrame + 1) % 3;
    if (_lufsDomFrame !== 0) return;

    // Header LUFS is BS.1770-4 once app.js has published VIPLoudness.
    // The mean-square fallback covers the frames before that module loads.
    const lufsShort = meter
      ? meter.shortTerm()
      : (meanShort > 1e-12 ? 10 * Math.log10(meanShort) - 0.691 : -70);
    const lufsInt = meter
      ? meter.integrated()
      : (meanInt > 1e-12 ? 10 * Math.log10(meanInt) - 0.691 : -70);

    const sEl = $('lufsS');
    if (sEl) sEl.textContent = lufsShort.toFixed(1);
    const iEl = $('lufsI');
    if (iEl) iEl.textContent = lufsInt.toFixed(1);

    const peakDb = peak > 1e-6 ? 20 * Math.log10(peak) : -60;
    const rmsDb = meanShort > 1e-12 ? 10 * Math.log10(meanShort) : -60;
    const fmt = (v) => (v >= 0 ? '+' : '') + v.toFixed(1) + ' dB';
    const hPeak = $('hPeak');
    if (hPeak) hPeak.textContent = fmt(peakDb);
    const hRMS = $('hRMS');
    if (hRMS) hRMS.textContent = fmt(rmsDb);

    if (!_isTabDrawTarget(CLUSTERS_TAB)) {
      const meters = document.querySelectorAll('#panel-vu-meters .vu-meter');
      const toLevel = (db) => Math.max(0, ((db + 60) / 60) * 100).toFixed(1) + '%';
      if (meters.length >= 1) meters[0].style.setProperty('--vu-level', toLevel(rmsDb));
      if (meters.length >= 2) meters[1].style.setProperty('--vu-level', toLevel(peakDb));
    }

    // Output-panel Master meter + expected-peak readout (fix/output-master-panel).
    // Both L/R bars are driven by this same mono OUT peak — no per-channel
    // peaks exist in this path, so the meter shows one peak twice and says
    // so (see src/presentation/OutputMaster.js). Peak hold + clip LED live
    // in the meter module; this just feeds peakDb, rAF-throttled by the same
    // every-3rd-frame gate as the header meters above.
    global._vipApp?._vipUpdateOutMeter?.(peakDb);
    global._vipApp?._updateOutPeakReadout?.(peakDb);
  }

  /* ── Synthetic diarization for clusters tab ───────────────────────────── */
  function _getSyntheticSpeakerState(freqBytes) {
    const numSpeakers = 4;
    const speakerRMS = new Float32Array(numSpeakers);
    const chunk = Math.max(1, Math.floor(freqBytes.length / numSpeakers));
    let activeSpeaker = 0;
    let maxEnergy = 0;
    for (let s = 0; s < numSpeakers; s++) {
      let sum = 0;
      for (let i = s * chunk; i < (s + 1) * chunk && i < freqBytes.length; i++) sum += freqBytes[i];
      const rms = (sum / chunk) / 255 * 0.45;
      speakerRMS[s] = rms;
      if (rms > maxEnergy) {
        maxEnergy = rms;
        activeSpeaker = s;
      }
    }

    const now = _getPlayOffset();
    if (activeSpeaker !== _lastDiarSpeaker || now - _lastDiarSegStart > 1.2) {
      if (_syntheticDiarHistory.length && _syntheticDiarHistory[_syntheticDiarHistory.length - 1].endTime === now) {
        _syntheticDiarHistory[_syntheticDiarHistory.length - 1].endTime = now;
      } else if (_lastDiarSegStart > 0) {
        _syntheticDiarHistory.push({
          speaker: _lastDiarSpeaker,
          confidence: 0.75 + Math.random() * 0.2,
          startTime: _lastDiarSegStart,
          endTime: now,
        });
      }
      _lastDiarSpeaker = activeSpeaker;
      _lastDiarSegStart = now;
      if (_syntheticDiarHistory.length > 120) _syntheticDiarHistory.shift();
    } else if (_syntheticDiarHistory.length) {
      _syntheticDiarHistory[_syntheticDiarHistory.length - 1].endTime = now;
    } else {
      _syntheticDiarHistory.push({
        speaker: activeSpeaker,
        confidence: 0.85,
        startTime: Math.max(0, now - 0.5),
        endTime: now,
      });
    }

    return {
      activeSpeaker,
      numSpeakers,
      confidence: 0.85,
      speakerRMS,
      currentTime: now,
      history: _syntheticDiarHistory,
    };
  }

  function _ensureVizEngine() {
    if (_vizEngine || typeof global.VisualizationEngine !== 'function') return;
    _vizEngine = new global.VisualizationEngine({
      vuPanel: $('panel-vu-meters'),
      diarCanvas: $('diarCanvas'),
      maxSpeakers: 4,
      getAnalysers: () => {
        const an = global._vipPlayAnalyser;
        return { orig: an, proc: an };
      },
      getSpeakerState: () => _lastSpeakerState,
    });
  }

  function _syncClustersEngine(freqBytes) {
    if (!_isTabDrawTarget(CLUSTERS_TAB)) {
      if (_vizEngine) _vizEngine.stop();
      return;
    }
    _ensureVizEngine();
    if (!_vizEngine) return;
    _lastSpeakerState = _getSyntheticSpeakerState(freqBytes);
    if (!_vizEngine._running) _vizEngine.start();
    if (_vizEngine.diarCanvas) _resizeCanvas(_vizEngine.diarCanvas, 80);
  }

  /* ── Main RAF loop ────────────────────────────────────────────────────── */
  function _loop() {
    if (!_running) return;
    _rafId = requestAnimationFrame(_loop);
    // Minimized viz card: stop burning GPU/CPU on hidden canvases.
    if (_vizMinimized) return;

    const an = _getAnalyser();
    if (!an) return;

    const bins = an.frequencyBinCount;
    if (!_freqScratch || _freqScratch.length !== bins) {
      _freqScratch = new Uint8Array(bins);
      _timeScratch = new Uint8Array(bins);
    }
    try {
      an.getByteFrequencyData(_freqScratch);
      an.getByteTimeDomainData(_timeScratch);
    } catch (_) {
      return;
    }

    _updateLufs(_timeScratch);

    if (_isTabDrawTarget('spectrogram')) {
      const spec2d = $('spectro2DCanvas');
      if (spec2d) {
        if (spec2d.style.display === 'none') spec2d.style.display = '';
        _drawSpectro2DColumn(spec2d, _freqScratch);
        _mirrorSpectro3D();
      }
      const freq = $('freqCanvas');
      if (freq) _drawFreqBars(freq, _freqScratch);
    }

    // Clusters synthetic engine only when that panel is actually shown.
    if (_isTabDrawTarget(CLUSTERS_TAB)) {
      _syncClustersEngine(_freqScratch);
    }

    for (const handle of _premiumHandles.values()) {
      if (handle && typeof handle.tick === 'function') {
        try { handle.tick(); } catch (_) {}
      }
    }
  }

  function start() {
    if (_running) return;
    _running = true;
    _rafId = requestAnimationFrame(_loop);
  }

  function stop() {
    _running = false;
    if (_rafId) {
      cancelAnimationFrame(_rafId);
      _rafId = 0;
    }
    if (_vizEngine) _vizEngine.stop();
  }

  /* ── Premium visualizers ──────────────────────────────────────────────── */
  function _stopPremiumTab(tabName) {
    const handle = _premiumHandles.get(tabName);
    if (handle && typeof handle.stop === 'function') {
      try { handle.stop(); } catch (_) {}
    }
    _premiumHandles.delete(tabName);
  }

  function _stopAllPremium() {
    for (const tab of Array.from(_premiumHandles.keys())) _stopPremiumTab(tab);
  }

  /** Tabs whose visualizer needs Three.js, which is loaded on first use. */
  const THREE_TABS = ['topo', 'swarm'];
  const THREE_CONTAINERS = { topo: 'topoContainer', swarm: 'swarmContainer' };
  let _threeSyncBound = false;

  /**
   * Show (or clear, with an empty message) a status line inside a 3D panel.
   * Only ever writes to a container the visualizer has not mounted into, so it
   * cannot clobber a live renderer's canvas.
   * @param {string} tabName @param {string} message
   */
  function _setVizPlaceholder(tabName, message) {
    const host = $(THREE_CONTAINERS[tabName]);
    if (!host) return;
    if (!message) {
      // Always drop the role on clear — including once a canvas is mounted —
      // so the live renderer host is never left exposed as an ARIA live region.
      if (!host.querySelector('canvas')) host.textContent = '';
      host.removeAttribute('role');
      return;
    }
    if (host.querySelector('canvas')) return; // never clobber a live renderer
    host.textContent = message;
    host.setAttribute('role', 'status');
  }

  function _initPremiumTab(tabName) {
    if (_premiumHandles.has(tabName)) return;
    if (!_panelVisible(tabName)) return;
    const an = _getAnalyser();
    if (!an) return;

    // Three.js is no longer loaded eagerly on page load. Kick off the fetch and
    // bail for now; vip:three-ready re-runs this sync once the module lands.
    if (THREE_TABS.includes(tabName) && !global.THREE) {
      if (typeof global.VIP_ensureThree === 'function') {
        // Measured: the module is ~750 KB, which is 1.5 s on Fast 4G but 15.5 s
        // on Slow 4G. Say so rather than leaving the panel blank for that long.
        _setVizPlaceholder(tabName, 'Loading 3D visualizer…');
        if (!_threeSyncBound) {
          _threeSyncBound = true;
          // Guard on _running: the import can land after playback stopped, and
          // mounting then would allocate a WebGL context nothing ticks and
          // nothing tears down until the next tab change. The next start()
          // syncs it instead.
          global.addEventListener('vip:three-ready', () => {
            for (const tab of THREE_TABS) _setVizPlaceholder(tab, '');
            if (_running) _syncPremiumViz();
          });
        }
        Promise.resolve(global.VIP_ensureThree()).then((m) => {
          if (!m) {
            for (const tab of THREE_TABS) {
              _setVizPlaceholder(tab, '3D visualizer unavailable — the view could not load.');
            }
          }
        });
      }
      return;
    }

    let handle = null;
    if (tabName === 'aura') {
      const c = $('auraCanvas');
      if (c && typeof global.VIP_initPulsingAura === 'function') {
        _resizeCanvas(c, 180);
        handle = global.VIP_initPulsingAura(an, c);
      }
    } else if (tabName === 'topo') {
      const cont = $('topoContainer');
      if (cont && typeof global.VIP_initTopographic3D === 'function') {
        if (cont.clientWidth < 2) cont.style.minHeight = '180px';
        handle = global.VIP_initTopographic3D(an, cont);
      }
    } else if (tabName === 'swarm') {
      const cont = $('swarmContainer');
      if (cont && typeof global.VIP_initParticleSwarm === 'function') {
        if (cont.clientWidth < 2) cont.style.minHeight = '180px';
        handle = global.VIP_initParticleSwarm(an, cont);
      }
    } else if (tabName === 'liquid') {
      const c = $('liquidCanvas');
      if (c && typeof global.VIP_initLiquidWaves === 'function') {
        _resizeCanvas(c, 180);
        handle = global.VIP_initLiquidWaves(an, c);
      }
    }
    if (handle) _premiumHandles.set(tabName, handle);
  }

  function _syncPremiumViz() {
    const tabsToRun = _viewMode === 'gallery'
      ? PREMIUM_TABS.slice()
      : (PREMIUM_TABS.includes(_activeTab) ? [_activeTab] : []);

    for (const tab of Array.from(_premiumHandles.keys())) {
      if (!tabsToRun.includes(tab)) _stopPremiumTab(tab);
    }

    if (!_getAnalyser()) return;
    for (const tab of tabsToRun) {
      if (!_premiumHandles.has(tab)) _initPremiumTab(tab);
    }
  }

  /* ── View mode + tab activation ───────────────────────────────────────── */
  function _applyGalleryDom() {
    const card = document.querySelector('.viz-card');
    const btn = $('btnVizGallery');
    if (card) card.classList.toggle('viz-gallery', _viewMode === 'gallery');
    if (btn) {
      btn.classList.toggle('is-active', _viewMode === 'gallery');
      btn.setAttribute('aria-pressed', String(_viewMode === 'gallery'));
      btn.textContent = _viewMode === 'gallery' ? 'Single View' : 'Show All';
    }
    const panels = qsa('.viz-card .panel[data-viz-panel]');
    const paintPanel = (panel, on) => {
      panel.classList.toggle('active', on);
      panel.hidden = !on;
      panel.setAttribute('aria-hidden', on ? 'false' : 'true');
    };
    if (_viewMode === 'gallery') {
      panels.forEach((p) => paintPanel(p, true));
      // Gallery still exposes a tablist, so keep the last active tab
      // selected and Tab-reachable. Clearing every tab left the list with
      // no selected or keyboard-focusable control.
      qsa('.tab-btn[data-tab]').forEach((b) => {
        const on = b.dataset.tab === _activeTab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.setAttribute('tabindex', on ? '0' : '-1');
      });
    } else {
      panels.forEach((p) => paintPanel(p, p.dataset.vizPanel === _activeTab));
      const tabBtn = document.querySelector('.tab-btn[data-tab="' + _activeTab + '"]');
      if (tabBtn) {
        tabBtn.classList.add('active');
        tabBtn.setAttribute('aria-selected', 'true');
        tabBtn.setAttribute('tabindex', '0');
      }
    }
  }

  function setViewMode(mode) {
    _viewMode = mode === 'gallery' ? 'gallery' : 'single';
    _applyGalleryDom();
    _resizeVisibleCanvases();
    _syncPremiumViz();
    try {
      window.dispatchEvent(new CustomEvent('vip:vizModeChanged', { detail: { mode: _viewMode } }));
    } catch (_) {}
  }

  function getViewMode() {
    return _viewMode;
  }

  function _onTabActivated(tab) {
    _activeTab = tab || 'spectrogram';
    if (tab === 'abcompare') drawStaticVisuals();
    _resizeVisibleCanvases();
    _syncPremiumViz();
  }

  function _tabOrder() {
    return qsa('.viz-card .tab-btn[data-tab]').map((b) => b.dataset.tab).filter(Boolean);
  }

  function _scrollActiveTabIntoView() {
    const scroll = $('vizTabScroll');
    const active = $('tabBar')?.querySelector('.tab-btn.active');
    if (!scroll || !active) return;
    const target = active.offsetLeft - (scroll.clientWidth - active.offsetWidth) / 2;
    try {
      scroll.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
    } catch (_) {
      scroll.scrollLeft = Math.max(0, target);
    }
  }

  function cycleTab(delta) {
    if (_vizMinimized) toggleMinimized(false);
    const tabs = _tabOrder();
    if (!tabs.length) return;
    let idx = tabs.indexOf(_activeTab);
    if (idx < 0) idx = 0;
    idx = (idx + delta + tabs.length) % tabs.length;
    const nextTab = tabs[idx];
    const btn = document.querySelector('.viz-card .tab-btn[data-tab="' + nextTab + '"]');
    _activateTab(nextTab, btn);
  }

  function toggleMinimized(force) {
    _vizMinimized = typeof force === 'boolean' ? force : !_vizMinimized;
    const card = $('vizCard') || document.querySelector('.viz-card');
    const btn = $('btnVizMinimize');
    if (card) card.classList.toggle('viz-minimized', _vizMinimized);
    if (btn) {
      btn.classList.toggle('is-active', _vizMinimized);
      btn.setAttribute('aria-pressed', String(_vizMinimized));
      btn.setAttribute('aria-label', _vizMinimized ? 'Expand visualizations' : 'Minimize visualizations');
      btn.title = _vizMinimized ? 'Expand visualizations' : 'Minimize visualizations';
      const glyph = btn.querySelector('span[aria-hidden="true"]');
      if (glyph) glyph.textContent = _vizMinimized ? '+' : '−';
    }
    if (_vizMinimized && _vizFullscreen) _exitVizFullscreen();
    if (!_vizMinimized) {
      setTimeout(() => {
        _resizeVisibleCanvases();
        _syncPremiumViz();
        _scrollActiveTabIntoView();
      }, 80);
    }
    try {
      window.dispatchEvent(new CustomEvent('vip:vizMinimizeChanged', {
        detail: { minimized: _vizMinimized },
      }));
    } catch (_) {}
  }

  function isMinimized() {
    return _vizMinimized;
  }

  function _activateTab(tab, btn) {
    if (!tab) return;
    if (_viewMode === 'gallery') setViewMode('single');
    if (_vizMinimized) toggleMinimized(false);
    const tabs = qsa('.viz-card .tab-btn[data-tab]');
    tabs.forEach((b) => {
      const on = b === btn || b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
      b.setAttribute('tabindex', on ? '0' : '-1');
    });
    qsa('.viz-card .panel[data-viz-panel]').forEach((p) => {
      const on = p.dataset.vizPanel === tab;
      p.classList.toggle('active', on);
      p.hidden = !on;
      p.setAttribute('aria-hidden', on ? 'false' : 'true');
    });
    _onTabActivated(tab);
    _scrollActiveTabIntoView();
  }

  function _docFullscreenEl() {
    return document.fullscreenElement || document.webkitFullscreenElement || document.msFullscreenElement || null;
  }

  function _exitVizFullscreen() {
    const card = document.querySelector('.viz-card');
    const btn = $('fullscreenSpectroBtn');
    _vizFullscreen = false;
    if (card) card.classList.remove('viz-fullscreen');
    $('spectro3d-container')?.classList.remove('fullscreen');
    if (btn) {
      btn.setAttribute('aria-pressed', 'false');
      btn.title = 'Enter fullscreen';
      btn.setAttribute('aria-label', 'Enter fullscreen');
    }
    const exit = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
    if (_docFullscreenEl() && exit) {
      try { Promise.resolve(exit.call(document)).catch(() => {}); } catch (_) {}
    }
    setTimeout(() => {
      _resizeVisibleCanvases();
      _syncPremiumViz();
    }, 120);
  }

  function _enterVizFullscreen() {
    const card = document.querySelector('.viz-card');
    const target = card || $('spectro3d-container') || $('spectroCanvas');
    const btn = $('fullscreenSpectroBtn');
    if (!target) return;
    _vizFullscreen = true;
    if (card) card.classList.add('viz-fullscreen');
    $('spectro3d-container')?.classList.add('fullscreen');
    if (btn) {
      btn.setAttribute('aria-pressed', 'true');
      btn.title = 'Exit fullscreen';
      btn.setAttribute('aria-label', 'Exit fullscreen');
    }
    const req = target.requestFullscreen
      || target.webkitRequestFullscreen
      || target.msRequestFullscreen;
    if (req) {
      try {
        Promise.resolve(req.call(target)).catch(() => {});
      } catch (_) {}
    }
    setTimeout(() => {
      _resizeVisibleCanvases();
      _syncPremiumViz();
    }, 120);
  }

  function toggleFullscreen() {
    if (_vizFullscreen || _docFullscreenEl()) _exitVizFullscreen();
    else _enterVizFullscreen();
  }

  function _wireFullscreen() {
    const btn = $('fullscreenSpectroBtn');
    if (!btn || btn.dataset.vipVizWired === '1') return;
    btn.dataset.vipVizWired = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleFullscreen();
    });
    document.addEventListener('fullscreenchange', () => {
      if (!_docFullscreenEl() && _vizFullscreen) _exitVizFullscreen();
      else if (_docFullscreenEl()) {
        _vizFullscreen = true;
        document.querySelector('.viz-card')?.classList.add('viz-fullscreen');
      }
      setTimeout(() => {
        _resizeVisibleCanvases();
        _syncPremiumViz();
      }, 80);
    });
    document.addEventListener('webkitfullscreenchange', () => {
      if (!_docFullscreenEl() && _vizFullscreen) _exitVizFullscreen();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && (_vizFullscreen || _docFullscreenEl())) {
        _exitVizFullscreen();
      }
    });
  }

  function _wireTabBar() {
    const bar = $('tabBar');
    if (!bar || bar.dataset.vipVizWired === '1') return;
    bar.dataset.vipVizWired = '1';
    const tabs = qsa('.viz-card .tab-btn[data-tab]');

    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('.tab-btn[data-tab]');
      if (!btn || !bar.contains(btn)) return;
      e.preventDefault();
      e.stopPropagation();
      _activateTab(btn.dataset.tab, btn);
    });

    tabs.forEach((btn, index) => {
      btn.addEventListener('keydown', (e) => {
        let newIndex = index;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          newIndex = (index + 1) % tabs.length;
          e.preventDefault();
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          newIndex = (index - 1 + tabs.length) % tabs.length;
          e.preventDefault();
        } else if (e.key === 'Home') {
          newIndex = 0;
          e.preventDefault();
        } else if (e.key === 'End') {
          newIndex = tabs.length - 1;
          e.preventDefault();
        } else {
          return;
        }
        tabs[newIndex].focus();
        _activateTab(tabs[newIndex].dataset.tab, tabs[newIndex]);
      });
    });
  }

  function _wireGalleryToggle() {
    const btn = $('btnVizGallery');
    if (!btn || btn.dataset.vipVizWired === '1') return;
    btn.dataset.vipVizWired = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (_vizMinimized) toggleMinimized(false);
      setViewMode(_viewMode === 'gallery' ? 'single' : 'gallery');
    });
  }

  function _wireTabNav() {
    const prev = $('btnVizTabPrev');
    const next = $('btnVizTabNext');
    if (prev && prev.dataset.vipVizWired !== '1') {
      prev.dataset.vipVizWired = '1';
      prev.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        cycleTab(-1);
      });
    }
    if (next && next.dataset.vipVizWired !== '1') {
      next.dataset.vipVizWired = '1';
      next.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        cycleTab(1);
      });
    }
  }

  function _wireMinimizeToggle() {
    const btn = $('btnVizMinimize');
    if (!btn || btn.dataset.vipVizWired === '1') return;
    btn.dataset.vipVizWired = '1';
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleMinimized();
    });
    const hdr = document.querySelector('.viz-card .viz-hdr > span');
    if (hdr && !hdr.dataset.vipVizWired) {
      hdr.dataset.vipVizWired = '1';
      hdr.style.cursor = 'pointer';
      hdr.title = 'Click to expand or collapse visualizations';
      hdr.addEventListener('click', () => toggleMinimized());
    }
  }

  function wireChrome() {
    _wireGalleryToggle();
    _wireFullscreen();
    _wireTabBar();
    _wireTabNav();
    _wireMinimizeToggle();
    setTimeout(_scrollActiveTabIntoView, 120);
  }

  function _scheduleLayoutResize() {
    if (_roScheduled) return;
    _roScheduled = true;
    cancelAnimationFrame(_roRaf);
    _roRaf = requestAnimationFrame(() => {
      _roScheduled = false;
      _resizeVisibleCanvases();
      _resizePremiumContainers();
    });
  }

  function _wireResizeObserver() {
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', () => setTimeout(_scheduleLayoutResize, 180));
      return;
    }
    const ro = new ResizeObserver(() => _scheduleLayoutResize());
    const targets = [
      document.querySelector('.viz-card'),
      document.querySelector('.col-right'),
      document.getElementById('vizCardBody'),
      document.getElementById('vizTabScroll'),
      document.getElementById('spectro3d-container'),
    ].filter(Boolean);
    for (const el of targets) {
      try { ro.observe(el); } catch (_) { /* ignore */ }
    }
    const onViewportChange = () => {
      setTimeout(_scheduleLayoutResize, 180);
    };
    window.addEventListener('orientationchange', onViewportChange);
    window.addEventListener('resize', onViewportChange);
    // Electron desktop: first paint often has 0-width panels until the window shows.
    setTimeout(_scheduleLayoutResize, 50);
    setTimeout(_scheduleLayoutResize, 300);
    setTimeout(_scheduleLayoutResize, 1000);
  }

  /* ── Event wiring ─────────────────────────────────────────────────────── */
  let _staticVisualsTimer = 0;
  function _scheduleStaticVisuals() {
    if (_staticVisualsTimer) return;
    _staticVisualsTimer = setTimeout(() => {
      _staticVisualsTimer = 0;
      drawStaticVisuals();
      // Mirrors (app.js) copy these canvases; tell them the new frame exists.
      try { window.dispatchEvent(new CustomEvent('vip:staticVisualsDrawn')); } catch (_) {}
    }, 0);
  }

  function _bindEvents() {
    // Draw in a task of its own: these events fire inside the pipeline's
    // completion task, and the full-buffer scans then stacked onto it.
    // Decorative visual loops pause while Process holds the gate
    // (ProcessingGate.js dispatches vip:processingGate); resume after.
    let _gateWasRunning = false;
    window.addEventListener('vip:processingGate', (e) => {
      if (e && e.detail && e.detail.held) {
        _gateWasRunning = _running;
        if (_running) stop();
        _stopAllPremium();
      } else if (_gateWasRunning) {
        _gateWasRunning = false;
        start();
      }
    });
    window.addEventListener('vip:fileLoaded', _scheduleStaticVisuals);
    window.addEventListener('vip:processingDone', _scheduleStaticVisuals);
    window.addEventListener('vip:playStarted', () => {
      _lufsShortBuf = [];
      _lufsIntBuf = [];
      if (_loudnessMeter) _loudnessMeter.reset();
      _syntheticDiarHistory = [];
      _lastDiarSegStart = _getPlayOffset();
      start();
      _resizeVisibleCanvases();
      _syncPremiumViz();
      const an = _getAnalyser();
      if (an && global.NeonPulseViz && typeof global.NeonPulseViz.init === 'function') {
        try { global.NeonPulseViz.init(an); } catch (_) {}
      }
    });
    window.addEventListener('vip:playStopped', () => {
      stop();
      _stopAllPremium();
    });
    window.addEventListener('vip:transportTick', (e) => {
      const pos = e && e.detail && typeof e.detail.position === 'number'
        ? e.detail.position
        : _getPlayOffset();
      paintPlayheads(pos);
    });

    let polls = 0;
    const poll = setInterval(() => {
      polls++;
      const app = global._vipApp;
      if (app && (app.inputBuffer || app.origBuffer)) {
        clearInterval(poll);
        drawStaticVisuals();
      } else if (polls > 600) {
        clearInterval(poll);
      }
    }, 100);
  }

  function _init() {
    wireChrome();
    _wireResizeObserver();
    _bindEvents();
    if (global.NeonPulseViz && typeof global.NeonPulseViz.mount === 'function') {
      try { global.NeonPulseViz.mount('#neon-pulse-slot'); } catch (_) {}
    }
    setTimeout(drawStaticVisuals, 400);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _init, { once: true });
  } else {
    _init();
  }

  global.VIP_VISUALS = {
    drawStatic: drawStaticVisuals,
    paintPlayheads,
    start,
    stop,
    onTabActivated: _onTabActivated,
    activateTab: _activateTab,
    cycleTab,
    initPremium: _initPremiumTab,
    setViewMode,
    getViewMode,
    syncPremium: _syncPremiumViz,
    toggleFullscreen,
    toggleMinimized,
    isMinimized,
    wireChrome,
  };
})(typeof window !== 'undefined' ? window : this);