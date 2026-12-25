/* Extracted from public/app/index.html inline script (CSP: no inline scripts). */
'use strict';
// Benign browser warning when canvas layout + ResizeObserver update in the same frame.
window.addEventListener('error', function (e) {
  if (e && e.message && String(e.message).indexOf('ResizeObserver') >= 0) {
    e.stopImmediatePropagation();
  }
});
