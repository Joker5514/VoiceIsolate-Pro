/**
 * VoiceIsolate Pro — debug-menu.js
 * Live system debug panel. Toggle with the DBG button in header or press ` (backtick).
 * Auto-refreshes every 500 ms. Console hook installs on import to capture all boot events;
 * the panel UI is only shown when toggled. Always loaded after app boot by index.html.
 */

import { summarizeSliderMount } from './debug-slider-count.js';
import { sharedSessionStatus } from '/src/core/SessionStatus.js';

const DBG_VERSION = '1.0.0';
const REFRESH_MS  = 500;
const LOG_MAX     = 200;
const DISMISS_KEY = 'vip-debug-dismissed';
const DEBUG_MODE_KEY = 'vip-debug-mode';

/* Debug tools are opt-in in production: ?debug=1 (remembered in
   localStorage; ?debug=0 clears it). Without it the DBG toggle and the
   Debug / Audit nav entry stay hidden. The backtick shortcut still opens the
   panel for engineers who know it. */
function debugModeEnabled() {
  try {
    const q = new URLSearchParams(location.search).get('debug');
    if (q === '1' || q === 'true') {
      localStorage.setItem(DEBUG_MODE_KEY, '1');
      return true;
    }
    if (q === '0' || q === 'false') {
      localStorage.removeItem(DEBUG_MODE_KEY);
      return false;
    }
    return localStorage.getItem(DEBUG_MODE_KEY) === '1';
  } catch { return false; }
}

/* A closed panel is opacity 0; inert + aria-hidden keep it out of the tab
   order and the accessibility tree too. */
function setPanelReachable(on) {
  if (!_panel) return;
  _panel.inert = !on;
  if (on) _panel.removeAttribute('aria-hidden');
  else _panel.setAttribute('aria-hidden', 'true');
}

function userDismissedDebug() {
  try { return sessionStorage.getItem(DISMISS_KEY) === '1'; } catch { return false; }
}

function rememberDebugDismissed(on) {
  try {
    if (on) sessionStorage.setItem(DISMISS_KEY, '1');
    else sessionStorage.removeItem(DISMISS_KEY);
  } catch { /* private mode */ }
}

function ortDebugLabel() {
  const snap = typeof window !== 'undefined' ? window.__vipOrtStatus : null;
  if (snap && snap.provider && snap.provider !== 'unknown') {
    if (snap.provider === 'webgpu' && snap.providerVerified !== true) {
      return ['warn', 'GPU candidate — provider not initialized'];
    }
    if (snap.provider === 'wasm') return ['warn', snap.providerVerified === true ? 'WASM fallback' : 'runtime present · provider idle'];
    if (snap.provider === 'webgpu') return ['ok', 'WebGPU active'];
    if (snap.provider === 'probing') return ['warn', 'Probing GPU…'];
    if (snap.provider === 'error') return ['err', snap.detail ? `ORT error: ${snap.detail}` : 'ORT error'];
  }
  if (typeof window.ort !== 'undefined') return ['warn', 'runtime present · provider idle'];
  return ['dim', 'not loaded'];
}

function modelDebugState(status) {
  if (status === 'cached' || status === 'shipped' || status === 'loaded') return ['ok', status];
  if (status === 'loading') return ['warn', 'loading'];
  if (status === 'missing' || status === 'error') return ['err', status];
  if (status === 'optional') return ['dim', 'optional'];
  if (status === 'pending') return ['dim', 'not loaded'];
  return ['dim', 'not reported'];
}

/* ── Internal log buffer ─────────────────────────────────────────────── */
const _log = [];
let   _logSeq = 0;

