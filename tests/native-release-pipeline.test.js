/**
 * Native release pipeline parity (Dec 23, 2026 swarm, lane 4).
 *
 * The local Android pipeline is build -> prepare-android-complete ->
 * cap sync -> verify-worklets -> verify-android-complete. CI/Codemagic
 * previously skipped the prepare/verify steps, so the published Dec 19
 * Codemagic debug APK was a different package than a local build (CDN
 * fonts, docs and download page shipped; no vip-android.json marker).
 * These tests pin every Android build entry point to the same steps, pin
 * iOS version metadata to package.json, and pin the Windows signing
 * opt-in so a certificate can actually be used without changing the
 * unsigned-by-default local build.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const [maj, min, pat] = pkg.version.split('.').map(Number);
const buildNumber = maj * 10000 + min * 100 + pat;

describe('Android build entry points run prepare + verify', () => {
  const entryPoints = [
    '.github/workflows/android-debug-apk.yml',
    '.github/workflows/release-build.yml',
    'codemagic.yaml',
  ];

  test.each(entryPoints)('%s prepares the offline package before cap sync', (rel) => {
    const text = read(rel);
    const prepare = text.indexOf('prepare-android-complete');
    const capSync = text.indexOf('cap sync android');
    expect(prepare).toBeGreaterThan(-1);
    expect(capSync).toBeGreaterThan(prepare);
  });

  test.each(entryPoints)('%s verifies the synced Android package', (rel) => {
    const text = read(rel);
    expect(text).toContain('verify-android-complete');
    expect(text).toContain('verify-worklets');
    expect(text.indexOf('verify-android-complete'))
      .toBeGreaterThan(text.indexOf('cap sync android'));
  });
});

describe('iOS version metadata matches package.json', () => {
  test('project.pbxproj MARKETING_VERSION / CURRENT_PROJECT_VERSION', () => {
    const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj');
    const marketing = [...pbxproj.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]);
    const current = [...pbxproj.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map((m) => m[1]);
    expect(marketing.length).toBeGreaterThan(0);
    expect(new Set(marketing)).toEqual(new Set([pkg.version]));
    expect(new Set(current)).toEqual(new Set([String(buildNumber)]));
  });

  test('config.xml widget version', () => {
    expect(read('ios/App/App/config.xml')).toContain(`<widget version="${pkg.version}"`);
  });

  test('sync-mobile-version.js writes the Xcode project and config.xml', () => {
    const script = read('scripts/sync-mobile-version.js');
    expect(script).toContain('project.pbxproj');
    expect(script).toContain('MARKETING_VERSION');
    expect(script).toContain('config.xml');
  });
});

describe('Windows signing is opt-in and reachable', () => {
  const script = read('scripts/electron-build-win.mjs');

  test('VIP_WIN_SIGN=1 passes certificate variables through', () => {
    expect(script).toContain("process.env.VIP_WIN_SIGN === '1'");
    expect(script).toContain('CSC_LINK');
    expect(script).toContain('WIN_CSC_LINK');
  });

  test('unsigned remains the default and blanks certificate variables', () => {
    expect(script).toContain("CSC_LINK: ''");
    expect(script).toContain("CSC_IDENTITY_AUTO_DISCOVERY: 'false'");
  });

  test('runbook documents the signed build and Play sequence', () => {
    const runbook = read('docs/releases/RELEASE_RUNBOOK.md');
    expect(runbook).toContain('VIP_WIN_SIGN');
    expect(runbook).toContain('Get-AuthenticodeSignature');
    expect(runbook).toContain('12');
    expect(runbook).toContain('privacy');
  });
});

describe('privacy policy page ships for Play submission', () => {
  test('public/privacy/index.html exists and states on-device processing', () => {
    const html = read('public/privacy/index.html');
    expect(html).toContain('Privacy Policy');
    expect(html).toContain('on your device');
    expect(html).not.toContain('fonts.googleapis.com');
  });
});
