/**
 * Desktop auto-update banner (Layer 4).
 *
 * Uses the preload bridge only. Hidden in the browser. Never downloads unless
 * the user asks, matching electron-updater autoDownload=false in main.cjs.
 */
'use strict';

const STYLE_ID = 'vip-desktop-update-style';
const BANNER_SELECTOR = '[data-vip-update-banner="1"]';
// One banner per document: Landing and Engineer (or a double mount) must
// not stack banners or duplicate status listeners.
const mountedByDocument = new WeakMap();

function desktopApi() {
  const api = globalThis.vipDesktop;
  if (!api || typeof api.checkForUpdates !== 'function') return null;
  return api;
}

function ensureStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const host = doc.head || doc.body;
  if (!host) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
    .vip-update-banner{position:fixed;right:12px;bottom:12px;z-index:40;max-width:min(420px,calc(100vw - 24px));
      background:var(--surface-panel,#141114);color:var(--text,#f4f7fa);border:1px solid var(--border,#3a3336);
      border-radius:12px;padding:12px 14px;box-shadow:0 8px 24px rgba(0,0,0,.35);font:500 13px/1.45 var(--font-ui,sans-serif)}
    .vip-update-banner[hidden]{display:none !important}
    .vip-update-banner p{margin:0 0 8px}
    .vip-update-actions{display:flex;flex-wrap:wrap;gap:8px}
    .vip-update-actions button{min-height:36px}
  `;
  host.appendChild(style);
}

/**
 * @param {{ document?: Document }} [opts]
 * @returns {{ unmount: () => void } | null}
 */
export function mountDesktopUpdateBanner(opts = {}) {
  const api = desktopApi();
  if (!api) return null;
  const doc = opts.document || globalThis.document;
  if (!doc?.body) return null;
  const existing = mountedByDocument.get(doc);
  if (existing) return existing;
  // A banner from another copy of this module already owns the document.
  if (doc.querySelector(BANNER_SELECTOR)) return null;
  ensureStyle(doc);

  const banner = doc.createElement('aside');
  banner.className = 'vip-update-banner';
  banner.dataset.vipUpdateBanner = '1';
  banner.hidden = true;
  banner.setAttribute('role', 'status');
  banner.setAttribute('aria-live', 'polite');
  const text = doc.createElement('p');
  const actions = doc.createElement('div');
  actions.className = 'vip-update-actions';
  const checkBtn = doc.createElement('button');
  checkBtn.type = 'button';
  checkBtn.textContent = 'Check for updates';
  const downloadBtn = doc.createElement('button');
  downloadBtn.type = 'button';
  downloadBtn.textContent = 'Download update';
  downloadBtn.hidden = true;
  const installBtn = doc.createElement('button');
  installBtn.type = 'button';
  installBtn.textContent = 'Restart to install';
  installBtn.hidden = true;
  actions.append(checkBtn, downloadBtn, installBtn);
  banner.append(text, actions);
  doc.body.appendChild(banner);

  let active = true;
  const paint = (status) => {
    if (!active) return;
    const state = status?.state || 'idle';
    banner.hidden = false;
    downloadBtn.hidden = state !== 'available' || typeof api.downloadUpdate !== 'function';
    installBtn.hidden = state !== 'downloaded' || typeof api.installUpdate !== 'function';
    if (state === 'checking') text.textContent = 'Checking for a desktop update…';
    else if (state === 'available') text.textContent = `Desktop update ${status.version || ''} is available. Download stays on this machine.`.trim();
    else if (state === 'not-available') text.textContent = 'This desktop build is current for the published update feed.';
    else if (state === 'downloading') text.textContent = `Downloading update${Number.isFinite(status.percent) ? ` (${Math.round(status.percent)}%)` : ''}…`;
    else if (state === 'downloaded') text.textContent = `Update ${status.version || ''} downloaded. Restart to install.`.trim();
    else if (state === 'error') text.textContent = `Update check failed: ${status.message || 'unknown error'}`;
    else text.textContent = 'Desktop updates use the published GitHub release feed.';
  };

  let checkInFlight = false;
  checkBtn.addEventListener('click', async () => {
    if (checkInFlight) return;
    checkInFlight = true;
    checkBtn.disabled = true;
    paint({ state: 'checking' });
    try {
      const result = await api.checkForUpdates();
      if (!result?.ok) paint({ state: 'error', message: result?.reason || 'check refused' });
    } catch (err) {
      paint({ state: 'error', message: err?.message || String(err) });
    } finally {
      checkInFlight = false;
      checkBtn.disabled = false;
    }
  });
  downloadBtn.addEventListener('click', async () => {
    if (typeof api.downloadUpdate !== 'function') return;
    try {
      const result = await api.downloadUpdate();
      if (!result?.ok) paint({ state: 'error', message: result?.reason || 'download refused' });
    } catch (err) {
      paint({ state: 'error', message: err?.message || String(err) });
    }
  });
  installBtn.addEventListener('click', async () => {
    if (typeof api.installUpdate !== 'function') return;
    try {
      const result = await api.installUpdate();
      if (!result?.ok) paint({ state: 'error', message: result?.reason || 'install refused' });
    } catch (err) {
      paint({ state: 'error', message: err?.message || String(err) });
    }
  });

  let sawLiveStatus = false;
  const unsubscribe = typeof api.onUpdateStatus === 'function'
    ? api.onUpdateStatus((status) => {
      sawLiveStatus = true;
      paint(status);
    })
    : () => {};

  const replayCachedStatus = async () => {
    if (typeof api.getUpdateStatus !== 'function') {
      if (!sawLiveStatus) paint({ state: 'idle' });
      return;
    }
    try {
      const cached = await api.getUpdateStatus();
      if (!sawLiveStatus) paint(cached && cached.state ? cached : { state: 'idle' });
    } catch {
      if (!sawLiveStatus) paint({ state: 'idle' });
    }
  };
  void replayCachedStatus();

  const handle = {
    unmount() {
      if (!active) return;
      active = false;
      mountedByDocument.delete(doc);
      try {
        if (typeof unsubscribe === 'function') unsubscribe();
      } catch { /* listener teardown must not block removal */ }
      banner.remove();
    },
  };
  mountedByDocument.set(doc, handle);
  return handle;
}

export default mountDesktopUpdateBanner;
