/**
 * resolveExecutable must find a usable Chromium in the Playwright browsers
 * cache even when the installed revision differs from the one the pinned
 * `playwright` package expects (including headless-shell-only installs).
 * Without this, browser suites fail with "No Chrome binary" on machines
 * that do have Chromium installed.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveExecutable } = require('../scripts/lib/launch-chromium.cjs');

describe('launch-chromium resolveExecutable', () => {
  let root;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-browsers-'));
    delete process.env.VIP_CHROMIUM_PATH;
    process.env.PLAYWRIGHT_BROWSERS_PATH = root;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    process.env = { ...savedEnv };
  });

  function install(dirName, relParts) {
    const file = path.join(root, dirName, ...relParts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    return file;
  }

  test('finds a headless-shell-only install', () => {
    const shell = install('chromium_headless_shell-1260', [
      'chrome-headless-shell-linux64', 'chrome-headless-shell',
    ]);
    expect(resolveExecutable()).toBe(shell);
  });

  test('prefers full Chromium and the newest revision', () => {
    install('chromium_headless_shell-9999', [
      'chrome-headless-shell-linux64', 'chrome-headless-shell',
    ]);
    install('chromium-1200', ['chrome-linux64', 'chrome']);
    const newest = install('chromium-1300', ['chrome-linux64', 'chrome']);
    expect(resolveExecutable()).toBe(newest);
  });

  test('the conventional chromium symlink wins over scanned installs', () => {
    install('chromium-1300', ['chrome-linux64', 'chrome']);
    const link = path.join(root, 'chromium');
    fs.writeFileSync(link, '');
    expect(resolveExecutable()).toBe(link);
  });

  test('returns null when the browsers root has no Chromium', () => {
    expect(resolveExecutable()).toBeNull();
  });

  test('explicit VIP_CHROMIUM_PATH still wins and is validated', () => {
    const explicit = install('elsewhere', ['chrome']);
    process.env.VIP_CHROMIUM_PATH = explicit;
    expect(resolveExecutable()).toBe(explicit);
    process.env.VIP_CHROMIUM_PATH = path.join(root, 'missing');
    expect(() => resolveExecutable()).toThrow('VIP_CHROMIUM_PATH points at a missing file');
  });
});
