/**
 * D5 fail-closed release-cut automation. Never publishes or signs.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

describe('D5 release-cut automation', () => {
  test('package script is wired and refuses publish/sign flags', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['release:cut']).toBe('node scripts/release-cut.mjs');
    const { parseArgs } = await import('../scripts/release-cut.mjs');
    expect(() => parseArgs(['--publish'])).toThrow(/refuses --publish/);
    expect(() => parseArgs(['--sign'])).toThrow(/refuses --sign/);
    expect(parseArgs(['--json', '--network']).network).toBe(true);
  });

  test('download honesty fails closed on a dishonest APK membership claim', async () => {
    const { checkDownloadManifestHonesty } = await import('../scripts/release-cut.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-d5-honesty-'));
    fs.mkdirSync(path.join(dir, 'docs/releases'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'public/download'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '25.0.2' }));
    fs.writeFileSync(path.join(dir, 'docs/releases/release-provenance.json'), JSON.stringify({
      productVersion: '25.0.2',
      tag: 'v25.0.3',
      claims: {
        sameBuildAcrossWebAndroidWindowsMainAndTag: true,
        synchronizedPublishedArtifacts: false,
      },
      platforms: [
        { platform: 'web', status: 'unknown' },
        { platform: 'android', status: 'stale' },
        { platform: 'windows', status: 'stale' },
      ],
    }));
    fs.writeFileSync(path.join(dir, 'public/download/index.html'), 'Published release v25.0.3 verified members of GitHub Release v25.0.3');
    fs.writeFileSync(path.join(dir, 'docs/DOWNLOADS.md'), 'Android pinned `v25.0.3`');
    const report = checkDownloadManifestHonesty(dir);
    expect(report.ok).toBe(false);
    expect(report.failures.join('\n')).toMatch(/v25\.0\.3 member|Windows tag|Android prerelease|same-build/);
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

  test('current tree fails closed and leaves provenance bytes unchanged', () => {
    const provenance = path.join(ROOT, 'docs/releases/release-provenance.json');
    const before = fs.readFileSync(provenance);
    const result = spawnSync(process.execPath, ['scripts/release-cut.mjs', '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(result.status).not.toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.publish).toBe(false);
    expect(report.sign).toBe(false);
    expect(report.ok).toBe(false);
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
    const prep = report.steps.find((step) => step.name === 'provenance-prep');
    const hashes = report.steps.find((step) => step.name === 'asset-hash-parity');
    expect(prep.ok && hashes.ok).toBe(false);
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
