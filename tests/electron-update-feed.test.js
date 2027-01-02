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
let isSha512Base64;
let nextPatchVersion;
let isNewerVersion;
let evaluatePublishedReadiness;

beforeAll(async () => {
  ({
    parseLatestYml, validateLatestYml, githubLatestYmlUrl, isSha512Base64, nextPatchVersion,
    isNewerVersion, evaluatePublishedReadiness,
  } = await import('../scripts/lib/electron-update-feed.mjs'));
  ({ resolveElectronLaunch, linkProbeNodeModules } = await import('../scripts/lib/electron-update-launch.mjs'));
});

const FIXTURE = `version: 25.0.3
files:
  - url: VoiceIsolate-Pro-25.0.2-win-x64.exe
    sha512: AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==
    size: 42
path: VoiceIsolate-Pro-25.0.2-win-x64.exe
sha512: AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==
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

  test('rejects weak or malformed sha512 values', () => {
    const valid = FIXTURE.match(/sha512: (\S+)/)[1];
    expect(isSha512Base64(valid)).toBe(true);
    const bad = [
      'dGVzdA==', // decodes to 4 bytes, not 64
      Buffer.alloc(32).toString('base64'), // SHA-256 length
      Buffer.alloc(65).toString('base64'),
      'A'.repeat(88), // no padding, wrong decoded length
      `${'A'.repeat(86)}=!`, // non-base64 char
      `${valid.slice(0, 85)}B==`, // non-canonical unused bits
      valid.slice(0, -2), // truncated
    ];
    for (const value of bad) {
      expect(isSha512Base64(value)).toBe(false);
      expect(() => validateLatestYml(parseLatestYml(FIXTURE.split(valid).join(value))))
        .toThrow(/sha512 must be canonical base64 of exactly 64 bytes/);
    }
  });

  test('rejects legacy path/sha512 that disagree with files[]', () => {
    const valid = FIXTURE.match(/sha512: (\S+)/)[1];
    const other = Buffer.alloc(64, 7).toString('base64');
    const topMismatch = FIXTURE.replace(`path: VoiceIsolate-Pro-25.0.2-win-x64.exe\nsha512: ${valid}`,
      `path: VoiceIsolate-Pro-25.0.2-win-x64.exe\nsha512: ${other}`);
    expect(() => validateLatestYml(parseLatestYml(topMismatch))).toThrow(/does not match the files/);
    const pathMismatch = FIXTURE.replace('path: VoiceIsolate-Pro-25.0.2-win-x64.exe', 'path: other.exe');
    expect(() => validateLatestYml(parseLatestYml(pathMismatch))).toThrow(/does not match any files/);
  });

  test('rejects non-filename artifact urls and trailing-junk versions', () => {
    expect(() => validateLatestYml(parseLatestYml(
      FIXTURE.replace('url: VoiceIsolate-Pro-25.0.2-win-x64.exe', 'url: ../evil.exe'),
    ))).toThrow(/plain artifact filename/);
    expect(() => validateLatestYml(parseLatestYml(
      FIXTURE.replace('version: 25.0.3', 'version: 25.0.3junk'),
    ))).toThrow(/semver/);
  });

  test('nextPatchVersion derives the synthetic feed version from package version', () => {
    const pkg = JSON.parse(read('package.json'));
    const feed = nextPatchVersion(pkg.version);
    expect(feed).not.toBe(pkg.version);
    expect(nextPatchVersion('1.2.9')).toBe('1.2.10');
    expect(() => nextPatchVersion('not-a-version')).toThrow(/non-semver/);
    const harness = read('scripts/electron-update-harness.mjs');
    expect(harness).toContain('nextPatchVersion(pkg.version)');
    expect(harness).not.toMatch(/feedVersion = '\d/);
    expect(harness).not.toMatch(/version: '\d+\.\d+\.\d+'/);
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
    // Install must stay user-initiated: no install-on-quit behind the banner.
    expect(read('electron/main.cjs')).toContain('autoUpdater.autoDownload = false');
    expect(read('electron/main.cjs')).toContain('autoUpdater.autoInstallOnAppQuit = false');
    expect(read('electron/main.cjs')).not.toContain('autoInstallOnAppQuit = true');
    expect(read('src/presentation/DesktopUpdateBanner.js')).toContain('api.downloadUpdate');
    expect(read('src/presentation/DesktopUpdateBanner.js')).toContain('api.getUpdateStatus');
    expect(read('package.json')).toContain('electron:update-harness');
    expect(read('scripts/electron-update-probe.cjs')).toContain("autoUpdater.channel = 'latest'");
    expect(read('scripts/electron-update-harness.mjs')).toContain('SYNTHETIC_OK_PUBLISHED_NOT_READY');
    expect(read('scripts/electron-update-harness.mjs')).toContain('fs.rmSync(probeDir');
    expect(read('scripts/electron-update-harness.mjs')).toContain("latest-mac.yml");
    expect(read('scripts/electron-update-harness.mjs')).toContain("'electron', 'cli.js'");
    expect(read('scripts/electron-update-harness.mjs')).toContain('linkProbeNodeModules');
    expect(read('scripts/electron-update-harness.mjs')).toContain('inspectPublishedFeed');
    expect(read('scripts/electron-update-harness.mjs')).toContain('validateLatestYml(parseLatestYml(latestYml.text)');
    expect(read('scripts/electron-update-harness.mjs')).toContain('evaluatePublishedReadiness');
    expect(read('scripts/electron-update-harness.mjs')).toContain('downloadDigest');
    expect(read('scripts/electron-update-harness.mjs')).toContain("createHash('sha512')");
    expect(read('scripts/electron-update-harness.mjs')).toContain('for await (const chunk of response.body)');
    expect(read('scripts/lib/electron-update-feed.mjs')).toContain('sha512 does not match latest.yml');
    expect(read('electron/main.cjs')).toContain('isAllowedAppPermissionRequest');
    expect(read('electron/main.cjs')).toContain('details?.requestingUrl');
    expect(read('src/presentation/DesktopUpdateBanner.js')).toContain('await api.installUpdate()');
  });

  test('published readiness rejects a same-version or stale installer even when assets exist', () => {
    const pkg = JSON.parse(read('package.json'));
    const provenance = JSON.parse(read('docs/releases/release-provenance.json'));
    const windows = provenance.platforms.find((entry) => entry.platform === 'windows');
    const digest = windows.artifact.sha256;
    const feedSha512 = FIXTURE.match(/sha512: (\S+)/)[1];
    const feedSize = 42;
    const staleDoc = validateLatestYml(parseLatestYml(FIXTURE.replace('version: 25.0.3', `version: ${pkg.version}`)), {
      artifactName: 'VoiceIsolate-Pro-25.0.2-win-x64.exe',
    });
    // The "newer" feed must stay ahead of package.json as the package version moves (25.0.4).
    const newerDoc = validateLatestYml(parseLatestYml(FIXTURE.replace('version: 25.0.3', 'version: 25.0.5')), {
      artifactName: 'VoiceIsolate-Pro-25.0.2-win-x64.exe',
    });
    const base = {
      packageVersion: pkg.version,
      provenanceSha256: digest,
      provenanceSizeBytes: feedSize,
      latestYmlOk: true,
      manifestOk: true,
      artifactName: 'VoiceIsolate-Pro-25.0.2-win-x64.exe',
      blockmapOk: true,
      exeOk: true,
      downloadedSha256: digest,
      downloadedSha512: feedSha512,
      downloadedSizeBytes: feedSize,
    };

    expect(isNewerVersion('25.0.3', '25.0.2')).toBe(true);
    expect(isNewerVersion(pkg.version, pkg.version)).toBe(false);

    const sameVersion = evaluatePublishedReadiness({
      ...base,
      provenanceVersion: pkg.version,
      latestYmlDoc: staleDoc,
    });
    expect(sameVersion.ready).toBe(false);
    expect(sameVersion.error).toMatch(/not newer than package/);

    const mismatchedProvenance = evaluatePublishedReadiness({
      ...base,
      provenanceVersion: windows.version,
      latestYmlDoc: newerDoc,
    });
    expect(windows.version).toBe(pkg.version);
    expect(mismatchedProvenance.ready).toBe(false);
    expect(mismatchedProvenance.error).toMatch(/does not match Windows provenance version/);

    const digestMismatch = evaluatePublishedReadiness({
      ...base,
      provenanceVersion: newerDoc.version,
      latestYmlDoc: newerDoc,
      downloadedSha256: '0'.repeat(64),
    });
    expect(digestMismatch.ready).toBe(false);
    expect(digestMismatch.error).toMatch(/sha256/);

    const feedHashMismatch = evaluatePublishedReadiness({
      ...base,
      provenanceVersion: newerDoc.version,
      latestYmlDoc: newerDoc,
      downloadedSha512: Buffer.alloc(64, 9).toString('base64'),
    });
    expect(feedHashMismatch.ready).toBe(false);
    expect(feedHashMismatch.error).toMatch(/sha512 does not match latest.yml/);

    const feedSizeMismatch = evaluatePublishedReadiness({
      ...base,
      provenanceVersion: newerDoc.version,
      latestYmlDoc: newerDoc,
      provenanceSizeBytes: 41,
      downloadedSizeBytes: 41,
    });
    expect(feedSizeMismatch.ready).toBe(false);
    expect(feedSizeMismatch.error).toMatch(/size does not match latest.yml/);

    const ready = evaluatePublishedReadiness({
      ...base,
      provenanceVersion: newerDoc.version,
      latestYmlDoc: newerDoc,
    });
    expect(ready).toEqual({ ready: true, error: null, version: newerDoc.version });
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
