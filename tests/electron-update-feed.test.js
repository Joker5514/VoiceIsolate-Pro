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

beforeAll(async () => {
  ({ parseLatestYml, validateLatestYml, githubLatestYmlUrl } = await import('../scripts/lib/electron-update-feed.mjs'));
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
    expect(read('src/presentation/DesktopUpdateBanner.js')).toContain('api.downloadUpdate');
    expect(read('package.json')).toContain('electron:update-harness');
    expect(read('scripts/electron-update-probe.cjs')).toContain("autoUpdater.channel = 'latest'");
  });
});
