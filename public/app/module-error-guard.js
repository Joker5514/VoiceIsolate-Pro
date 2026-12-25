/* Extracted from public/app/index.html inline script (CSP: no inline scripts). */
'use strict';
window._vipModuleErrors = [];
window._vipReportError = function(src, err) {
  window._vipModuleErrors.push({ src: src, err: err });
  var banner = document.getElementById('vip-boot-error');
  if (!banner) return;
  banner.style.display = 'block';
  banner.innerHTML = '<b>\u26a0 VoiceIsolate Pro \u2014 Module Load Error</b>\n' +
    window._vipModuleErrors.map(function(e) {
      return '  [' + e.src + ']  ' + (e.err && e.err.message ? e.err.message : String(e.err));
    }).join('\n') +
    '\n\n<small>Open DevTools \u2192 Console for full stack trace.</small>';
};
window.addEventListener('error', function(e) {
  if (e.filename) window._vipReportError(e.filename.split('/').pop(), e.error || e.message);
});
window.addEventListener('unhandledrejection', function(e) {
  window._vipReportError('unhandledRejection', e.reason);
});