function pushLog(level, args) {
  const ts = new Date().toISOString().slice(11, 19);
  const msg = args.map(a => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ').slice(0, 200);
  _log.push({ ts, level, msg, id: ++_logSeq });
  if (_log.length > LOG_MAX) _log.shift();
}

/* Intercept console once */
(function installConsoleHook() {
  if (window._vipDbgHooked) return;
  window._vipDbgHooked = true;
  const orig = {};
  for (const lvl of ['log', 'info', 'warn', 'error']) {
    orig[lvl] = console[lvl].bind(console);
    console[lvl] = function(...args) {
      orig[lvl](...args);
      pushLog(lvl === 'error' ? 'err' : lvl === 'warn' ? 'warn' : lvl === 'info' ? 'info' : 'log', args);
    };
  }
  window.addEventListener('error', e => pushLog('err', [e.message || String(e)]));
  window.addEventListener('unhandledrejection', e => pushLog('err', ['Unhandled:', String(e.reason)]));
  window.addEventListener('vip:ingestion-debug', e => {
    const detail = e?.detail || {};
    const { stage = 'unknown', at, level, ...meta } = detail;
    const rank = level === 'error' ? 'err' : level === 'warn' ? 'warn' : level === 'info' ? 'info'
      : (stage.includes('error') || stage.includes('refused') || stage.includes('failed') ? 'err' : stage.includes('unavailable') ? 'warn' : 'info');
    pushLog(rank, ['[INGEST]', stage, JSON.stringify(meta)]);
  });
})();

/* ── HTML template ─────────────────────────────────────────────────────── */
function buildHTML() {
  return `
<div class="dbg-header" id="vip-dbg-drag">
  <span class="dbg-header-title">◉ VIP Debug Menu <span class="dbg-refresh-dot" id="dbgRefDot"></span></span>
  <span class="dbg-header-hint">v${DBG_VERSION} · \` to toggle</span>
  <button class="dbg-close" id="dbgClose" title="Close" aria-label="Close debug panel">✕</button>
</div>

<div class="dbg-body">

  <!-- SYSTEM -->
  <div class="dbg-section" id="dbg-sec-system">
    <div class="dbg-section-title" data-sec="system">
      SYSTEM <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body">
      <div class="dbg-row"><span class="dbg-label">AudioContext</span><span class="dbg-value" id="dbgACtx">—</span></div>
      <div class="dbg-row"><span class="dbg-label">crossOriginIsolated</span><span class="dbg-value" id="dbgCOI">—</span></div>
      <div class="dbg-row"><span class="dbg-label">SharedArrayBuffer</span><span class="dbg-value" id="dbgSAB">—</span></div>
      <div class="dbg-row"><span class="dbg-label">WebGPU</span><span class="dbg-value" id="dbgGPU">—</span></div>
      <div class="dbg-row"><span class="dbg-label">AudioWorklet API</span><span class="dbg-value" id="dbgWorklet">—</span></div>
      <div class="dbg-row"><span class="dbg-label">ONNX Runtime</span><span class="dbg-value" id="dbgORT">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Three.js</span><span class="dbg-value" id="dbgThree">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Memory (JS heap)</span><span class="dbg-value" id="dbgMem">—</span></div>
    </div>
  </div>

  <!-- APP -->
  <div class="dbg-section" id="dbg-sec-app">
    <div class="dbg-section-title" data-sec="app">
      APP INSTANCE <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body">
      <div class="dbg-row"><span class="dbg-label">VoiceIsolatePro</span><span class="dbg-value" id="dbgApp">—</span></div>
      <div class="dbg-row"><span class="dbg-label">runPipeline</span><span class="dbg-value" id="dbgRunPipe">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Sliders in DOM</span><span class="dbg-value" id="dbgSliders">—</span></div>
      <div class="dbg-row"><span class="dbg-label">VIP_PARAMS keys</span><span class="dbg-value" id="dbgParams">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Forensic log</span><span class="dbg-value" id="dbgForensic">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Module errors</span><span class="dbg-value" id="dbgModErr">—</span></div>
    </div>
  </div>

  <!-- PIPELINE -->
  <div class="dbg-section" id="dbg-sec-pipe">
    <div class="dbg-section-title" data-sec="pipe">
      PIPELINE <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body">
      <div class="dbg-row"><span class="dbg-label">Status</span><span class="dbg-value" id="dbgPipeStatus">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Stage</span><span class="dbg-value" id="dbgPipeStage">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Progress</span><span class="dbg-value" id="dbgPipePct">—</span></div>
      <div class="dbg-stage-bar"><div class="dbg-stage-fill" id="dbgStageFill" style="width:0%"></div></div>
      <div class="dbg-row" style="margin-top:4px"><span class="dbg-label">PipelineState</span><span class="dbg-value" id="dbgPipeState">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Orchestrator</span><span class="dbg-value" id="dbgOrch">—</span></div>
    </div>
  </div>

  <!-- MODELS -->
  <div class="dbg-section" id="dbg-sec-models">
    <div class="dbg-section-title" data-sec="models">
      MODELS <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body">
      <div class="dbg-model-grid" id="dbgModelGrid">
        <div class="dbg-model-item"><div class="dbg-model-dot dim"></div><span class="dbg-model-name">Loading…</span></div>
      </div>
    </div>
  </div>

  <!-- WORKERS -->
  <div class="dbg-section" id="dbg-sec-workers">
    <div class="dbg-section-title" data-sec="workers">
      WORKERS <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body">
      <div class="dbg-row"><span class="dbg-label">ml-worker.js</span><span class="dbg-value" id="dbgWkML">—</span></div>
      <div class="dbg-row"><span class="dbg-label">vip-gate ★</span><span class="dbg-value" id="dbgWkGate">—</span></div>
      <div class="dbg-row"><span class="dbg-label">vip-deesser ★</span><span class="dbg-value" id="dbgWkDeess">—</span></div>
      <div class="dbg-row"><span class="dbg-label">Live-Mix bridge</span><span class="dbg-value" id="dbgWkBridge">—</span></div>
      <div class="dbg-row"><span class="dbg-label">dsp-processor (retired)</span><span class="dbg-value" id="dbgWkDSP">not loaded</span></div>
      <div class="dbg-row" style="padding-top:2px"><span class="dbg-label" style="font-size:9px;color:rgba(176,184,200,0.68)">★ = playback AudioWorklet (Gate + DeEsser)</span><span></span></div>
    </div>
  </div>

  <!-- PERFORMANCE -->
  <div class="dbg-section" id="dbg-sec-perf">
    <div class="dbg-section-title" data-sec="perf">
      PERFORMANCE <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body">
      <div class="dbg-row"><span class="dbg-label">Refresh interval</span><span class="dbg-value" id="dbgInterval">${REFRESH_MS}ms</span></div>
      <div class="dbg-row"><span class="dbg-label">Uptime</span><span class="dbg-value" id="dbgUptime">—</span></div>
      <div class="dbg-row"><span class="dbg-label">DOM nodes</span><span class="dbg-value" id="dbgDomNodes">—</span></div>
      <div class="dbg-row"><span class="dbg-label">StyleSheets</span><span class="dbg-value" id="dbgSheets">—</span></div>
      <div class="dbg-sparkline" id="dbgSparkline">
        ${Array.from({length: 20}, () => '<div class="dbg-spark-bar" style="height:4px"></div>').join('')}
      </div>
    </div>
  </div>

  <!-- EVENT LOG -->
  <div class="dbg-section" id="dbg-sec-log">
    <div class="dbg-section-title" data-sec="log">
      LIVE EVENT LOG <span class="dbg-section-chevron">▾</span>
    </div>
    <div class="dbg-section-body" style="padding:6px">
      <div class="dbg-log" id="dbgLog"></div>
    </div>
  </div>

</div>

<div class="dbg-footer">
  <button class="dbg-btn dbg-btn-green" id="dbgRunAudit">▶ Run Audit</button>
  <!-- E2 — persistent audit score. The score used to live only in an 8s
       toast + the button title; it now stays here after a run. -->
  <span class="dbg-audit-score" id="dbgAuditScore" aria-live="polite"></span>
  <button class="dbg-btn dbg-btn-blue"  id="dbgCopyLog">⎘ Copy Log</button>
  <button class="dbg-btn dbg-btn-blue"  id="dbgExport">↓ Export</button>
  <span class="dbg-spacer"></span>
  <button class="dbg-btn dbg-btn-red"   id="dbgClearLog">✕ Clear</button>
</div>

<div class="dbg-toast" id="dbgToast"></div>
<div class="dbg-resize" id="dbgResize"></div>
`;
}

/* ── DOM references (populated after injection) ──────────────────────── */
let _panel = null;
let _btn   = null;
let _timer = null;
let _refreshCount = 0;
let _open  = false;
let _startTime = Date.now();
let _perfHistory = Array(20).fill(0);
let _lastLogId = 0;
let _workerStatus = { ml: null };
// E2 — last audit run's score ({ score, at } or null). Persisted in the
// footer chip, the debug Export report, and the Audit Log download.
let _lastAuditScore = null;

/* ── Utility helpers ──────────────────────────────────────────────────── */
function badge(state, text) {
  return `<span class="dbg-badge ${state}">${text}</span>`;
}
function cls(el, state, text) {
  if (!el) return;
  el.className = `dbg-value ${state}`;
  el.innerHTML = text;
}
function escHtml(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function fmtBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
  return (b / 1048576).toFixed(1) + ' MB';
}
let _toastTimer = null;
function showToast(msg, ms = 1800) {
  const t = document.getElementById('dbgToast');
  if (!t) return;
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

/* ── Worker reachability (one-shot at open) ──────────────────────────── */
function checkWorker(path, key) {
  fetch(path, { method: 'HEAD' })
    .then(r => { _workerStatus[key] = r.ok ? 'ok' : 'err'; })
    .catch(() => { _workerStatus[key] = 'err'; });
}

/* ── Refresh cycle ─────────────────────────────────────────────────────── */
function refresh() {
  if (!_open || !_panel) return;

  const dot = document.getElementById('dbgRefDot');
  if (dot) { dot.classList.add('flash'); setTimeout(() => dot.classList.remove('flash'), 100); }

  /* ── System ── */
  const app = window._vipApp || window.vip;

  // AudioContext
  const acState = app && app._audioCtx ? app._audioCtx.state
    : (window._vipAudioCtx ? window._vipAudioCtx.state : null);
  const acEl = document.getElementById('dbgACtx');
  if (acState === 'running')   cls(acEl, 'ok',  badge('ok',  'running'));
  else if (acState === 'suspended') cls(acEl, 'warn', badge('warn', 'suspended'));
  else if (acState === 'closed')    cls(acEl, 'err',  badge('err',  'closed'));
  else                              cls(acEl, 'dim',  badge('dim',  'none'));

  // crossOriginIsolated
  const coi = window.crossOriginIsolated;
  cls(document.getElementById('dbgCOI'), coi ? 'ok' : 'err', badge(coi ? 'ok' : 'err', String(coi)));

  // SharedArrayBuffer
  const sab = typeof SharedArrayBuffer !== 'undefined';
  cls(document.getElementById('dbgSAB'), sab ? 'ok' : 'err', badge(sab ? 'ok' : 'err', sab ? 'available' : 'missing'));

  // WebGPU
  const gpu = !!navigator.gpu;
  cls(document.getElementById('dbgGPU'), gpu ? 'ok' : 'warn', badge(gpu ? 'ok' : 'warn', gpu ? 'available' : 'WASM only'));

  // AudioWorklet
  const aw = typeof AudioWorkletNode !== 'undefined';
  cls(document.getElementById('dbgWorklet'), aw ? 'ok' : 'err', badge(aw ? 'ok' : 'err', aw ? 'available' : 'missing'));

  const [ortCls, ortText] = ortDebugLabel();
  cls(document.getElementById('dbgORT'), ortCls, badge(ortCls, ortText));

  // Three.js
  const three = typeof THREE !== 'undefined' || typeof window.THREE !== 'undefined';
  cls(document.getElementById('dbgThree'), three ? 'ok' : 'warn', badge(three ? 'ok' : 'warn', three ? 'loaded' : 'not yet'));

  // Memory
  const memEl = document.getElementById('dbgMem');
  if (performance.memory) {
    const used = performance.memory.usedJSHeapSize;
    const total = performance.memory.totalJSHeapSize;
    const pct = Math.round(used / total * 100);
    cls(memEl, pct > 85 ? 'err' : pct > 65 ? 'warn' : 'ok',
      `${fmtBytes(used)} / ${fmtBytes(total)} (${pct}%)`);
    _perfHistory.push(pct);
    _perfHistory.shift();
  } else {
    cls(memEl, 'dim', 'n/a');
  }

  /* ── App ── */
  cls(document.getElementById('dbgApp'), app ? 'ok' : 'err', badge(app ? 'ok' : 'err', app ? 'live' : 'missing'));
  cls(document.getElementById('dbgRunPipe'), app && typeof app.runPipeline === 'function' ? 'ok' : 'err',
    badge(app && typeof app.runPipeline === 'function' ? 'ok' : 'err', app && typeof app.runPipeline === 'function' ? 'ok' : 'missing'));

  const sliderMount = summarizeSliderMount(document, window.VIP_SLIDER_REGISTRY);
  const sliderLabel = `${sliderMount.found} / ${sliderMount.expected == null ? '—' : sliderMount.expected}`;
  cls(document.getElementById('dbgSliders'), sliderMount.ok ? 'ok' : sliderMount.found > 0 ? 'warn' : 'err', sliderLabel);

  const params = window.VIP_PARAMS ? Object.keys(window.VIP_PARAMS).length : 0;
  cls(document.getElementById('dbgParams'), params > 0 ? 'ok' : 'warn', String(params));

  const flog = app && Array.isArray(app.forensicLog) ? app.forensicLog.length : null;
  cls(document.getElementById('dbgForensic'), flog !== null ? 'ok' : 'dim',
    flog !== null ? `${flog} entries` : 'n/a');

  const modErr = (window._vipModuleErrors || []).length;
  cls(document.getElementById('dbgModErr'), modErr === 0 ? 'ok' : 'err',
    modErr === 0 ? 'none' : badge('err', String(modErr) + ' errors'));

  /* ── Pipeline ── */
  const stageEl  = document.getElementById('pipeStage');
  const pctEl    = document.getElementById('pipePercent');
  const detailEl = document.getElementById('pipeDetail');
  const badgeEl  = document.getElementById('vip-proc-badge');

  const stage = stageEl ? stageEl.textContent : '—';
  const pct   = pctEl   ? pctEl.textContent   : '—';
  const detail = detailEl ? detailEl.textContent : '—';
  const session = sharedSessionStatus(
    document.getElementById('hStatus')?.textContent || badgeEl?.dataset?.state,
  );
  const pipeStateCls = {
    IDLE: 'dim',
    LOADING: 'warn',
    READY: 'ok',
    PROCESSING: 'warn',
    DONE: 'ok',
    ERROR: 'err',
  }[session] || 'dim';
  cls(document.getElementById('dbgPipeStatus'), pipeStateCls, badge(pipeStateCls, session));
  cls(document.getElementById('dbgPipeStage'), 'ok', stage + ' · ' + detail.slice(0, 30));
  cls(document.getElementById('dbgPipePct'), 'ok', pct);

  const pctNum = parseFloat(pct) || 0;
  const fill = document.getElementById('dbgStageFill');
  if (fill) fill.style.width = pctNum + '%';

  const ps = window._vipPipelineState || window.VIP_PIPELINE_STATE;
  cls(document.getElementById('dbgPipeState'), ps ? 'ok' : 'dim', badge(ps ? 'ok' : 'dim', ps ? 'live' : 'none'));

  const orch = window._vipOrchestrator || window.VIP_ORCHESTRATOR;
  cls(document.getElementById('dbgOrch'), orch ? 'ok' : 'dim', badge(orch ? 'ok' : 'dim', orch ? 'live' : 'none'));

  /* ── Models ── */
  const grid = document.getElementById('dbgModelGrid');
  if (grid) {
    const modelNames = [
      ['silero_vad', 'Silero VAD'],
      ['vad_int8', 'VAD int8'],
      ['rnnoise', 'RNNoise'],
      ['bsrnn', 'BSRNN'],
      ['demucs', 'Demucs v4'],
    ];
    const cache = window.VIP_MODEL_STATUS || window._vipModelCache || {};
    grid.innerHTML = modelNames.map(([key, label]) => {
      const [dotCls, text] = modelDebugState(cache[key]);
      return `<div class="dbg-model-item">
        <div class="dbg-model-dot ${dotCls}"></div>
        <span class="dbg-model-name" title="${label}: ${text}">${label} · ${text}</span>
      </div>`;
    }).join('');
  }

  /* ── Workers / playback worklets ── */
  const wml  = _workerStatus.ml;
  const wSt  = (s) => s === 'ok' ? 'ok' : s === null ? 'dim' : 'err';
  const wLbl = (s) => badge(wSt(s), s || 'checking…');
  cls(document.getElementById('dbgWkML'), wSt(wml), wLbl(wml));
  // dsp-processor.js is retired (legacy SAB worklet, never addModule-loaded).
  // Do not health-probe it: a 200 only proves the file is shipped, and
  // reporting it 'ok' implied a live path that does not exist.
  cls(document.getElementById('dbgWkDSP'), 'dim', badge('dim', 'retired · not loaded'));

  const bridge = app?._bridge;
  const wk = bridge?.getWorkletStatus?.() || bridge?.mixer?.getWorkletStatus?.() || {};
  const wkSt = (state) => {
    if (state === 'loaded') return ['ok', badge('ok', 'loaded')];
    if (state === 'pending') return ['warn', badge('warn', 'loading')];
    if (state === 'bypassed') return ['warn', badge('warn', 'bypassed')];
    if (state === 'failed') return ['err', badge('err', 'failed')];
    return ['dim', badge('dim', '—')];
  };
  const [gateCls, gateLbl] = wkSt(wk.gate?.state);
  const [deCls, deLbl] = wkSt(wk.deEsser?.state);
  cls(document.getElementById('dbgWkGate'), gateCls, gateLbl);
  cls(document.getElementById('dbgWkDeess'), deCls, deLbl);
  // Same word as the header. A bridge that has not been asked to load
  // shares the session word instead of a separate startup label.
  cls(document.getElementById('dbgWkBridge'), pipeStateCls, badge(pipeStateCls, session));

  /* ── Performance ── */
  _refreshCount++;
  const uptime = Math.floor((Date.now() - _startTime) / 1000);
  const hh = String(Math.floor(uptime / 3600)).padStart(2,'0');
  const mm = String(Math.floor((uptime % 3600) / 60)).padStart(2,'0');
  const ss = String(uptime % 60).padStart(2,'0');
  cls(document.getElementById('dbgUptime'), 'ok', `${hh}:${mm}:${ss}`);
  if (_refreshCount % 10 === 1) {
    cls(document.getElementById('dbgDomNodes'), 'ok', String(document.querySelectorAll('*').length));
  }
  cls(document.getElementById('dbgSheets'), 'ok', String(document.styleSheets.length));

  // Sparkline
  const sparks = document.querySelectorAll('#dbgSparkline .dbg-spark-bar');
  const maxH = 24;
  sparks.forEach((bar, i) => {
    const v = _perfHistory[i] || 0;
    bar.style.height = Math.max(2, Math.round(v / 100 * maxH)) + 'px';
    bar.style.background = v > 85 ? 'rgba(255,68,68,0.6)' : v > 65 ? 'rgba(245,158,11,0.5)' : 'rgba(0,255,180,0.25)';
  });

  /* ── Event log (incremental) ── */
  const logEl = document.getElementById('dbgLog');
  if (logEl) {
    const newEntries = _log.filter(e => e.id > _lastLogId);
    if (newEntries.length) {
      _lastLogId = newEntries[newEntries.length - 1].id;
      const frag = document.createDocumentFragment();
      for (const e of newEntries) {
        const div = document.createElement('div');
        div.className = 'dbg-log-entry';
        div.innerHTML = `<span class="dbg-log-ts">${e.ts}</span><span class="dbg-log-tag ${e.level}">${e.level.toUpperCase()}</span><span class="dbg-log-msg" title="${escHtml(e.msg)}">${escHtml(e.msg)}</span>`;
        frag.appendChild(div);
      }
      logEl.appendChild(frag);
      logEl.scrollTop = logEl.scrollHeight;
    }
  }
}

/* ── Open / Close ──────────────────────────────────────────────────────── */
function setToggleExpanded(on) {
  if (!_btn) return;
  _btn.classList.toggle('active', on);
  _btn.setAttribute('aria-expanded', on ? 'true' : 'false');
}

function placeDebugPanel() {
  if (!_panel) return;
  const header = document.querySelector('.v3-header') || document.querySelector('.hdr');
  const bottom = header ? Math.ceil(header.getBoundingClientRect().bottom) : 52;
  const top = Math.max(8, bottom + 8);
  const dock = window.matchMedia('(max-width: 640px)').matches ? 72 + 64 : 72;
  _panel.style.top = `${top}px`;
  _panel.style.maxHeight = `calc(100dvh - ${top}px - ${dock}px)`;
}

/* E1 — the open panel covers the rack column in the workstation shell.
   Reserve its width on the grid (see debug-menu.css) while it is open. */
function syncDebugOpenClass() {
  if (typeof document !== 'undefined' && document.body) {
    document.body.classList.toggle('vip-debug-open', _open);
  }
}

function openPanel(reason) {
  if (reason !== 'user' && userDismissedDebug()) return;
  if (!_panel || _open) return;
  rememberDebugDismissed(false);
  _open = true;
  syncDebugOpenClass();
  placeDebugPanel();
  _panel.classList.remove('hidden');
  setPanelReachable(true);
  setToggleExpanded(true);
  _lastLogId = _log.length > 0 ? _log[_log.length - 1].id - 1 : 0;
  checkWorker('./ml-worker.js', 'ml');
  refresh();
  _timer = setInterval(refresh, REFRESH_MS);
}

function closePanel() {
  rememberDebugDismissed(true);
  _open = false;
  syncDebugOpenClass();
  if (_panel) _panel.classList.add('hidden');
  setPanelReachable(false);
  setToggleExpanded(false);
  clearInterval(_timer);
}

function togglePanel() {
  if (_open) closePanel(); else openPanel('user');
}

/* ── Section collapse ──────────────────────────────────────────────────── */
function initCollapse() {
  document.querySelectorAll('.dbg-section-title').forEach(title => {
    title.addEventListener('click', () => {
      const sec = title.closest('.dbg-section');
      if (sec) sec.classList.toggle('collapsed');
    });
  });
}

/* ── Drag to reposition ────────────────────────────────────────────────── */
function initDrag(panel) {
  const handle = document.getElementById('vip-dbg-drag');
  if (!handle) return;
  let ox = 0, oy = 0, startX = 0, startY = 0, dragging = false;
  handle.addEventListener('mousedown', e => {
    if (e.target.closest && e.target.closest('#dbgClose')) return;
    dragging = true;
    const rect = panel.getBoundingClientRect();
    ox = rect.left; oy = rect.top;
    startX = e.clientX; startY = e.clientY;
    panel.style.transition = 'none';
    e.preventDefault();
  });
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX, dy = e.clientY - startY;
    const nx = ox + dx, ny = oy + dy;
    panel.style.right  = 'auto';
    panel.style.bottom = 'auto';
    panel.style.left   = Math.max(0, Math.min(nx, window.innerWidth  - panel.offsetWidth))  + 'px';
    panel.style.top    = Math.max(0, Math.min(ny, window.innerHeight - panel.offsetHeight)) + 'px';
  });
  document.addEventListener('mouseup', () => {
    dragging = false;
    panel.style.transition = '';
  });
}

