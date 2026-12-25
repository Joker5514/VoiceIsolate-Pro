/**
 * D5 fail-closed release-cut automation. Never publishes or signs.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

function writeHonestyFixture(dir, downloadHtml) {
  fs.mkdirSync(path.join(dir, 'docs/releases'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public/download'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '25.0.2' }));
  fs.writeFileSync(path.join(dir, 'docs/releases/release-provenance.json'), JSON.stringify({
    productVersion: '25.0.2',
    tag: 'v25.0.3',
    claims: {
      sameBuildAcrossWebAndroidWindowsMainAndTag: false,
      synchronizedPublishedArtifacts: false,
    },
    platforms: [
      { platform: 'web', status: 'unknown' },
      { platform: 'android', status: 'stale' },
      { platform: 'windows', status: 'stale' },
    ],
  }));
  fs.writeFileSync(path.join(dir, 'public/download/index.html'), downloadHtml);
  fs.writeFileSync(path.join(dir, 'docs/DOWNLOADS.md'), 'Android prerelease v25.0.2-debug-20261219');
}

describe('D5 release-cut automation', () => {
  test('package script is wired and refuses publish/sign flags', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['release:cut']).toBe('node scripts/release-cut.mjs');
    const { parseArgs } = await import('../scripts/release-cut.mjs');
    expect(() => parseArgs(['--publish'])).toThrow(/refuses --publish/);
    expect(() => parseArgs(['--sign'])).toThrow(/refuses --sign/);
    expect(() => parseArgs(['--netwrok'])).toThrow(/unknown flag --netwrok/);
    expect(() => parseArgs(['--changelog-out'])).toThrow(/requires a path/);
    expect(parseArgs(['--json', '--network']).network).toBe(true);
  });

  test('download honesty fails closed on a dishonest APK membership claim', async () => {
    const { checkDownloadManifestHonesty } = await import('../scripts/release-cut.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-honesty-'));
    writeHonestyFixture(dir, 'Published release v25.0.3 verified members of GitHub Release v25.0.3');
    fs.writeFileSync(path.join(dir, 'docs/DOWNLOADS.md'), 'Android pinned `v25.0.3`');
    const report = checkDownloadManifestHonesty(dir);
    expect(report.ok).toBe(false);
    expect(report.failures.join('\n')).toMatch(/v25\.0\.3 member|Windows tag|Android prerelease|same-build|repository package version/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('download honesty requires the repository version label, not only the APK tag', async () => {
    const { checkDownloadManifestHonesty } = await import('../scripts/release-cut.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-apk-only-'));
    writeHonestyFixture(
      dir,
      'Windows installer: v25.0.3\nAndroid APK: v25.0.2-debug-20261219\n',
    );
    const report = checkDownloadManifestHonesty(dir);
    expect(report.ok).toBe(false);
    expect(report.failures).toContain('download page must name the repository package version');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('changelog draft lists merged PRs and does not claim a published release', async () => {
    const { changelogFromMergedPrs } = await import('../scripts/release-cut.mjs');
    const draft = changelogFromMergedPrs([
      { number: 1070, title: 'C2 desktop auto-update' },
      { number: 1069, title: 'C3 stale downloads' },
    ]);
    expect(draft).toMatch(/#1070 C2 desktop auto-update/);
    expect(draft).toMatch(/not a published release note/);
    expect(draft).not.toMatch(/gh release create|codesign|signtool/);
  });

  test('changelog range keeps only PRs whose merge commit is after the tag', async () => {
    const { filterPrsMergedSinceTag, parseFirstParentChangelog } = await import('../scripts/release-cut.mjs');
    const kept = filterPrsMergedSinceTag([
      { number: 900, title: 'before tag', mergeCommit: { oid: 'aaa' } },
      { number: 1075, title: 'after tag', mergeCommit: { oid: 'bbb' } },
    ], new Set(['bbb', 'ccc']));
    expect(kept.map((pr) => pr.number)).toEqual([1075]);

    const parsed = parseFirstParentChangelog([
      'Merge pull request #1075 from Joker5514/d1-android-desktop-completion-parse',
      'fix(test): squash landed (#1074)',
      'chore: direct commit without a PR number',
    ]);
    expect(parsed.prs.map((pr) => pr.number)).toEqual([1075, 1074]);
    expect(parsed.unmatched).toEqual(['chore: direct commit without a PR number']);
  });

  test('changelog output cannot overwrite provenance and stays inside the repo', async () => {
    const { resolveChangelogOut, runReleaseCut } = await import('../scripts/release-cut.mjs');
    expect(() => resolveChangelogOut(ROOT, 'docs/releases/release-provenance.json'))
      .toThrow(/must not overwrite release-provenance/);
    expect(() => resolveChangelogOut(ROOT, '../outside.md'))
      .toThrow(/must stay inside the repository/);

    const provenance = path.join(ROOT, 'docs/releases/release-provenance.json');
    const before = fs.readFileSync(provenance);
    const report = runReleaseCut({ changelogOut: 'docs/releases/release-provenance.json' });
    expect(report.ok).toBe(false);
    expect(report.steps.find((step) => step.name === 'provenance-unmodified').ok).toBe(false);
    expect(fs.readFileSync(provenance).equals(before)).toBe(true);
  });

  test('changelog output is restricted to a .md draft under docs/releases', async () => {
    const { resolveChangelogOut, parseArgs } = await import('../scripts/release-cut.mjs');
    expect(resolveChangelogOut(ROOT, 'docs/releases/CHANGELOG_DRAFT.md'))
      .toBe(path.join(ROOT, 'docs/releases/CHANGELOG_DRAFT.md'));
    for (const bad of [
      'package.json',
      'README.md',
      'docs/CHANGELOG_DRAFT.md',
      'docs/releases/release-provenance.json',
      'docs/releases/draft.json',
      'docs/releases/../DOWNLOADS.md',
      'scripts/release-cut.mjs',
    ]) {
      expect(() => resolveChangelogOut(ROOT, bad)).toThrow(/docs\/releases|must not overwrite/);
    }
    expect(() => parseArgs(['positional'])).toThrow(/unknown flag positional/);
    expect(() => parseArgs(['-json'])).toThrow(/unknown flag -json/);
    expect(() => parseArgs(['--changelog-out', 'docs/releases/a.md', '--changelog-out', 'docs/releases/b.md']))
      .toThrow(/only once/);
  });

  test('changelog output cannot reach provenance or outside through a symlink', async () => {
    const { resolveChangelogOut } = await import('../scripts/release-cut.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-symlink-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-outside-'));
    try {
      fs.mkdirSync(path.join(dir, 'docs/releases'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'docs/releases/release-provenance.json'), '{}');
      try {
        fs.symlinkSync(
          path.join(dir, 'docs/releases/release-provenance.json'),
          path.join(dir, 'docs/releases/evil.md'),
        );
        fs.symlinkSync(outside, path.join(dir, 'docs/releases/link'), 'dir');
        fs.symlinkSync(
          path.join(outside, 'dangling.md'),
          path.join(dir, 'docs/releases/dangling.md'),
        );
      } catch {
        return; // Symlinks unavailable on this filesystem.
      }
      expect(() => resolveChangelogOut(dir, 'docs/releases/evil.md')).toThrow(/symlink/);
      expect(() => resolveChangelogOut(dir, 'docs/releases/link/escape.md'))
        .toThrow(/\.md file under docs\/releases/);
      expect(() => resolveChangelogOut(dir, 'docs/releases/dangling.md')).toThrow(/symlink/);
      expect(fs.readFileSync(path.join(dir, 'docs/releases/release-provenance.json'), 'utf8')).toBe('{}');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test('changelog file is not written when the changelog step fails', async () => {
    const { runReleaseCut } = await import('../scripts/release-cut.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-nowrite-'));
    try {
      writeHonestyFixture(
        dir,
        'Repository v25.0.2\nWindows installer: v25.0.3\nAndroid APK: v25.0.2-debug-20261219\n',
      );
      // No git repo / tag in the fixture: changelog source is 'none'.
      const report = runReleaseCut({ root: dir, changelogOut: 'docs/releases/CHANGELOG_DRAFT.md' });
      expect(report.ok).toBe(false);
      expect(report.steps.find((step) => step.name === 'changelog-from-merged-prs').ok).toBe(false);
      expect(fs.existsSync(path.join(dir, 'docs/releases/CHANGELOG_DRAFT.md'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('changelog file is written when the changelog step passes', async () => {
    const { runReleaseCut } = await import('../scripts/release-cut.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-write-'));
    try {
      writeHonestyFixture(
        dir,
        'Repository v25.0.2\nWindows installer: v25.0.3\nAndroid APK: v25.0.2-debug-20261219\n',
      );
      const git = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      expect(git(['init', '-q']).status).toBe(0);
      git(['config', 'user.email', 'test@example.invalid']);
      git(['config', 'user.name', 'Release Cut Test']);
      expect(git(['add', '-A']).status).toBe(0);
      expect(git(['commit', '-qm', 'base']).status).toBe(0);
      expect(git(['tag', 'v25.0.3']).status).toBe(0);
      expect(git(['commit', '--allow-empty', '-qm', 'Merge pull request #1077 from test']).status).toBe(0);
      // The fixture merge commit is unknown to gh, so the first-parent
      // git fallback supplies the changelog.
      const report = runReleaseCut({ root: dir, changelogOut: 'docs/releases/CHANGELOG_DRAFT.md' });
      expect(report.steps.find((step) => step.name === 'changelog-from-merged-prs').ok).toBe(true);
      const draft = fs.readFileSync(path.join(dir, 'docs/releases/CHANGELOG_DRAFT.md'), 'utf8');
      expect(draft).toMatch(/#1077/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('live tree leaves provenance bytes unchanged and surfaces checker diagnostics', () => {
    const provenance = path.join(ROOT, 'docs/releases/release-provenance.json');
    const before = fs.readFileSync(provenance);
    const result = spawnSync(process.execPath, ['scripts/release-cut.mjs', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const report = JSON.parse(result.stdout);
    expect(report.publish).toBe(false);
    expect(report.sign).toBe(false);
    const names = report.steps.map((step) => step.name);
    expect(names).toEqual(expect.arrayContaining([
      'version-sync',
      'provenance-schema',
      'provenance-prep',
      'asset-hash-parity',
      'download-manifest-honesty',
      'changelog-from-merged-prs',
      'provenance-unmodified',
    ]));
    expect(report.steps.find((step) => step.name === 'provenance-unmodified').ok).toBe(true);
    expect(fs.readFileSync(provenance).equals(before)).toBe(true);
    if (!report.ok) {
      expect(result.status).not.toBe(0);
      const failed = report.steps.find((step) => !step.ok);
      expect(failed.detail).toBeTruthy();
    } else {
      expect(result.status).toBe(0);
    }
  });

  test('shipping invariants stay in place', () => {
    const defaults = fs.readFileSync(path.join(ROOT, 'src/core/ml-defaults.js'), 'utf8');
    expect(defaults).toMatch(/DEFAULT_ML_MODEL_IDS = Object\.freeze\(\['bsrnn_vocals'\]\)/);
    const htd = fs.readFileSync(path.join(ROOT, 'src/core/Htd11kSeparator.js'), 'utf8');
    expect(htd).toMatch(/defaultEnabled: false/);
    const asr = fs.readFileSync(path.join(ROOT, 'src/core/AsrWorkerCore.js'), 'utf8');
    expect(asr).toMatch(/getItem\?\.\(ASR_OPT_IN_KEY\) === '1'/);
    const sortformer = fs.readFileSync(path.join(ROOT, 'src/core/SortformerDiarization.js'), 'utf8');
    expect(sortformer).toMatch(/optInKey:'vip-sortformer-diarization'/);
  });
});
