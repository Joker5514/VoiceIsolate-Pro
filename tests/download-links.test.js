/**
 * Static guardrails for download/release references.
 * Live HTTP/GitHub metadata validation runs in scripts/validate-download-links.mjs.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const pkg = JSON.parse(read('package.json'));
const provenance = JSON.parse(read('docs/releases/release-provenance.json'));

const VERSION = pkg.version;
const TAG = provenance.tag;
// v25.0.4 ships the debug APK and the Windows installer on the same release tag.
const APK_TAG = `v${VERSION}`;
const APK_NAME = 'app-debug.apk';
const APK_LEGACY_ROUTE = '/download/VoiceIsolate-Pro-android-debug.apk';
const APK_URL =
  `https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/${APK_TAG}/${APK_NAME}`;
const EXE_NAME = `VoiceIsolate-Pro-${VERSION}-win-x64.exe`;
// Windows links are pinned to the release tag: releases/latest is the previous published release until v25.0.4 is published.
const EXE_LATEST =
  `https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/${TAG}/${EXE_NAME}`;
const EXE_PINNED =
  `https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/${TAG}/${EXE_NAME}`;

const CURRENT_DOCS = [
  'README.md',
  'download/README.md',
  'docs/DOWNLOADS.md',
  'docs/guides/ANDROID.md',
  'docs/guides/electron-desktop.md',
  'docs/releases/PLATFORM_SYNC.md',
  'public/download/index.html',
];

describe('current download references', () => {
  test.each(CURRENT_DOCS)('%s does not foreground v24 direct downloads', (rel) => {
    expect(read(rel)).not.toContain('/releases/download/v24.0.0/');
  });

  test('public download page uses the v25.0.4 debug APK asset', () => {
    const html = read('public/download/index.html');
    expect(html).toContain(APK_URL);
    expect(html).toContain(APK_NAME);
    expect(html).not.toContain('/releases/latest/download/VoiceIsolate-Pro-android-debug.apk');
    expect(html).toContain(VERSION);
  });

  test('public download page uses the pinned v25.0.4 Windows asset', () => {
    const html = read('public/download/index.html');
    expect(html).not.toContain('/releases/latest/download/');
    expect(html).toContain(EXE_LATEST);
    expect(html).toContain(EXE_PINNED);
    expect(html).toContain(EXE_NAME);
  });

  test('README and canonical download docs expose current APK and Windows URLs', () => {
    expect(read('README.md')).toContain(APK_URL);
    for (const rel of ['download/README.md', 'docs/DOWNLOADS.md']) {
      const text = read(rel);
      expect(text).toContain(APK_URL);
      expect(text).toContain(EXE_LATEST);
    }
  });
});

describe('release provenance references', () => {
  test('provenance product version matches package.json; a newer published tag keeps the package filename', () => {
    expect(provenance.productVersion).toBe(VERSION);
    expect(provenance.tag).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(EXE_NAME).toBe(`VoiceIsolate-Pro-${VERSION}-win-x64.exe`);
    if (provenance.tag !== `v${VERSION}`) {
      expect(provenance.claims.allowPackageFilenameOnNewerTag).toBe(true);
    }
  });

  test('native provenance points to current pinned asset names and URLs', () => {
    const android = provenance.platforms.find((entry) => entry.platform === 'android');
    const windows = provenance.platforms.find((entry) => entry.platform === 'windows');

    expect(android.artifact.filename).toBe(APK_NAME);
    expect(android.artifact.url).toBe(APK_URL);
    expect(android.artifact.sizeBytes).toBeGreaterThan(0);
    expect(android.artifact.sha256).toMatch(/^[0-9a-f]{64}$/);

    expect(windows.artifact.filename).toBe(EXE_NAME);
    expect(windows.artifact.url).toBe(EXE_PINNED);
    expect(windows.artifact.sizeBytes).toBeGreaterThan(0);
    expect(windows.artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test('current docs do not claim published native artifacts are synchronized with current main', () => {
    expect(provenance.claims.sameBuildAcrossWebAndroidWindowsMainAndTag).toBe(false);
    expect(provenance.claims.synchronizedPublishedArtifacts).toBe(false);
    expect(['stale', 'unknown']).toContain(
      provenance.platforms.find((entry) => entry.platform === 'android').status,
    );
    expect(['stale', 'unknown']).toContain(
      provenance.platforms.find((entry) => entry.platform === 'windows').status,
    );
  });
});

describe('Vercel download redirects', () => {
  test('APK redirect routes point to v25.0.4/app-debug.apk', () => {
    const vercel = JSON.parse(read('vercel.json'));
    const redirects = vercel.redirects || [];
    const legacyApk = redirects.find((entry) => entry.source === APK_LEGACY_ROUTE);
    const directApk = redirects.find((entry) => entry.source === `/download/${APK_NAME}`);

    expect(legacyApk).toBeDefined();
    expect(legacyApk.destination).toBe(APK_URL);
    expect(directApk).toBeDefined();
    expect(directApk.destination).toBe(APK_URL);
  });

  test('Windows EXE redirect routes resolve filename mismatches to the v25.0.4 release asset', () => {
    const vercel = JSON.parse(read('vercel.json'));
    const redirects = vercel.redirects || [];
    for (const source of [
      '/download/VoiceIsolate-Pro-win-x64.exe',
      '/download/VoiceIsolate-Pro-25.0.2-win-x64.exe',
      '/download/VoiceIsolate-Pro-25.0.3-win-x64.exe',
      `/download/${EXE_NAME}`,
    ]) {
      const entry = redirects.find((r) => r.source === source);
      expect(entry).toBeDefined();
      expect(entry.destination).toBe(EXE_PINNED);
    }
    expect(JSON.stringify(redirects)).not.toContain('/releases/latest/download/');
    expect(JSON.stringify(redirects)).not.toContain('v25.0.2-debug-20261219');
  });

  test('unknown APK/EXE names are not catch-all redirected to releases/latest', () => {
    const vercel = JSON.parse(read('vercel.json'));
    const redirects = vercel.redirects || [];
    expect(redirects.some((entry) => String(entry.source).includes(':file'))).toBe(false);
    expect(JSON.stringify(redirects)).not.toContain('/releases/latest/download/:file');
  });

  test('download page labels the v25.0.4 debug APK and unsigned Windows installer honestly', () => {
    const html = read('public/download/index.html');
    expect(html).not.toContain('verified members of GitHub Release v25.0.3');
    expect(html).toContain(`Windows installer: ${TAG}`);
    expect(html).toContain(`Android APK: ${APK_TAG}`);
    expect(html).not.toMatch(/Published release v25\.0\.3/);
    expect(html).toMatch(/debug build/i);
    expect(html).toMatch(/not from Google Play/i);
    expect(html).toMatch(/unsigned/i);
    expect(html).toContain('SmartScreen');
    expect(html).toContain('Electron 42');
    expect(html).toMatch(/end of life/i);
  });

  test('canonical Android URL label names the v25.0.4 release tag', () => {
    const downloads = read('docs/DOWNLOADS.md');
    expect(downloads).toContain(
      `| Android pinned \`${APK_TAG}\` | ${APK_URL} |`,
    );
    expect(downloads).not.toMatch(/Android pinned `v25\.0\.3`/);
    expect(downloads).toContain(`| Windows pinned \`${TAG}\` | ${EXE_PINNED} |`);
  });

  test('explicit version-mismatch installer redirects do not serve a different file via releases/latest', () => {
    const vercel = JSON.parse(read('vercel.json'));
    const redirects = vercel.redirects || [];
    for (const stale of ['25.0.0', '25.0.1']) {
      expect(
        redirects.find((entry) => entry.source === `/download/VoiceIsolate-Pro-${stale}-win-x64.exe`),
      ).toBeUndefined();
    }
    for (const entry of redirects) {
      const sourceVersion = String(entry.source).match(/VoiceIsolate-Pro-(\d+\.\d+\.\d+)-win-x64\.exe/)?.[1];
      if (sourceVersion && String(entry.destination).includes('/releases/latest/')) {
        expect(String(entry.destination).endsWith(`/VoiceIsolate-Pro-${sourceVersion}-win-x64.exe`)).toBe(true);
      }
    }
  });

  test('download/README Android row names v25.0.4, and latest labels are explicit', () => {
    const readme = read('download/README.md');
    expect(readme).toContain(`| Pinned \`${APK_TAG}\` | ${APK_URL} |`);
    expect(readme).not.toMatch(/Pinned `v25\.0\.3` \| https:\/\/github\.com\/[^|]*app-debug\.apk/);
    expect(readme).not.toContain('Latest published release');
    const downloads = read('docs/DOWNLOADS.md');
    expect(downloads).not.toContain('| Android latest |');
    expect(downloads).not.toContain('| Windows latest |');
    expect(downloads).toContain('not `releases/latest`');
  });

  test('behind-counts derive from the provenance audit snapshot, verified against git when history is present', () => {
    const audit = provenance.auditMain;
    expect(audit.sha).toMatch(/^[0-9a-f]{40}$/);
    const counts = audit.behindCounts;
    const platformSync = read('docs/releases/PLATFORM_SYNC.md');
    expect(platformSync).toContain(audit.sha);
    expect(platformSync).toContain(`${counts.reviewedMain} commits after reviewed source`);
    expect(platformSync).toContain(`${counts.androidSource} commits behind audit \`main\` \`${audit.sha.slice(0, 8)}\``);
    expect(platformSync).toContain(`${counts.windowsReleaseNoteSource} commits behind audit \`main\` \`${audit.sha.slice(0, 8)}\``);
    expect(read('docs/DOWNLOADS.md')).toContain(audit.sha);
    expect(read('download/README.md')).toContain(audit.sha);
    // Arithmetic: platform sources are older than reviewed main by the
    // recorded reviewed-main gaps (56 Android / 473 Windows).
    expect(counts.androidSource - counts.reviewedMain).toBe(56);
    expect(counts.windowsReleaseNoteSource - counts.reviewedMain).toBe(473);
    // Computed check only when full history is available. A shallow
    // checkout (CI depth-1, local smoke clones) truncates the commit graph,
    // so rev-list can succeed yet undercount badly even when both endpoint
    // objects are present (observed: 5 instead of the snapshot's 41 for
    // reviewedMain..auditMain, while the full-history count is exactly 41).
    // Missing objects likewise skip rather than fail; the snapshot
    // arithmetic and doc-consistency checks above always run.
    let shallow = true;
    try {
      shallow = execFileSync(
        'git',
        ['rev-parse', '--is-shallow-repository'],
        { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim() !== 'false';
    } catch {
      shallow = true;
    }
    if (!shallow) {
      const android = provenance.platforms.find((entry) => entry.platform === 'android');
      const windows = provenance.platforms.find((entry) => entry.platform === 'windows');
      const cases = [
        [provenance.reviewedMainSha, counts.reviewedMain],
        [android.sourceSha, counts.androidSource],
        // Windows sourceSha is the release-note source commit.
        [windows.sourceSha, counts.windowsReleaseNoteSource],
      ];
      for (const [from, expected] of cases) {
        try {
          // In a full clone the source must be an ancestor of audit main;
          // a non-ancestor means the recorded snapshot is wrong, not that
          // history is missing.
          execFileSync(
            'git',
            ['merge-base', '--is-ancestor', from, audit.sha],
            { cwd: ROOT, stdio: 'ignore' },
          );
        } catch (err) {
          // merge-base exits 1 for a present-but-non-ancestor commit and
          // 128 for a missing object; only the latter may skip.
          if (err && err.status === 1) throw err;
          continue;
        }
        const actual = Number(execFileSync(
          'git',
          ['rev-list', '--count', `${from}..${audit.sha}`],
          { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
        ).trim());
        expect(actual).toBe(expected);
      }
    }
  });

  test('provenance generatedAt is a real UTC timestamp that is not in the future', () => {
    expect(provenance.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
    expect(Date.parse(provenance.generatedAt)).toBeLessThanOrEqual(Date.now());
  });
});
