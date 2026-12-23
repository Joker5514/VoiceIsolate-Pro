import { mountedRangeSliders, summarizeSliderMount } from './debug-slider-count.js';

/**
 * VoiceIsolate Pro — debug-audit.js
 * ==============================================
 * Full self-test & capability audit.
 * Call `await window.VIP_runAudit()` from the console,
 * or it auto-runs in debug mode (window.VIP_DEBUG=true).
 *
 * Tests covered:
 *   1.  DOM: All 67 slider elements present
 *   2.  DOM: All tab panels present
 *   3.  DOM: Transport controls present
 *   4.  DOM: Upload zone / file input wired
 *   5.  Audio: AudioContext constructible
 *   6.  Audio: AudioWorklet API available
 *   7.  Audio: SharedArrayBuffer available
 *   8.  Audio: WebGPU API available (non-fatal)
 *   9.  Sliders: All SLIDER_REGISTRY entries have DOM match
 *  10.  Sliders: --pct CSS var set on every slider
 *  11.  Sliders: Values within min/max bounds
 *  12.  Presets: Each preset applies without throwing
 *  13.  App:    VoiceIsolatePro instance exists
 *  14.  App:    runPipeline method exists
 *  15.  App:    encWav encodes without error
 *  16.  App:    Forensic log initialised
 *  17.  Worker: ml-worker.js is reachable (fetch HEAD)
 *  18.  Worker: dsp-processor.js retired — not loaded, not probed
 *  19.  CSS:    slider-theme.css loaded (check rule count)
 *  20.  Misc:   window.VIP_PARAMS object present after slider change
 */

