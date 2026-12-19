/**
 * Regression guards for the Dec 19 2026 finish pass:
 * capacitor version sync, key.properties loading, native status bar,
 * RevenueCat plugin-registry access, Electron appId + latest.yml.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('finish-config guards', () => {
  test('capacitor.settings.gradle matches installed @capacitor/android', () => {
    const pkg = JSON.parse(read('package.json'));
    const want = pkg.devDependencies['@capacitor/android'].replace(/^[\^~]/, '');
    expect(read('android/capacitor.settings.gradle')).toContain(`@capacitor+android@${want}`);
  });
  test('android release signing loads key.properties', () => {
    const g = read('android/app/build.gradle');
    expect(g).toContain("rootProject.file('key.properties')");
    expect(g).toContain("keyProperties.getProperty('ANDROID_KEYSTORE_PATH')");
  });
  test('MainActivity sets native status bar color', () => {
    expect(read('android/app/src/main/java/com/voiceisolatepro/app/MainActivity.java'))
      .toContain('setStatusBarColor');
  });
  test('revenuecat has no unresolvable bare import', () => {
    const js = read('public/app/revenuecat.js');
    expect(js).not.toContain("import('@revenuecat/purchases-capacitor')");
    expect(js).toContain('Capacitor?.Plugins?.Purchases');
  });
  test('electron appId matches capacitor appId', () => {
    const cfg = JSON.parse(read('capacitor.config.json'));
    expect(read('electron/electron-builder.yml')).toContain(`appId: ${cfg.appId}`);
  });
  test('electron build requires latest.yml', () => {
    expect(read('scripts/electron-build-win.mjs')).toContain("files.includes('latest.yml')");
  });
});
