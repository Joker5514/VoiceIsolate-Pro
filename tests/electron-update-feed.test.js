/**
 * Desktop auto-update feed contract. Synthetic YAML only — not a signed build.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let parseLatestYml;
let validateLatestYml;
let githubLatestYmlUrl;
let resolveElectronLaunch;

beforeAll(async () => {
  ({ parseLatestYml, validateLatestYml, githubLatestYmlUrl } = await import('../scripts/lib/electron-update-feed.mjs'));
  ({ resolveElectronLaunch } = await import('../scripts/lib/electron-update-launch.mjs'));
});

const FIXTURE = `version: 25.0.3
files:
  - url: VoiceIsolate-Pro-25.0.2-win-x64.exe
    sha512: dGVzdC1zaGE1MTItdmFsdWUtdGhhdC1pcy1sb25nLWVub3VnaA==
    size: 42
path: VoiceIsolate-Pro-25.0.2-win-x64.exe
sha512: dGVzdC1zaGE1MTItdmFsdWUtdGhhdC1pcy1sb25nLWVub3VnaA==
`;

describe('latest.yml contract', () => {
  test('parses electron-builder files[] and accepts the Windows artifact name', () => {
    const doc = validateLatestYml(parseLatestYml(FIXTURE), {
      version: '25.0.3',
      artifactName: 'VoiceIsolate-Pro-25.0.2-win-x64.exe',
    });
    expect(doc.files).toHaveLength(1);
    expect(doc.files[0].size).toBe(42);
  });

  test('rejects a channel file with no files[] entries', () => {
    expect(() => validateLatestYml(parseLatestYml('version: 25.0.3\npath: app.exe\n'))).toThrow(/files\[\]/);
  });

  test('rejects a version mismatch', () => {
    expect(() => validateLatestYml(parseLatestYml(FIXTURE), { version: '25.0.2' })).toThrow(/does not match/);
  });

  test('GitHub updater URL is the release asset, not a website redirect', () => {
    expect(githubLatestYmlUrl('Joker5514', 'VoiceIsolate-Pro', 'v25.0.3'))
      .toBe('https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.3/latest.yml');
  });
});

describe('desktop update wiring', () => {
  test('publish config, build gate, preload bridge, and banner stay aligned', () => {
    expect(read('electron/electron-builder.yml')).toContain('provider: github');
    expect(read('scripts/electron-build-win.mjs')).toContain("files.includes('latest.yml')");
    expect(read('electron/preload.cjs')).toContain('checkForUpdates');
    expect(read('electron/preload.cjs')).toContain('getUpdateStatus');
    expect(read('electron/main.cjs')).toContain('lastUpdateStatus');
    expect(read('electron/main.cjs')).toContain('IPC.UPDATE_STATUS_GET');
    expect(read('src/presentation/DesktopUpdateBanner.js')).toContain('api.downloadUpdate');
    expect(read('src/presentation/DesktopUpdateBanner.js')).toContain('api.getUpdateStatus');
    expect(read('package.json')).toContain('electron:update-harness');
    expect(read('scripts/electron-update-probe.cjs')).toContain("autoUpdater.channel = 'latest'");
    expect(read('scripts/electron-update-harness.mjs')).toContain('SYNTHETIC_OK_PUBLISHED_NOT_READY');
    expect(read('scripts/electron-update-harness.mjs')).toContain('fs.rmSync(probeDir');
  });

  test('Xvfb is used only for headless Linux unless forced', () => {
    const electronBin = '/tmp/electron';
    expect(resolveElectronLaunch({ platform: 'win32', env: {}, electronBin }))
      .toEqual({ command: electronBin, args: [] });
    expect(resolveElectronLaunch({ platform: 'darwin', env: {}, electronBin }))
      .toEqual({ command: electronBin, args: [] });
    expect(resolveElectronLaunch({ platform: 'linux', env: { DISPLAY: ':0' }, electronBin }))
      .toEqual({ command: electronBin, args: [] });
    expect(resolveElectronLaunch({ platform: 'linux', env: {}, electronBin }))
      .toEqual({ command: 'xvfb-run', args: ['-a', electronBin] });
    expect(resolveElectronLaunch({ platform: 'linux', env: { VIP_XVFB: '0' }, electronBin }))
      .toEqual({ command: electronBin, args: [] });
    expect(resolveElectronLaunch({ platform: 'win32', env: { VIP_XVFB: '1' }, electronBin }))
      .toEqual({ command: 'xvfb-run', args: ['-a', electronBin] });
  });
});
