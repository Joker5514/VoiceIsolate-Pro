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
const ALLOWED_FLAGS = new Set(['--json', '--network', '--changelog-out']);
const PROVENANCE_REL = 'docs/releases/release-provenance.json';

export function parseArgs(argv) {
  const flags = new Set();
  let changelogOut = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (FORBIDDEN_FLAGS.has(arg)) {
      const err = new Error(`release-cut refuses ${arg}: publishing and signing are out of scope`);
      err.code = 'RELEASE_CUT_FORBIDDEN';
      throw err;
    }
    if (!ALLOWED_FLAGS.has(arg)) {
      const err = new Error(`release-cut refuses unknown flag ${arg}`);
      err.code = 'RELEASE_CUT_BAD_ARGS';
      throw err;
    }
    if (arg === '--changelog-out') {
      if (changelogOut !== null) {
        const err = new Error('release-cut accepts --changelog-out only once');
        err.code = 'RELEASE_CUT_BAD_ARGS';
        throw err;
      }
      changelogOut = argv[i + 1];
      if (!changelogOut || changelogOut.startsWith('-')) {
        const err = new Error('release-cut requires a path after --changelog-out');
        err.code = 'RELEASE_CUT_BAD_ARGS';
        throw err;
      }
      i += 1;
    }
    flags.add(arg);
  }
  return {
    json: flags.has('--json'),
    network: flags.has('--network'),
    changelogOut,
  };
}

