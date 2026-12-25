#!/usr/bin/env node
/**
 * Fail-closed release-cut prep. Verifies version sync, provenance prep,
 * platform asset-hash parity, download-manifest honesty, and a changelog
 * drafted from merged PRs. Never publishes, signs, tags, or rewrites
 * provenance JSON.
 *
 * Usage:
 *   node scripts/release-cut.mjs
 *   node scripts/release-cut.mjs --json
 *   node scripts/release-cut.mjs --network
 *   node scripts/release-cut.mjs --changelog-out docs/releases/CHANGELOG_DRAFT.md
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORBIDDEN_FLAGS = new Set(['--publish', '--sign', '--deploy', '--upload', '--tag', '--release']);

export function parseArgs(argv) {
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  for (const flag of flags) {
    if (FORBIDDEN_FLAGS.has(flag)) {
      const err = new Error(`release-cut refuses ${flag}: publishing and signing are out of scope`);
      err.code = 'RELEASE_CUT_FORBIDDEN';
      throw err;
    }
  }
  const outIdx = argv.indexOf('--changelog-out');
  return {
    json: flags.has('--json'),
    network: flags.has('--network'),
    changelogOut: outIdx >= 0 ? argv[outIdx + 1] : null,
  };
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function checkDownloadManifestHonesty(root = ROOT) {
  const failures = [];
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const provenance = JSON.parse(read('docs/releases/release-provenance.json'));
  const download = read('public/download/index.html');
  const downloadsDoc = read('docs/DOWNLOADS.md');
  const version = pkg.version;
  const tag = provenance.tag;
  const apkTag = 'v25.0.2-debug-20261219';

  const need = (ok, message) => { if (!ok) failures.push(message); };
  need(provenance.productVersion === version, 'provenance productVersion must match package.json');
  need(download.includes(`Repository v${version}`) || download.includes(`v${version}`), 'download page must name the repository package version');
  need(download.includes(`Windows installer: ${tag}`), 'download page must name the Windows tag separately');
  need(download.includes(`Android APK: ${apkTag}`), 'download page must name the Android prerelease separately');
  need(!download.includes('verified members of GitHub Release v25.0.3'), 'download page must not claim the APK is a v25.0.3 member');
  need(!download.includes('Published release v25.0.3'), 'download page must not imply both native downloads belong to v25.0.3');
  need(downloadsDoc.includes(apkTag), 'docs/DOWNLOADS.md must name the Android prerelease tag');
  need(!/Android pinned `v25\.0\.3`/.test(downloadsDoc), 'docs/DOWNLOADS.md must not label the Android APK as a v25.0.3 asset');
  need(provenance.claims?.sameBuildAcrossWebAndroidWindowsMainAndTag !== true
    || (provenance.platforms || []).every((p) => p.status === 'current'),
  'same-build claim cannot be true while any platform is not current');
  need(provenance.claims?.synchronizedPublishedArtifacts !== true
    || (provenance.platforms || []).every((p) => p.status === 'current'),
  'synchronized-artifacts claim cannot be true while any platform is not current');
  return { ok: failures.length === 0, failures };
}

export function changelogFromMergedPrs(prs, { sinceTag = 'v25.0.3' } = {}) {
  const lines = [
    `# Changelog draft since ${sinceTag}`,
    '',
    'Generated from merged pull requests. This draft is not a published release note.',
    '',
  ];
  if (!prs.length) {
    lines.push('_No merged pull requests were listed._', '');
    return lines.join('\n');
  }
  for (const pr of prs) {
    const num = pr.number != null ? `#${pr.number}` : '';
    const title = String(pr.title || '').trim() || '(untitled)';
    lines.push(`- ${num} ${title}`.replace(/\s+/g, ' ').trim());
  }
  lines.push('');
  return lines.join('\n');
}

export function listMergedPrs({ root = ROOT, sinceTag = 'v25.0.3' } = {}) {
  const gh = spawnSync('gh', [
    'pr', 'list',
    '--repo', 'Joker5514/VoiceIsolate-Pro',
    '--state', 'merged',
    '--base', 'main',
    '--limit', '200',
    '--json', 'number,title,mergedAt,mergeCommit',
  ], { cwd: root, encoding: 'utf8' });
  if (gh.status === 0) {
    try {
      const prs = JSON.parse(gh.stdout || '[]');
      if (Array.isArray(prs)) return { source: 'gh', prs };
    } catch {
      // Fall through to git log.
    }
  }
  const git = spawnSync('git', [
    'log', `${sinceTag}..HEAD`, '--merges', '--pretty=format:%s',
  ], { cwd: root, encoding: 'utf8' });
  if (git.status !== 0) {
    return { source: 'none', prs: [], error: (git.stderr || gh.stderr || 'unable to list merged PRs').trim() };
  }
  const prs = String(git.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((title) => {
      const match = title.match(/#(\d+)/);
      return { number: match ? Number(match[1]) : null, title };
    });
  return { source: 'git', prs };
}

function runNode(script, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: process.env,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
  };
}

export function runReleaseCut(options = {}) {
  const provenancePath = path.join(ROOT, 'docs/releases/release-provenance.json');
  const beforeHash = sha256File(provenancePath);
  const steps = [];

  const record = (name, result) => {
    steps.push({
      name,
      ok: result.ok === true,
      status: result.status ?? (result.ok ? 0 : 1),
      detail: result.detail || null,
    });
  };

  record('version-sync', runNode('scripts/check-version-sync.cjs'));
  record('provenance-schema', runNode('scripts/validate-release-provenance.mjs'));
  record('provenance-prep', runNode('scripts/provenance-prep-report.mjs'));
  record('asset-hash-parity', runNode('scripts/hash-platform-assets.mjs'));

  const honesty = checkDownloadManifestHonesty(ROOT);
  record('download-manifest-honesty', {
    ok: honesty.ok,
    status: honesty.ok ? 0 : 1,
    detail: honesty.failures,
  });

  const listed = listMergedPrs({ root: ROOT });
  const changelog = changelogFromMergedPrs(listed.prs);
  record('changelog-from-merged-prs', {
    ok: listed.source !== 'none' && listed.prs.length > 0,
    status: listed.source !== 'none' && listed.prs.length > 0 ? 0 : 1,
    detail: { source: listed.source, count: listed.prs.length, error: listed.error || null },
  });

  if (options.network) {
    record('downloads-validate-network', runNode('scripts/validate-download-links.mjs'));
  }

  const afterHash = sha256File(provenancePath);
  record('provenance-unmodified', {
    ok: beforeHash === afterHash,
    status: beforeHash === afterHash ? 0 : 1,
    detail: { beforeHash, afterHash },
  });

  if (options.changelogOut) {
    const dest = path.isAbsolute(options.changelogOut)
      ? options.changelogOut
      : path.join(ROOT, options.changelogOut);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, changelog);
  }

  const ok = steps.every((step) => step.ok);
  return {
    ok,
    publish: false,
    sign: false,
    steps,
    changelog,
    honesty,
  };
}

const invoked = process.argv[1] && path.normalize(path.resolve(process.argv[1]));
if (invoked && path.normalize(fileURLToPath(import.meta.url)) === invoked) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[release-cut] ${err.message}`);
    process.exit(2);
  }
  const report = runReleaseCut(options);
  if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('[release-cut] fail-closed prep; publish=false sign=false');
    for (const step of report.steps) {
      console.log(`[release-cut] ${step.ok ? 'OK' : 'FAIL'} ${step.name}`);
      if (!step.ok && step.detail) console.log(`  ${typeof step.detail === 'string' ? step.detail : JSON.stringify(step.detail)}`);
    }
    console.log(report.changelog);
    console.log(report.ok ? '[release-cut] OK' : '[release-cut] FAILED');
  }
  process.exit(report.ok ? 0 : 2);
}
