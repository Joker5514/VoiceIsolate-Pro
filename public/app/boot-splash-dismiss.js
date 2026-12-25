/* Extracted from public/app/index.html inline script (CSP: no inline scripts). */
'use strict';
window._vipDismissBootSplash = function () {
  var s = document.getElementById('bootSplash');
  if (!s || s.dataset.dismissed === '1') return;
  s.dataset.dismissed = '1';
  s.classList.add('is-complete');
  s.style.pointerEvents = 'none';
  s.style.opacity = '0';
  s.style.display = 'none';
  s.setAttribute('aria-hidden', 'true');
};
// Safety net only — app.init() dismisses once bindEvents() completes.
setTimeout(window._vipDismissBootSplash, 3000);
