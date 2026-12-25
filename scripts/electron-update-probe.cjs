'use strict';

/**
 * Unpackaged Electron probe for the local auto-update harness.
 * Reads VIP_UPDATE_FEED_URL and writes VIP_UPDATE_PROBE_OUT.
 * Never signs, publishes, or installs an update.
 */
const fs = require('fs');
const { app } = require('electron');
const { autoUpdater } = require('electron-updater');

const outPath = process.env.VIP_UPDATE_PROBE_OUT;
const feed = process.env.VIP_UPDATE_FEED_URL;

function write(payload) {
  if (outPath) fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
}

app.whenReady().then(async () => {
  const report = {
    packaged: app.isPackaged,
    version: app.getVersion(),
    feed: feed || null,
    events: [],
  };
  try {
    if (!feed) throw new Error('VIP_UPDATE_FEED_URL is required');
    autoUpdater.forceDevUpdateConfig = true;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;
    // Keep the Windows channel filename (`latest.yml`) even when the probe
    // runs on Linux, because the published desktop target is NSIS.
    autoUpdater.channel = 'latest';
    autoUpdater.setFeedURL({ provider: 'generic', url: feed });
    autoUpdater.on('checking-for-update', () => report.events.push('checking'));
    autoUpdater.on('update-available', (info) => {
      report.events.push('available');
      report.availableVersion = info?.version || null;
    });
    autoUpdater.on('update-not-available', (info) => {
      report.events.push('not-available');
      report.availableVersion = info?.version || null;
    });
    autoUpdater.on('error', (err) => {
      report.events.push('error');
      report.error = err?.message || String(err);
    });
    const result = await Promise.race([
      autoUpdater.checkForUpdates(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('checkForUpdates timed out after 20s')), 20000);
      }),
    ]);
    report.ok = true;
    report.updateInfoVersion = result?.updateInfo?.version || null;
    report.files = (result?.updateInfo?.files || []).map((file) => file.url);
  } catch (err) {
    report.ok = false;
    report.error = err?.message || String(err);
  }
  write(report);
  app.exit(report.ok ? 0 : 1);
}).catch((err) => {
  write({ ok: false, error: err?.message || String(err) });
  app.exit(1);
});
