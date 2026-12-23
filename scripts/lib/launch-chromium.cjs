'use strict';

/**
 * Shared Chromium launcher for the browser-driven smokes.
 *
 * Playwright resolves its browser by the revision pinned in the installed
 * `playwright` package. Sandboxes and CI images that pre-install Chromium under
 * `PLAYWRIGHT_BROWSERS_PATH` can carry a different revision, and the launch then
 * fails with "Executable doesn't exist" even though a perfectly usable Chromium
 * is on disk. `VIP_CHROMIUM_PATH` (or the conventional `<browsers>/chromium`
 * symlink) lets those environments point at the binary they actually have.
 *
 * When neither is set, the Playwright browsers cache is scanned for any
 * installed Chromium / headless-shell build (newest revision first). That
 * covers images that pre-install a different revision than the pinned
 * `playwright` package expects — including headless-shell-only installs,
 * which the pinned revision lookup never finds.
 *
 * Nothing here changes what the smokes assert — only which binary runs them.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function defaultBrowsersRoots() {
  if (process.platform === 'darwin') {
    return [path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')];
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return [path.join(local, 'ms-playwright')];
  }
  return [path.join(os.homedir(), '.cache', 'ms-playwright')];
}

// Relative binary locations inside a `chromium-<rev>` /
// `chromium_headless_shell-<rev>` install directory, per platform layout.
const BINARY_RELATIVE_PATHS = [
  ['chrome-linux64', 'chrome'],
  ['chrome-linux', 'chrome'],
  ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
  ['chrome-headless-shell-linux', 'chrome-headless-shell'],
  ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
  ['chrome-headless-shell-mac', 'chrome-headless-shell'],
  ['chrome-win64', 'chrome.exe'],
  ['chrome-win', 'chrome.exe'],
  ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
  ['chrome-headless-shell-win', 'chrome-headless-shell.exe'],
];

function scanBrowsersRoot(root) {
  const link = path.join(root, 'chromium');
  if (isFile(link)) return link;
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  // Full Chromium builds first, then headless-shell-only installs; newest
  // revision first within each kind.
  const kinds = [/^chromium-(\d+)$/, /^chromium_headless_shell-(\d+)$/];
  for (const kind of kinds) {
    const dirs = entries
      .map((name) => ({ name, rev: Number(kind.exec(name)?.[1]) }))
      .filter(({ rev }) => Number.isFinite(rev))
      .sort((a, b) => b.rev - a.rev);
    for (const { name } of dirs) {
      for (const rel of BINARY_RELATIVE_PATHS) {
        const candidate = path.join(root, name, ...rel);
        if (isFile(candidate)) return candidate;
      }
    }
  }
  return null;
}

function resolveExecutable() {
  const explicit = process.env.VIP_CHROMIUM_PATH;
  if (explicit) {
    // A directory or socket here would surface as an opaque Playwright launch
    // error much later, so hold it to the same bar as the fallback below.
    try {
      if (fs.statSync(explicit).isFile()) return explicit;
    } catch {
      throw new Error(`VIP_CHROMIUM_PATH points at a missing file: ${explicit}`);
    }
    throw new Error(`VIP_CHROMIUM_PATH is not a regular file: ${explicit}`);
  }
  const envRoot = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const roots = envRoot ? [envRoot] : defaultBrowsersRoots();
  for (const root of roots) {
    const found = scanBrowsersRoot(root);
    if (found) return found;
  }
  return null;
}

/** Launch Chromium, honouring a pre-installed binary when one is configured. */
async function launchChromium(options = {}) {
  const { chromium } = require('playwright');
  const executablePath = resolveExecutable();
  const args = options.args || ['--no-sandbox'];
  return chromium.launch(executablePath ? { ...options, args, executablePath } : { ...options, args });
}

module.exports = { launchChromium, resolveExecutable };
