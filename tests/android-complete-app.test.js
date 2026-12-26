/**
 * Android complete offline app packaging guards.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const prepare = fs.readFileSync(path.join(ROOT, 'scripts/prepare-android-complete.mjs'), 'utf8');
const verify = fs.readFileSync(path.join(ROOT, 'scripts/verify-android-complete.mjs'), 'utf8');
const build = fs.readFileSync(path.join(ROOT, 'scripts/build.mjs'), 'utf8');
const winBuild = fs.readFileSync(path.join(ROOT, 'scripts/android-build-win.mjs'), 'utf8');
const gradle = fs.readFileSync(path.join(ROOT, 'android/app/build.gradle'), 'utf8');
const manifest = fs.readFileSync(path.join(ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const cap = JSON.parse(fs.readFileSync(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
const dl = fs.readFileSync(path.join(ROOT, 'public/download/index.html'), 'utf8');
const sharedAssets = fs.readFileSync(path.join(ROOT, 'scripts/hash-platform-assets.mjs'), 'utf8');

describe('Android complete app pipeline', () => {
  test('prepare script ships offline landing + Engineer + required models', () => {
    expect(prepare).toContain('landing.js');
    expect(prepare).toContain('landing.css');
    expect(prepare).toContain('offline landing');
    expect(prepare).toContain('fonts.googleapis.com');
    expect(prepare).toContain("import { androidModelFiles } from './generate-model-manifests.mjs'");
    expect(prepare).toContain('const REQUIRED_MODELS = androidModelFiles()');
    expect(prepare).toContain('demucs_v4_fp32.onnx');
    expect(prepare).toMatch(/EXCLUDE_MODELS/);
    // Studio console skin required offline (same as web/Electron), via the
    // SHARED_ASSETS single source merged into prepare's required set.
    expect(prepare).toContain("import { SHARED_ASSETS } from './hash-platform-assets.mjs'");
    expect(prepare).toContain('...SHARED_ASSETS');
    for (const asset of [
      'app/engineer-console.css', 'app/engineer-console.js',
      'app/workstation-premium.css', 'fonts/Geist-Variable.woff2',
      'app/slider-map.js', 'app/workflow-tier.js', 'app/whisper-hunter.js',
      'src/presentation/DspSlider.js',
    ]) expect(sharedAssets).toContain(`'${asset}'`);
    expect(prepare).toContain('version: PACKAGE_VERSION');
    // Must NOT force-redirect away from landing into Engineer only
    expect(prepare).not.toContain("location.replace('/app/index.html')");
  });

  test('win + package scripts run prepare + verify', () => {
    expect(winBuild).toContain('prepare-android-complete.mjs');
    expect(winBuild).toContain('verify-android-complete.mjs');
    expect(winBuild).toContain('assembleDebug');
    expect(pkg.scripts['android:prepare']).toContain('prepare-android-complete');
    expect(pkg.scripts['android:verify']).toContain('verify-android-complete');
  });

  test('windows release scripts fail closed and keep a distinct artifact name', () => {
    expect(winBuild).toContain("process.argv.includes('--release')");
    expect(winBuild).toContain('assembleRelease');
    expect(winBuild).toContain('bundleRelease');
    expect(winBuild).toContain('ANDROID_KEYSTORE_PATH');
    expect(winBuild).toContain('ANDROID_KEYSTORE_PASSWORD');
    expect(winBuild).toContain('ANDROID_KEY_ALIAS');
    expect(winBuild).toContain('ANDROID_KEY_PASSWORD');
    expect(winBuild).toContain('app-release-unsigned.apk');
    expect(winBuild).toContain('android-release.apk');
    expect(winBuild).toContain('android-release.aab');
    expect(pkg.scripts['android:release:win']).toBe('node scripts/android-build-win.mjs --release');
    expect(pkg.scripts['android:bundle:win']).toBe('node scripts/android-build-win.mjs --release --bundle');
    expect(pkg.scripts['android:build:win']).toBe('node scripts/android-build-win.mjs');
  });

  test('windows release mode exits before the web build when signing is absent', () => {
    const env = { ...process.env };
    for (const key of [
      'ANDROID_KEYSTORE_PATH',
      'ANDROID_KEYSTORE_PASSWORD',
      'ANDROID_KEY_ALIAS',
      'ANDROID_KEY_PASSWORD',
    ]) {
      delete env[key];
    }
    const result = spawnSync(process.execPath, ['scripts/android-build-win.mjs', '--release'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    expect(result.status).toBe(1);
    expect(output).toMatch(/Release signing is incomplete/);
    expect(output).not.toMatch(/prepare-android-complete/);
    expect(output).not.toMatch(/assembleRelease/);
  });

  test('gradle does not compress onnx/wasm/js', () => {
    expect(gradle).toContain("noCompress");
    expect(gradle).toContain("'onnx'");
    expect(gradle).toContain("'wasm'");
    expect(gradle).toContain("'js'");
  });

  test('manifest largeHeap + storage permission for file pick', () => {
    expect(manifest).toContain('android:largeHeap="true"');
    expect(manifest).toContain('READ_EXTERNAL_STORAGE');
    expect(manifest).toContain('READ_MEDIA_AUDIO');
  });

  test('Capacitor is local-only (no remote server url)', () => {
    expect(cap.webDir).toBe('build');
    expect(cap.server?.url == null || cap.server?.url === '').toBe(true);
    expect(cap.server?.androidScheme).toBe('https');
  });

  test('download page distinguishes packaged local processing from optional network features', () => {
    expect(dl).toMatch(/packaged local model\/runtime assets/i);
    expect(dl).toMatch(/Core voice isolation runs on-device/i);
    expect(dl).toMatch(/Optional Google Drive file I\/O, update checks, and downloads require a network connection/i);
  });

  test('verify script requires landing + rejects Google Fonts + missing models', () => {
    expect(verify).toContain('landing.js');
    expect(verify).toContain('uploadZone');
    expect(verify).toContain('fonts.googleapis.com');
    expect(verify).toContain("import { androidModelFiles } from './generate-model-manifests.mjs'");
    expect(verify).toContain('...androidModelFiles()');
    expect(verify).toContain('demucs_v4_fp32.onnx');
    expect(verify).toContain("import { SHARED_ASSETS } from './hash-platform-assets.mjs'");
    expect(verify).toContain('...SHARED_ASSETS');
    for (const asset of [
      'app/engineer-console.css', 'app/engineer-console.js', 'app/workstation-premium.css',
    ]) expect(sharedAssets).toContain(`'${asset}'`);
    expect(verify).toContain('id="vipMetricGuide"');
    expect(verify).toContain('id="vipStemPath"');
    expect(verify).toContain("id: 'forensic'");
    expect(verify).toContain('Mount the complete 67-control rack');
    expect(verify).toContain('section-eq');
    expect(verify).toContain('tab-extreme');
    expect(verify).toContain("defaultFilterMode: 'all'");
    expect(verify).toContain('meta.version !== PACKAGE_VERSION');
  });

  test('shared build stamps the Engineer service worker from the whole served tree', () => {
    // The manifest computed over build/ is exactly what reaches the stamp call.
    const m = build.match(/const \{ cacheVersion, precacheUrls \} = computePrecache\(\{ root: BUILD \}\);\s*stampServiceWorker\(swPath, \{ cacheVersion, precacheUrls \}\);/);
    expect(m).not.toBeNull();
    const swPath = build.match(/const swPath = (.+);/);
    expect(swPath && swPath[1]).toMatch(/BUILD, 'app', 'sw\.js'/);
  });
});