/* ── Resize handle ─────────────────────────────────────────────────────── */
function initResize(panel) {
  const handle = document.getElementById('dbgResize');
  if (!handle) return;
  let dragging = false, startY = 0, startH = 0;
  handle.addEventListener('mousedown', e => {
    dragging = true; startY = e.clientY; startH = panel.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    e.preventDefault();
  });
  document.addEventListener('mousemove', e => {
    if (!dragging) return;
    const newH = Math.max(200, Math.min(startH + (e.clientY - startY), window.innerHeight - 80));
    panel.style.maxHeight = newH + 'px';
  });
  document.addEventListener('mouseup', () => {
    dragging = false;
    document.body.style.cursor = '';
  });
}

/* ── Footer buttons ──────────────────────────────────────────────────────── */
function initButtons() {
  const closeBtn = document.getElementById('dbgClose');
  closeBtn.addEventListener('pointerdown', (e) => { e.stopPropagation(); });
  closeBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    closePanel();
  });

  document.getElementById('dbgRunAudit').addEventListener('click', async () => {
    if (typeof window.VIP_runAudit === 'function') {
      // The audit is async; show its score (e.g. "Audit 20/20 pass"), not
      // "check console" before it has even finished.
      showToast('Audit running…', 30000);
      try {
        const r = await window.VIP_runAudit();
        const total = Array.isArray(r?.results) ? r.results.length
          : (r?.passCount || 0) + (r?.failCount || 0) + (r?.warnCount || 0);
        const score = `Audit ${r?.passCount ?? 0}/${total} pass · ${r?.failCount ?? 0} fail · ${r?.warnCount ?? 0} warn`;
        // E2 — persist the score in the footer (it used to live only in
        // an 8s toast + this button's title) and expose it for the logs.
        // Fix 4: normalized result object — status, score, time, error —
        // so success and failure have the same shape everywhere the
        // score is read (footer chip, Export report).
        _lastAuditScore = { status: 'passed', score, at: new Date().toISOString() };
        const scoreEl = document.getElementById('dbgAuditScore');
        if (scoreEl) scoreEl.textContent = score;
        document.getElementById('dbgRunAudit').title = score;
        showToast(score, 8000);
      } catch (err) {
        const msg = `Audit failed: ${err?.message || err}`;
        _lastAuditScore = { status: 'failed', score: null, at: new Date().toISOString(), error: 'Audit failed' };
        const scoreEl = document.getElementById('dbgAuditScore');
        if (scoreEl) scoreEl.textContent = 'Audit failed';
        showToast(msg, 8000);
      }
    } else {
      showToast('VIP_runAudit not available');
    }
  });

  document.getElementById('dbgCopyLog').addEventListener('click', () => {
    const text = _log.map(e => `[${e.ts}] ${e.level.toUpperCase()} ${e.msg}`).join('\n');
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(text).then(() => showToast('Log copied!')).catch(() => showToast('Copy failed'));
    } else {
      showToast('Clipboard unavailable');
    }
  });

  document.getElementById('dbgExport').addEventListener('click', () => {
    const app = window._vipApp || window.vip;
    const report = {
      timestamp:  new Date().toISOString(),
      version:    'VoiceIsolate Pro ' + DBG_VERSION,
      // E2 — last audit run's score, so the downloaded log carries it.
      audit:      _lastAuditScore,
      system: {
        crossOriginIsolated: window.crossOriginIsolated,
        sharedArrayBuffer:   typeof SharedArrayBuffer !== 'undefined',
        webGPU:              !!navigator.gpu,
        audioWorklet:        typeof AudioWorkletNode !== 'undefined',
        ort:                 typeof window.ort !== 'undefined',
        three:               typeof THREE !== 'undefined',
        memory:              performance.memory ? {
          used:  performance.memory.usedJSHeapSize,
          total: performance.memory.totalJSHeapSize,
        } : null,
      },
      app: {
        present:  !!app,
        sliders:  summarizeSliderMount(document, window.VIP_SLIDER_REGISTRY),
        params:   window.VIP_PARAMS ? Object.keys(window.VIP_PARAMS).length : 0,
        forensic: app && Array.isArray(app.forensicLog) ? app.forensicLog.length : null,
      },
      moduleErrors: (Array.isArray(window._vipModuleErrors) ? window._vipModuleErrors : []).filter(Boolean).map(e => ({
        src: e.src,
        err: e.err instanceof Error ? { message: e.err.message, stack: e.err.stack } : String(e.err),
      })),
      log: _log.slice(-100),
    };
    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url;
    a.download = `vip-debug-${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast('Debug report exported');
  });

  document.getElementById('dbgClearLog').addEventListener('click', () => {
    _log.length = 0;
    _lastLogId  = 0;
    const logEl = document.getElementById('dbgLog');
    if (logEl) logEl.innerHTML = '';
    showToast('Log cleared');
  });
}

/* ── Mount into DOM ──────────────────────────────────────────────────────── */
function mount() {
  if (document.getElementById('vip-debug-panel')) return; // already mounted

  // Panel
  _panel = document.createElement('div');
  _panel.id = 'vip-debug-panel';
  _panel.setAttribute('role', 'dialog');
  _panel.setAttribute('aria-label', 'VIP Live Debug Panel');
  _panel.innerHTML = buildHTML();
  _panel.classList.add('hidden');
  document.body.appendChild(_panel);
  setPanelReachable(false);
  if (debugModeEnabled()) document.body.classList.add('vip-debug-mode');

  // Toggle button in the page toolbar. Appended so it trails the
  // page's own actions instead of shoving them aside.
  const hdrActions = document.querySelector('.hdr-actions') || document.querySelector('.v3-header__links') || document.querySelector('.hdr') || document.querySelector('.v3-header');
  if (hdrActions) {
    _btn = document.createElement('button');
    _btn.id = 'vip-debug-toggle';
    _btn.type = 'button';
    _btn.className = 'vip-tool-btn';
    _btn.setAttribute('aria-label', 'Toggle live debug menu');
    _btn.setAttribute('aria-expanded', 'false');
    _btn.setAttribute('aria-controls', 'vip-debug-panel');
    _btn.setAttribute('title', 'Live Debug Menu (` key)');
    _btn.innerHTML = '<span class="dbg-dot" aria-hidden="true"></span><span class="vip-tool-label">DBG</span>';
    _btn.addEventListener('click', togglePanel);
    hdrActions.appendChild(_btn);
    if (document.querySelector('.v3-header__links')) _btn.classList.add('vip-debug-toggle--landing');
    else _btn.classList.add('vip-debug-toggle--engineer');
  }

  // E4 — the Audit entry in the Engineer nav opens the panel. The nav's
  // own handler still sets the active class; this only prevents the
  // anchor jump and opens the panel instead.
  const auditNav = document.querySelector('[data-nav="audit"]');
  if (auditNav) {
    auditNav.addEventListener('click', (e) => {
      e.preventDefault();
      openPanel('user');
    });
  }

  // Keyboard shortcut: backtick
  document.addEventListener('keydown', e => {
    if (e.key === '`' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const active = document.activeElement;
      const isEditable = active && (
        active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' || active.isContentEditable
      );
      if (!isEditable) {
        togglePanel();
        e.preventDefault();
      }
    }
  });

  initCollapse();
  initDrag(_panel);
  initResize(_panel);
  initButtons();
  placeDebugPanel();
  window.addEventListener('resize', () => { if (_open) placeDebugPanel(); });
}

/* ── Bootstrap ─────────────────────────────────────────────────────────── */
function init() {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
}

function enforceDebugDismissed() {
  if (!userDismissedDebug() || !_panel) return;
  _open = false;
  syncDebugOpenClass();
  _panel.classList.add('hidden');
  setPanelReachable(false);
  setToggleExpanded(false);
  clearInterval(_timer);
}

window.addEventListener('vip:fileLoaded', enforceDebugDismissed);
window.addEventListener('vip:processingDone', enforceDebugDismissed);

init();

// Expose for DevTools. open() is an explicit user action.
window.VIP_DEBUG_MENU = { toggle: togglePanel, open: () => openPanel('user'), close: closePanel, log: _log, getLastAuditScore: () => _lastAuditScore };
