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
let linkProbeNodeModules;

beforeAll(async () => {
  ({ parseLatestYml, validateLatestYml, githubLatestYmlUrl } = await import('../scripts/lib/electron-update-feed.mjs'));
  ({ resolveElectronLaunch, linkProbeNodeModules } = await import('../scripts/lib/electron-update-launch.mjs'));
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

  test('rejects a matching legacy path when files[].url names a different artifact', () => {
    const mismatched = FIXTURE.replace(
      'url: VoiceIsolate-Pro-25.0.2-win-x64.exe',
      'url: other-installer.exe',
    );
    expect(() => validateLatestYml(parseLatestYml(mismatched), {
      artifactName: 'VoiceIsolate-Pro-25.0.2-win-x64.exe',
    })).toThrow(/files\[0\]\.url/);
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
    expect(read('scripts/electron-update-harness.mjs')).toContain("latest-mac.yml");
    expect(read('scripts/electron-update-harness.mjs')).toContain("'electron', 'cli.js'");
    expect(read('scripts/electron-update-harness.mjs')).toContain('linkProbeNodeModules');
  });

  test('launches Electron through Node and uses Xvfb only for headless Linux unless forced', () => {
    const electronCli = '/tmp/electron/cli.js';
    const execPath = '/usr/bin/node';
    expect(resolveElectronLaunch({ platform: 'win32', env: {}, execPath, electronCli }))
      .toEqual({ command: execPath, args: [electronCli] });
    expect(resolveElectronLaunch({ platform: 'darwin', env: {}, execPath, electronCli }))
      .toEqual({ command: execPath, args: [electronCli] });
    expect(resolveElectronLaunch({ platform: 'linux', env: { DISPLAY: ':0' }, execPath, electronCli }))
      .toEqual({ command: execPath, args: [electronCli] });
    expect(resolveElectronLaunch({ platform: 'linux', env: {}, execPath, electronCli }))
      .toEqual({ command: 'xvfb-run', args: ['-a', execPath, electronCli] });
    expect(resolveElectronLaunch({ platform: 'linux', env: { VIP_XVFB: '0' }, execPath, electronCli }))
      .toEqual({ command: execPath, args: [electronCli] });
    expect(resolveElectronLaunch({ platform: 'win32', env: { VIP_XVFB: '1' }, execPath, electronCli }))
      .toEqual({ command: 'xvfb-run', args: ['-a', execPath, electronCli] });
  });

  test('Windows probe node_modules uses a junction instead of a directory symlink', () => {
    const src = read('scripts/lib/electron-update-launch.mjs');
    expect(src).toContain("platform === 'win32' ? 'junction' : 'dir'");
    expect(typeof linkProbeNodeModules).toBe('function');
  });
});