export function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function checkDownloadManifestHonesty(root = ROOT) {
  const failures = [];
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  const pkg = JSON.parse(read('package.json'));
  const provenance = JSON.parse(read(PROVENANCE_REL));
  const download = read('public/download/index.html');
  const downloadsDoc = read('docs/DOWNLOADS.md');
  const version = pkg.version;
  const tag = provenance.tag;
  const apkTag = 'v25.0.2-debug-20261219';

  const need = (ok, message) => { if (!ok) failures.push(message); };
  need(provenance.productVersion === version, 'provenance productVersion must match package.json');
  need(download.includes(`Repository v${version}`), 'download page must name the repository package version');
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

export function mergedCommitOidsSinceTag(root, sinceTag) {
  const git = spawnSync('git', ['rev-list', `${sinceTag}..HEAD`], {
    cwd: root,
    encoding: 'utf8',
  });
  if (git.status !== 0) {
    return { ok: false, oids: new Set(), error: (git.stderr || `unable to resolve ${sinceTag}..HEAD`).trim() };
  }
  return {
    ok: true,
    oids: new Set(String(git.stdout || '').split('\n').map((line) => line.trim()).filter(Boolean)),
  };
}

export function filterPrsMergedSinceTag(prs, commitOids) {
  return (prs || []).filter((pr) => {
    const oid = pr?.mergeCommit?.oid || pr?.mergeCommitOid || null;
    return Boolean(oid && commitOids.has(oid));
  });
}

export function parseFirstParentChangelog(subjects) {
  const prs = [];
  const unmatched = [];
  for (const raw of subjects || []) {
    const title = String(raw || '').trim();
    if (!title) continue;
    const merge = title.match(/^Merge pull request #(\d+)\b/);
    const squash = title.match(/\(#(\d+)\)\s*$/);
    const number = merge ? Number(merge[1]) : squash ? Number(squash[1]) : null;
    if (number == null) unmatched.push(title);
    else prs.push({ number, title });
  }
  return { prs, unmatched };
}

const CHANGELOG_DIR_REL = 'docs/releases';

function badPath(message) {
  const err = new Error(message);
  err.code = 'RELEASE_CUT_BAD_PATH';
  return err;
}

export function resolveChangelogOut(root, changelogOut) {
  const dest = path.resolve(root, changelogOut);
  const provenance = path.resolve(root, PROVENANCE_REL);
  const relative = path.relative(root, dest);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw badPath('changelog output must stay inside the repository');
  }
  if (dest === provenance) {
    throw badPath('changelog output must not overwrite release-provenance.json');
  }
  // Only a Markdown draft under docs/releases/ may be written; anything else
  // in the repo (package.json, sources, docs elsewhere) is off limits.
  const relPosix = relative.split(path.sep).join('/');
  if (!relPosix.startsWith(`${CHANGELOG_DIR_REL}/`) || !relPosix.endsWith('.md')) {
    throw badPath('changelog output must be a .md file under docs/releases/');
  }
  // Resolve symlinks on the destination and its existing ancestors so an
  // in-repo symlink cannot redirect the write onto provenance or outside
  // docs/releases/.
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    throw badPath('changelog output must stay inside the repository');
  }
  try {
    if (fs.lstatSync(dest).isSymbolicLink()) {
      throw badPath('changelog output must not be a symlink');
    }
  } catch (err) {
    if (err.code === 'RELEASE_CUT_BAD_PATH') throw err;
    // Destination does not exist yet; ancestors are checked below.
  }
  let existing = dest;
  const remainder = [];
  while (!fs.existsSync(existing)) {
    remainder.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  const realDest = path.join(fs.realpathSync(existing), ...remainder);
  const realRelative = path.relative(realRoot, realDest).split(path.sep).join('/');
  if (realDest === path.join(realRoot, PROVENANCE_REL)) {
    throw badPath('changelog output must not overwrite release-provenance.json');
  }
  if (!realRelative.startsWith(`${CHANGELOG_DIR_REL}/`) || !realRelative.endsWith('.md')) {
    throw badPath('changelog output must be a .md file under docs/releases/');
  }
  return dest;
}

export function listMergedPrs({ root = ROOT, sinceTag = 'v25.0.3' } = {}) {
  const range = mergedCommitOidsSinceTag(root, sinceTag);
  if (!range.ok) {
    return { source: 'none', prs: [], error: range.error };
  }

  const gh = spawnSync('gh', [
    'api', '--paginate', '--slurp',
    'repos/Joker5514/VoiceIsolate-Pro/pulls?state=closed&base=main&per_page=100',
  ], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000 });
  if (gh.status === 0) {
    try {
      const pages = JSON.parse(gh.stdout || '[]');
      const listed = (Array.isArray(pages) ? pages.flat() : [])
        .filter((pr) => pr && pr.merged_at)
        .map((pr) => ({
          number: pr.number,
          title: pr.title,
          mergedAt: pr.merged_at,
          mergeCommit: { oid: pr.merge_commit_sha || null },
        }));
      const inRange = filterPrsMergedSinceTag(listed, range.oids);
      if (inRange.length) return { source: 'gh', prs: inRange };
      // Zero in-range PRs from gh while HEAD is past the tag is not proof of
      // an empty changelog (wrong repo/auth scope looks the same); fall
      // through to the first-parent git log, which fails closed on any
      // unmatched commit.
    } catch {
      // Fall through to git log.
    }
  }

  const git = spawnSync('git', [
    'log', `${sinceTag}..HEAD`, '--first-parent', '--pretty=format:%s',
  ], { cwd: root, encoding: 'utf8' });
  if (git.status !== 0) {
    return { source: 'none', prs: [], error: (git.stderr || gh.stderr || 'unable to list merged PRs').trim() };
  }
  const parsed = parseFirstParentChangelog(String(git.stdout || '').split('\n'));
  if (parsed.unmatched.length) {
    return {
      source: 'none',
      prs: [],
      error: `git fallback cannot produce a complete PR list; unmatched first-parent commits: ${parsed.unmatched.slice(0, 5).join(' | ')}`,
    };
  }
  return { source: 'git', prs: parsed.prs };
}

function runNode(script, args = [], root = ROOT) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: root,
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

function checkerDetail(result) {
  const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
  return text || null;
}

export function runReleaseCut(options = {}) {
  const root = options.root || ROOT;
  const provenancePath = path.join(root, PROVENANCE_REL);
  const beforeHash = sha256File(provenancePath);
  const steps = [];

  const record = (name, result) => {
    steps.push({
      name,
      ok: result.ok === true,
      status: result.status ?? (result.ok ? 0 : 1),
      detail: result.detail ?? (result.ok ? null : checkerDetail(result)),
    });
  };

  record('version-sync', runNode('scripts/check-version-sync.cjs', [], root));
  record('provenance-schema', runNode('scripts/validate-release-provenance.mjs', [], root));
  record('provenance-prep', runNode('scripts/provenance-prep-report.mjs', [], root));
  record('asset-hash-parity', runNode('scripts/hash-platform-assets.mjs', [], root));

  const honesty = checkDownloadManifestHonesty(root);
  record('download-manifest-honesty', {
    ok: honesty.ok,
    status: honesty.ok ? 0 : 1,
    detail: honesty.failures,
  });

  const listed = listMergedPrs({ root });
  const changelog = changelogFromMergedPrs(listed.prs);
  const changelogOk = listed.source !== 'none' && listed.prs.length > 0;
  record('changelog-from-merged-prs', {
    ok: changelogOk,
    status: changelogOk ? 0 : 1,
    detail: { source: listed.source, count: listed.prs.length, error: listed.error || null },
  });

  if (options.network) {
    record('downloads-validate-network', runNode('scripts/validate-download-links.mjs', [], root));
  }

  let changelogError = null;
  if (options.changelogOut) {
    try {
      const dest = resolveChangelogOut(root, options.changelogOut);
      if (!changelogOk) {
        // Never leave a draft behind from a failed changelog step (including
        // source 'none'): a stale draft reads as a real release note.
        throw badPath('changelog not written: changelog-from-merged-prs step failed');
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, changelog);
    } catch (err) {
      changelogError = err;
    }
  }

  const afterHash = sha256File(provenancePath);
  record('provenance-unmodified', {
    ok: beforeHash === afterHash && !changelogError,
    status: beforeHash === afterHash && !changelogError ? 0 : 1,
    detail: {
      beforeHash,
      afterHash,
      changelogError: changelogError ? changelogError.message : null,
    },
  });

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
  let report;
  try {
    report = runReleaseCut(options);
  } catch (err) {
    if (options.json) {
      console.log(JSON.stringify({ ok: false, publish: false, sign: false, error: err.message }, null, 2));
    } else {
      console.error(`[release-cut] FAILED ${err.message}`);
    }
    process.exit(2);
  }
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
