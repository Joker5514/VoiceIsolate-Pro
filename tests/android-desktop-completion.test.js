const fs = require('node:fs');
const read = (p) => fs.readFileSync(p, 'utf8');
describe('android/desktop completion', () => {
  test('SDK 37 targeted (Capacitor 9)', () => {
    const v = read('android/variables.gradle');
    expect(v).toMatch(/compileSdkVersion = 37/);
    expect(v).toMatch(/targetSdkVersion = 37/);
  });
  test('keystores gitignored, template present, no real key.properties', () => {
    expect(read('.gitignore')).toMatch(/^\*\.jks$/m);
    expect(read('android/.gitignore')).toMatch(/^\*\.keystore$/m);
    expect(fs.existsSync('android/key.properties.example')).toBe(true);
    expect(fs.existsSync('android/key.properties')).toBe(false);
  });
  test('decode watchdog bounded + instrumented', () => {
    const s = read('public/app/mobile-upload-fix.js');
    expect(s).toMatch(/decodeTimeoutMs/);
    expect(s).toMatch(/\[VIP\]\[decode\] TIMEOUT/);
    expect(s).toMatch(/Promise\.race/);
  });
  test('electron NSIS + updater + publish wired', () => {
    expect(read('electron/electron-builder.yml')).toMatch(/nsis/);
    expect(read('electron/electron-builder.yml')).toMatch(/provider: github/);
    expect(read('electron/main.cjs')).toMatch(/autoUpdater\.checkForUpdates/);
    expect(read('public/landing.js')).toMatch(/mountDesktopUpdateBanner/);
    expect(read('public/app/engineer-console.js')).toMatch(/mountDesktopUpdateBanner/);
  });
});
