/* Extracted from public/app/index.html inline module (CSP: no inline scripts).
   Relative dynamic imports resolve against this file, which sits beside
   index.html, so they resolve exactly as they did from the document. */
// Inline onclick removed for CSP script-src-attr 'none': same
// preventDefault on the visualizer action bar, wired here instead.
document.querySelector('.viz-actions')?.addEventListener('click', (event) => event.preventDefault());

// Offline Engineer pipeline runs through app.js (32-stage Deca-Pass + WhisperHunter).
// JobController first so overlay cancel / AbortSignal is available immediately.
await import('/src/pipeline/JobController.js').catch(err => {
  console.warn('[VIP] JobController not loaded:', err);
});
const _parallel = [
  './processing-overlay.js',
  './session-persist.js',
];
await Promise.allSettled(_parallel.map(src =>
  import(src).catch(err => {
    console.error('[VIP] Failed to load module:', src, err);
    if (typeof window._vipReportError === 'function') window._vipReportError(src, err);
  })
));
await import('./app.js').catch(err => {
  console.error('[VIP] Failed to load module: ./app.js', err);
  if (typeof window._vipReportError === 'function') window._vipReportError('./app.js', err);
});
import('/src/diagnostics/LiveDiagnostics.js').then((mod) => {
  mod.mountLiveDiagnostics('engineer');
  mod.vipLog('info', 'engineer.boot', { page: 'engineer' });
}).catch((err) => {
  console.warn('[VIP] live diagnostics unavailable:', err?.message || err);
});
// Full-audio analysis workspace (timeline / audition / recommendations)
await import('./lib/analysis-workspace.js').catch(err => {
  console.error('[VIP] Failed to load module: ./lib/analysis-workspace.js', err);
  if (typeof window._vipReportError === 'function') window._vipReportError('./lib/analysis-workspace.js', err);
});
await import('./vip-boot.js').catch(err => {
  console.error('[VIP] Failed to load module: ./vip-boot.js', err);
  if (typeof window._vipReportError === 'function') window._vipReportError('./vip-boot.js', err);
});
// Studio console layout (reparents existing IDs; load after workspace for analysis hooks)
import('./engineer-console.js').catch(err => {
  console.warn('[VIP] engineer-console.js not loaded (non-fatal):', err);
});
import('./vip-enhancements.js').catch(err => {
  console.error('[VIP] Failed to load module: ./vip-enhancements.js', err);
  if (typeof window._vipReportError === 'function') window._vipReportError('./vip-enhancements.js', err);
});
/* vip-fixes.js — transport, A/B, slider search, speed buttons, accordions */
import('./vip-fixes.js').catch(err => {
  console.error('[VIP] Failed to load module: ./vip-fixes.js', err);
  if (typeof window._vipReportError === 'function') window._vipReportError('./vip-fixes.js', err);
});
/* Tick marks + snap wiring. The idempotent initializer observes rows that
   finish mounting after boot, so every canonical DspSlider gets attached. */
await import('./slider-ticks.js').then(({ initSliderTicks }) => {
  initSliderTicks();
}).catch(err => {
  console.warn('[VIP] slider-ticks.js not loaded (non-fatal):', err);
});
/* debug-menu.js — live system debug panel (` key to toggle) */
import('./debug-menu.js').catch(err => {
  console.warn('[VIP] debug-menu.js not loaded:', err);
});
/* debug-audit.js — exposes window.VIP_runAudit() for the RUN AUDIT button */
import('./debug-audit.js').catch(err => {
  console.warn('[VIP] debug-audit.js not loaded:', err);
});
/* premium-workspace.js — unified signal-first UX (Issue #820) */
import('./premium-workspace.js').catch(err => {
  console.warn('[VIP] premium-workspace.js not loaded:', err);
});
/* signal-canvas-integration.js — Issue #820: bridges SESSION_IMPORTED etc to MLWorker/PlaybackMixer */
import('./lib/signal-canvas-integration.js').catch(err => {
  console.warn('[VIP] signal-canvas-integration.js not loaded:', err);
});