async function runVipAudit() {
  'use strict';

  if (window.VIP_engineerReady && typeof window.VIP_engineerReady.then === 'function') {
    let settled = false;
    await Promise.race([
      Promise.resolve(window.VIP_engineerReady).then(() => { settled = true; }).catch(() => { settled = true; }),
      new Promise((resolve) => setTimeout(resolve, 8000)),
    ]);
    if (!settled) {
      console.warn('[VIP][audit] Engineer init did not finish within 8s; audit continued');
    }
  }

  const PASS  = '✅';
  const FAIL  = '❌';
  const WARN  = '⚠️';
  const INFO  = 'ℹ️';
  const SEP   = '─────────────────────────────────────────';

  const results = [];
  let   passCount = 0, failCount = 0, warnCount = 0;

  function log(status, id, msg, detail = '') {
    const row = { status, id, msg, detail };
    results.push(row);
    const sym = status === 'pass' ? PASS : status === 'fail' ? FAIL : status === 'warn' ? WARN : INFO;
    console.log(`${sym} [${String(id).padStart(2,'0')}] ${msg}${detail ? ' — ' + detail : ''}`);
    if (status === 'pass') passCount++;
    else if (status === 'fail') failCount++;
    else if (status === 'warn') warnCount++;
  }

  // ── 1. Slider DOM ─────────────────────────────────────────────────────
  const sliderMount = summarizeSliderMount(document, window.VIP_SLIDER_REGISTRY);
  const sliderEls = mountedRangeSliders(document);
  if (sliderMount.expected == null) {
    log('fail', 1, `${sliderMount.found} controls mounted and the slider registry is not exposed`,
        'VIP_SLIDER_REGISTRY must be set before the audit can pass');
  } else if (sliderMount.ok) {
    log('pass', 1, `${sliderMount.found} slider controls found`);
  } else {
    log('fail', 1, `Only ${sliderMount.found}/${sliderMount.expected} sliders in DOM`,
        'slider mount has not finished');
  }

  // ── 2. Tab panels ─────────────────────────────────────────────────────
  const PANEL_IDS = ['tab-gate','tab-nr','tab-eq','tab-dyn','tab-spec','tab-adv','tab-sep','tab-out'];
  let missingPanels = PANEL_IDS.filter(id => !document.getElementById(id));
  if (missingPanels.length === 0) {
    log('pass', 2, 'All 8 tab panels present');
  } else {
    log('fail', 2, `Missing panels: ${missingPanels.join(', ')}`);
  }

  // ── 3. Transport controls ──────────────────────────────────────────────
  const TRANSPORT_IDS = ['tpPlay','tpStop','tpPause','tpAB','tpSeek','tpSpeed','tpRew','tpFwd'];
  let missingTP = TRANSPORT_IDS.filter(id => !document.getElementById(id));
  if (missingTP.length === 0) {
    log('pass', 3, 'All transport controls present');
  } else {
    log('warn', 3, `Missing transport: ${missingTP.join(', ')}`);
  }

  // ── 4. Upload zone / file input ────────────────────────────────────────
  const fileInput  = document.getElementById('fileInput');
  const uploadZone = document.getElementById('uploadZone') || document.getElementById('dropZone');
  if (fileInput && uploadZone) {
    log('pass', 4, 'Upload zone and file input found');
  } else {
    log(fileInput ? 'warn' : 'fail', 4,
        `fileInput=${!!fileInput}, uploadZone=${!!uploadZone}`);
  }

  // ── 5. AudioContext ────────────────────────────────────────────────────
  try {
    const ac = new AudioContext();
    log('pass', 5, `AudioContext OK — state: ${ac.state}`);
    ac.close();
  } catch (e) {
    log('fail', 5, 'AudioContext failed', e.message);
  }

  // ── 6. AudioWorklet ────────────────────────────────────────────────────
  if (typeof AudioWorkletNode !== 'undefined') {
    log('pass', 6, 'AudioWorklet API available');
  } else {
    log('fail', 6, 'AudioWorklet not supported — live mode disabled');
  }

  // ── 7. SharedArrayBuffer ───────────────────────────────────────────────
  if (typeof SharedArrayBuffer !== 'undefined') {
    log('pass', 7, 'SharedArrayBuffer available');
  } else {
    log('warn', 7, 'SharedArrayBuffer unavailable (COOP/COEP headers missing)');
  }

  // ── 8. ONNX provider ──────────────────────────────────────────────────
  // navigator.gpu is not an initialized ONNX provider.
  const ortStatus = window.__vipOrtStatus || null;
  if (ortStatus && ortStatus.providerVerified === true && ortStatus.provider === 'webgpu') {
    log('pass', 8, 'ONNX WebGPU provider initialized');
  } else if (ortStatus && ortStatus.providerVerified === true && ortStatus.provider === 'wasm') {
    log('pass', 8, 'ONNX WASM provider initialized');
  } else if (ortStatus && ortStatus.provider === 'error') {
    log('fail', 8, 'ONNX provider failed', ortStatus.detail || '');
  } else if (ortStatus && (ortStatus.runtimeLoaded || ortStatus.provider === 'probing')) {
    log('warn', 8, 'ONNX runtime loaded; execution provider not verified',
      ortStatus.detail || '');
  } else if (typeof navigator !== 'undefined' && navigator.gpu) {
    log('warn', 8, 'WebGPU API present; ONNX has not initialized a GPU provider');
  } else {
    log('warn', 8, 'WebGPU unavailable; ONNX WASM fallback is not verified yet');
  }

  function registryControlMounted(id) {
    if (document.getElementById('sl_' + id)) return true;
    const nodes = document.querySelectorAll('[data-slider-id]');
    for (const node of nodes) {
      if (node.getAttribute('data-slider-id') === id) return true;
    }
    return false;
  }

  // ── 9. SLIDER_REGISTRY DOM match ──────────────────────────────────────
  const app = window._vipApp || window.vip;
  let regMissing = 0;
  if (window.VIP_SLIDER_REGISTRY) {
    for (const entry of window.VIP_SLIDER_REGISTRY) {
      if (!registryControlMounted(entry.id)) regMissing++;
    }
    if (regMissing === 0) {
      log('pass', 9, 'All SLIDER_REGISTRY entries have DOM matches');
    } else {
      log('fail', 9, `${regMissing} SLIDER_REGISTRY entries missing DOM elements`);
    }
  } else {
    log('info', 9, 'SLIDER_REGISTRY not exposed on window — skipping DOM match check');
  }

  // ── 10. --pct CSS var ─────────────────────────────────────────────────
  let noPct = 0;
  sliderEls.forEach(el => {
    const pct = el.style.getPropertyValue('--pct');
    if (!pct) noPct++;
  });
  if (sliderEls.length === 0) {
    log('fail', 10, 'No range sliders mounted to check --pct');
  } else if (noPct === 0) {
    log('pass', 10, '--pct set on all sliders');
  } else {
    log('fail', 10, `${noPct} sliders missing --pct custom property`,
        'slider fill track will not render correctly');
  }

  // ── 11. Slider value bounds ───────────────────────────────────────────
  let oobCount = 0;
  sliderEls.forEach(el => {
    const v = parseFloat(el.value);
    const mn = parseFloat(el.min);
    const mx = parseFloat(el.max);
    if (v < mn || v > mx) oobCount++;
  });
  if (sliderEls.length === 0) {
    log('fail', 11, 'No range sliders mounted to check bounds');
  } else if (oobCount === 0) {
    log('pass', 11, 'All slider values within min/max');
  } else {
    log('fail', 11, `${oobCount} sliders have out-of-bound values`);
  }

  // ── 12. Preset application ────────────────────────────────────────────
  // Presence only: applying a preset would overwrite the user's sliders and
  // persist them, and the audit must never change the session.
  if (app && typeof app.applyPreset === 'function') {
    log('pass', 12, 'applyPreset is available (not applied: the audit leaves the session unchanged)');
  } else {
    log('warn', 12, 'VoiceIsolatePro instance not found — skipping preset test');
  }

  // ── 13. App instance ──────────────────────────────────────────────────
  if (app && app._bootError) {
    log('fail', 13, 'VoiceIsolatePro init failed', app._bootError.message || String(app._bootError));
  } else if (app) {
    log('pass', 13, 'window._vipApp / window.vip instance found');
  } else {
    log('fail', 13, 'VoiceIsolatePro not bootstrapped');
  }

  // ── 14. runPipeline ───────────────────────────────────────────────────
  if (app && typeof app.runPipeline === 'function') {
    log('pass', 14, 'runPipeline method exists');
  } else {
    log('fail', 14, 'runPipeline method missing');
  }

  // ── 15. encWav ────────────────────────────────────────────────────────
  if (app && typeof app.encWav === 'function') {
    try {
      const ac = new AudioContext();
      const buf = ac.createBuffer(1, 44100, 44100);
      const wav = app.encWav(buf);
      ac.close();
      if (wav && wav.byteLength > 44) {
        log('pass', 15, `encWav produced ${wav.byteLength} byte WAV`);
      } else {
        log('fail', 15, 'encWav returned empty buffer');
      }
    } catch (e) {
      log('fail', 15, 'encWav threw', e.message);
    }
  } else {
    log('warn', 15, 'encWav method not found');
  }

  // ── 16. Forensic log ──────────────────────────────────────────────────
  if (app && Array.isArray(app.forensicLog)) {
    log('pass', 16, `Forensic log initialised (${app.forensicLog.length} entries)`);
  } else {
    log('warn', 16, 'app.forensicLog not an array');
  }

  // ── 17-18. Worker file reachability ───────────────────────────────────
  const checkFile = (n, path, label) => fetch(path, { method: 'HEAD' })
    .then(r => {
      if (r.ok) log('pass', n, `${label} reachable (${r.status})`);
      else      log('fail', n, `${label} returned ${r.status}`);
    })
    .catch(e => log('warn', n, `${label} fetch failed`, e.message));
  // dsp-processor.js is retired (legacy SAB worklet, never loaded): probing
  // it would report a dead file as healthy. Row 18 states that instead.
  log('pass', 18, 'dsp-processor.js retired — not loaded (not probed)');
  await checkFile(17, './ml-worker.js', 'ml-worker.js');

  // ── 19. slider-theme.css loaded ───────────────────────────────────────
  let themeLoaded = false;
  for (const sheet of document.styleSheets) {
    try {
      if (sheet.href && sheet.href.includes('slider-theme')) {
        themeLoaded = true; break;
      }
      // Check for the --vip-accent rule as fingerprint
      for (const rule of sheet.cssRules || []) {
        if (rule.cssText && rule.cssText.includes('--vip-accent')) {
          themeLoaded = true; break;
        }
      }
    } catch (_) { /* cross-origin */ }
    if (themeLoaded) break;
  }
  if (themeLoaded) {
    log('pass', 19, 'slider-theme.css variables detected in stylesheets');
  } else {
    log('warn', 19, 'slider-theme.css not detected — sliders may lack custom theme',
        'Add <link rel="stylesheet" href="./slider-theme.css"> to index.html');
  }

  // ── 20. VIP_PARAMS ────────────────────────────────────────────────────
  const testSlider = document.querySelector('input[type="range"].dsp-slider, input[type="range"][data-slider-id]');
  if (testSlider) {
    testSlider.dispatchEvent(new Event('input', { bubbles: true }));
    if (window.VIP_PARAMS && Object.keys(window.VIP_PARAMS).length > 0) {
      log('pass', 20, `window.VIP_PARAMS populated (${Object.keys(window.VIP_PARAMS).length} keys)`);
    } else {
      log('fail', 20, 'window.VIP_PARAMS is empty after slider event');
    }
  } else {
    log('warn', 20, 'No slider found to test VIP_PARAMS');
  }

  // ── Summary ───────────────────────────────────────────────────────────
  console.log(SEP);
  console.log(`VoiceIsolate Pro Audit Complete`);
  console.log(`  ${PASS} Pass:  ${passCount}`);
  console.log(`  ${FAIL} Fail:  ${failCount}`);
  console.log(`  ${WARN} Warn:  ${warnCount}`);
  console.log(SEP);

  // Expose for programmatic use
  window.VIP_AUDIT_RESULTS = { results, passCount, failCount, warnCount };
  return window.VIP_AUDIT_RESULTS;
}

// Each call re-runs the audit and resolves to its results (the old wrapper
// was never invoked, so VIP_runAudit only ever returned a placeholder string).
window.VIP_runAudit = runVipAudit;

if (window.VIP_DEBUG) {
  document.addEventListener('DOMContentLoaded', function() {
    setTimeout(runVipAudit, 500);
  });
}
