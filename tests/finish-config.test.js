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
  test('vercel.json keeps git.deploymentEnabled.main === false and guarded deploy verifier enforces it', async () => {
    const os = require('os');
    const { verifyVercelDeployGate } = await import('../scripts/vercel-deploy-guarded.mjs');
    expect(verifyVercelDeployGate().ok).toBe(true);

    const tmp = path.join(os.tmpdir(), `vip-vercel-gate-${Date.now()}.json`);
    try {
      fs.writeFileSync(tmp, JSON.stringify({ git: { deploymentEnabled: { main: true } } }), 'utf8');
      expect(verifyVercelDeployGate(tmp).ok).toBe(false);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });
  test('android keystore and key.properties are gitignored and all 4 signing vars gate bundleRelease', () => {
    const ignore = read('.gitignore');
    expect(ignore).toContain('android/key.properties');
    expect(ignore).toContain('*.jks');
    expect(ignore).toContain('*.keystore');

    const gradle = read('android/app/build.gradle');
    for (const key of [
      'ANDROID_KEYSTORE_PATH',
      'ANDROID_KEYSTORE_PASSWORD',
      'ANDROID_KEY_ALIAS',
      'ANDROID_KEY_PASSWORD',
    ]) {
      expect(gradle).toContain(key);
    }
    expect(gradle).toContain("task.name == 'bundleRelease'");

    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['android:bundle']).toContain('bundleRelease');
    expect(pkg.scripts['android:bundle:win']).toContain('--release --bundle');

    const winBuild = read('scripts/android-build-win.mjs');
    expect(winBuild).toContain("path.join(ANDROID, 'key.properties')");
    expect(winBuild).toContain('bundleRelease');
  });
  test('electron build requires .exe, .blockmap, and latest.yml together', () => {
    const script = read('scripts/electron-build-win.mjs');
    expect(script).toContain("files.includes('latest.yml')");
    expect(script).toContain('.blockmap');
    expect(script).toContain("n.endsWith('.exe')");
  });
});
