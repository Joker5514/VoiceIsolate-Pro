#!/usr/bin/env node
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const REPO = 'Joker5514/VoiceIsolate-Pro';
const GITHUB_API = `https://api.github.com/repos/${REPO}`;
const PROD = 'https://voice-isolate-pro.vercel.app';
const TIMEOUT_MS = 15_000;
const RETRIES = 2;
// Optional GitHub API credential. Anonymous calls are limited to 60 requests
// per hour per IP, which shared CI/sandbox egress addresses routinely exhaust.
// GITHUB_TOKEN is the GitHub Actions standard; GH_TOKEN is accepted as the
// gh CLI spelling. The header is only ever sent to api.github.com.
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const provenanceDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/releases/release-provenance.json'), 'utf8'));
const version = pkg.version;
const tag = provenanceDoc.tag;
// v25.0.4 ships the debug APK and the Windows installer on the same release tag.
const apkTag = `v${version}`;
const apkName = 'app-debug.apk';
const legacyApkRouteName = 'VoiceIsolate-Pro-android-debug.apk';
const exeName = `VoiceIsolate-Pro-${version}-win-x64.exe`;
const pinnedApk = `https://github.com/${REPO}/releases/download/${apkTag}/${apkName}`;
const pinnedExe = `https://github.com/${REPO}/releases/download/${tag}/${exeName}`;
const latestApk = pinnedApk;
// Pinned to the release tag: releases/latest stays on the previous published release until v25.0.4 is published.
const latestExe = pinnedExe;

function fail(message) {
  throw new Error(message);
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function requestHeaders(url, extra = {}) {
  const target = new URL(url);
  const out = {
    'User-Agent': 'VoiceIsolate-Pro-download-validator',
    ...extra,
  };
  if (target.hostname === 'api.github.com') {
    out.Accept = out.Accept || 'application/vnd.github+json';
    if (GITHUB_TOKEN) {
      out.Authorization = `Bearer ${GITHUB_TOKEN}`;
    }
  }
  return out;
}

async function request(url, options = {}, label = url) {
  let lastError;
  for (let attempt = 1; attempt <= RETRIES + 1; attempt++) {
    try {
      const response = await fetch(url, {
        ...options,
        headers: requestHeaders(url, options.headers || {}),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return response;
    } catch (error) {
      lastError = error;
      if (attempt <= RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 350 * attempt));
      }
    }
  }
  fail(`${label}: request failed after retries: ${lastError?.message || lastError}`);
}

function assertRouteStatus(response, label) {
  assert(response.status >= 200 && response.status < 400, `${label}: HTTP ${response.status}`);
}

function assetByName(release, name) {
  const asset = release.assets?.find((entry) => entry.name === name);
  assert(asset, `GitHub release ${release.tag_name} is missing ${name}`);
  assert(asset.state === 'uploaded', `${name}: expected uploaded state, got ${asset.state}`);
  assert(Number.isInteger(asset.size) && asset.size > 0, `${name}: invalid size ${asset.size}`);
  assert(/^sha256:[0-9a-f]{64}$/.test(asset.digest || ''), `${name}: missing/invalid SHA-256 digest`);
  return asset;
}

async function describeGitHubFailure(response) {
  let detail = '';
  try {
    const body = await response.json();
    if (body?.message) detail = `: ${body.message}`;
  } catch {
    // Error bodies are not always JSON; the status alone is still useful.
  }
  const remaining = response.headers.get('x-ratelimit-remaining');
  const reset = Number(response.headers.get('x-ratelimit-reset'));
  const resetHint = Number.isFinite(reset) && reset > 0
    ? `; resets ${new Date(reset * 1000).toISOString()}`
    : '';

  if (response.status === 401) {
    return `GitHub latest release API: HTTP 401 — rejected the configured GITHUB_TOKEN/GH_TOKEN${detail}`;
  }
  if (response.status === 403 && remaining === '0') {
    return `GitHub latest release API: HTTP 403 — ${GITHUB_TOKEN ? 'the token' : 'anonymous requests'} hit the GitHub API rate limit (x-ratelimit-remaining: 0${resetHint})${detail}. Set GITHUB_TOKEN (or GH_TOKEN) to a token with read access to this public repository, or re-run after the reset.`;
  }
  return `GitHub latest release API: HTTP ${response.status}${detail}`;
}

async function validateGitHubRelease() {
  // Look up the provenance tag directly (drafts are invisible to this endpoint until published).
  const response = await request(`${GITHUB_API}/releases/tags/${tag}`, {}, `GitHub release ${tag} API`);
  if (!response.ok) fail(await describeGitHubFailure(response));
  const release = await response.json();
  assert(release.tag_name === tag, `Release ${release.tag_name} does not match provenance tag ${tag}`);
  assert(provenanceDoc.productVersion === version, 'release-provenance productVersion does not match package.json');
  assert(release.draft === false, `Release ${tag} must not be draft`);
  assert(release.prerelease === false, `Release ${tag} must not be prerelease`);

  const apk = assetByName(release, apkName);
  const exe = assetByName(release, exeName);

  assert(apk.browser_download_url === pinnedApk, `${apkName}: unexpected pinned URL`);
  assert(exe.browser_download_url === pinnedExe, `${exeName}: unexpected pinned URL`);
  assert(apk.content_type === 'application/vnd.android.package-archive', `${apkName}: unexpected content type ${apk.content_type}`);
  assert(
    ['application/x-msdownload', 'application/octet-stream'].includes(exe.content_type),
    `${exeName}: unexpected content type ${exe.content_type}`,
  );

  return { release, apk, exe };
}

function validateRepositoryReferences({ apk, exe }) {
  const currentDocs = [
    'README.md',
    'download/README.md',
    'docs/DOWNLOADS.md',
    'docs/guides/ANDROID.md',
    'docs/guides/electron-desktop.md',
    'docs/releases/PLATFORM_SYNC.md',
    'public/download/index.html',
  ];

  const combined = currentDocs.map((rel) => `\n--- ${rel} ---\n${read(rel)}`).join('\n');
  for (const required of [latestApk, pinnedApk, latestExe, pinnedExe]) {
    assert(combined.includes(required), `Current documentation does not contain required URL: ${required}`);
  }

  for (const rel of currentDocs) {
    const text = read(rel);
    assert(
      !text.includes('/releases/download/v24.0.0/'),
      `${rel}: current documentation must not foreground v24.0.0 direct downloads; use the Releases archive instead`,
    );
  }

  const publicDownload = read('public/download/index.html');
  // The download page ships inside the Windows installer, so it cannot carry that
  // installer's own hash. Sizes/digests live in release-provenance.json and the release notes.
  assert(publicDownload.includes('release notes'), 'Download page must point to the release notes for byte size and SHA-256');

  const vercel = JSON.parse(read('vercel.json'));
  const redirects = Array.isArray(vercel.redirects) ? vercel.redirects : [];
  const expected = new Map([
    [`/download/${legacyApkRouteName}`, pinnedApk],
    [`/download/${apkName}`, pinnedApk],
    [`/download/${exeName}`, pinnedExe],
    ['/download/VoiceIsolate-Pro-win-x64.exe', pinnedExe],
    ['/download/VoiceIsolate-Pro-25.0.2-win-x64.exe', pinnedExe],
    ['/download/VoiceIsolate-Pro-25.0.3-win-x64.exe', pinnedExe],
  ]);
  for (const [source, destination] of expected) {
    const match = redirects.find((entry) => entry.source === source);
    assert(match, `vercel.json is missing redirect ${source}`);
    assert(match.destination === destination, `${source}: redirect destination is stale`);
  }
  for (const entry of redirects) {
    assert(
      !String(entry.source || '').includes(':file'),
      `vercel.json catch-all download redirect ${entry.source} can send unknown names to releases/latest`,
    );
    assert(
      !String(entry.destination || '').includes('/releases/latest/download/:file'),
      `vercel.json redirect ${entry.source} still interpolates an unchecked latest asset name`,
    );
    // A source naming installer version X must not silently serve a
    // different-version file via releases/latest (the removed 25.0.0/25.0.1
    // -> 25.0.2 redirects). A mismatch is only honest when pinned to the
    // tag matching the source version (25.0.3 name -> v25.0.3 tag, whose
    // asset filename still says 25.0.2).
    const sourceVersion = String(entry.source || '').match(/VoiceIsolate-Pro-(\d+\.\d+\.\d+)-win-x64\.exe/)?.[1];
    if (sourceVersion && String(entry.destination || '').includes('/releases/latest/')) {
      assert(
        String(entry.destination).endsWith(`/VoiceIsolate-Pro-${sourceVersion}-win-x64.exe`),
        `vercel.json redirect ${entry.source} names ${sourceVersion} but serves a different-version file via releases/latest`,
      );
    }
  }
  assert(
    !publicDownload.includes('verified members of GitHub Release v25.0.3'),
    'Download page must not claim the current APK is a member of v25.0.3',
  );
  assert(
    publicDownload.includes(`Windows installer: ${tag}`)
      && publicDownload.includes(`Android APK: ${apkTag}`),
    'Download page header must name the Windows tag and the Android tag separately',
  );
  assert(/debug build/i.test(publicDownload) && /not from Google Play/i.test(publicDownload),
    'Download page must label the APK as a debug build, not from Google Play');
  assert(/unsigned/i.test(publicDownload) && /SmartScreen/.test(publicDownload),
    'Download page must label the Windows installer unsigned and mention SmartScreen');
  assert(/Electron 42/.test(publicDownload) && /end of life/i.test(publicDownload),
    'Download page must say the desktop app runs on Electron 42, which is end of life');
  assert(
    !publicDownload.includes('Published release v25.0.3'),
    'Download page header must not imply both native downloads belong to v25.0.3',
  );

  const downloadsDoc = read('docs/DOWNLOADS.md');
  assert(
    downloadsDoc.includes(`| Android pinned \`${apkTag}\` | ${pinnedApk} |`),
    `docs/DOWNLOADS.md must label the Android pinned URL with ${apkTag}`,
  );
  assert(
    !/Android pinned `v25\.0\.3`/.test(downloadsDoc),
    'docs/DOWNLOADS.md must not label the Android APK as a v25.0.3 asset',
  );
  assert(
    downloadsDoc.includes(`| Windows pinned \`${tag}\` | ${pinnedExe} |`),
    `docs/DOWNLOADS.md must keep the Windows pinned URL on ${tag}`,
  );
  const downloadReadme = read('download/README.md');
  assert(
    downloadReadme.includes(`| Pinned \`${apkTag}\` | ${pinnedApk} |`),
    `download/README.md must label the Android pinned URL with ${apkTag}`,
  );
  assert(
    !/Pinned `v25\.0\.3` \| https:\/\/github\.com\/[^|]*app-debug\.apk/.test(downloadReadme),
    'download/README.md must not label the Android APK as a v25.0.3 asset',
  );
  assert(
    !downloadReadme.includes('Latest published release'),
    'download/README.md must not call v25.0.3 the latest published release while the Android prerelease is newer',
  );
  assert(
    !downloadsDoc.includes('| Android latest |') && !downloadsDoc.includes('| Windows latest |'),
    'docs/DOWNLOADS.md must name the pinned release tags instead of bare latest labels',
  );

  const provenance = JSON.parse(read('docs/releases/release-provenance.json'));
  assert(provenance.productVersion === version, 'release-provenance productVersion does not match package.json');
  assert(provenance.tag === tag, 'release-provenance tag does not match the published release tag');
  // Behind-counts in docs are derived from the provenance audit snapshot,
  // not hard-coded here: updating the snapshot is the one place to change.
  const audit = provenance.auditMain;
  assert(audit && /^[0-9a-f]{40}$/.test(audit.sha || ''), 'release-provenance auditMain.sha must be a full git SHA');
  const counts = audit.behindCounts || {};
  for (const key of ['reviewedMain', 'androidSource', 'windowsReleaseNoteSource']) {
    assert(Number.isInteger(counts[key]) && counts[key] >= 0, `release-provenance auditMain.behindCounts.${key} must be a non-negative integer`);
  }
  const auditShort = audit.sha.slice(0, 8);
  const platformSync = read('docs/releases/PLATFORM_SYNC.md');
  assert(platformSync.includes(audit.sha), 'PLATFORM_SYNC.md must quote the provenance auditMain SHA');
  assert(platformSync.includes(`${counts.reviewedMain} commits after reviewed source`), 'PLATFORM_SYNC.md reviewed-source behind-count must match provenance auditMain');
  assert(platformSync.includes(`${counts.androidSource} commits behind audit \`main\` \`${auditShort}\``), 'PLATFORM_SYNC.md Android behind-count must match provenance auditMain');
  assert(platformSync.includes(`${counts.windowsReleaseNoteSource} commits behind audit \`main\` \`${auditShort}\``), 'PLATFORM_SYNC.md Windows behind-count must match provenance auditMain');
  assert(downloadsDoc.includes(audit.sha), 'docs/DOWNLOADS.md must quote the provenance auditMain SHA');
  assert(downloadReadme.includes(audit.sha), 'download/README.md must quote the provenance auditMain SHA');
  assert(publicDownload.includes(auditShort), 'Download page must quote the provenance auditMain short SHA');
  const generatedAtMs = Date.parse(provenance.generatedAt);
  assert(Number.isFinite(generatedAtMs), 'release-provenance generatedAt must be a parseable UTC timestamp');
  assert(generatedAtMs <= Date.now(), `release-provenance generatedAt ${provenance.generatedAt} is in the future`);
  const android = provenance.platforms?.find((entry) => entry.platform === 'android');
  const windows = provenance.platforms?.find((entry) => entry.platform === 'windows');
  assert(android, 'release-provenance is missing android record');
  assert(windows, 'release-provenance is missing windows record');

  for (const [record, asset, expectedName, expectedUrl] of [
    [android, apk, apkName, pinnedApk],
    [windows, exe, exeName, pinnedExe],
  ]) {
    assert(record.artifact?.filename === expectedName, `${record.platform}: provenance filename mismatch`);
    assert(record.artifact?.url === expectedUrl, `${record.platform}: provenance URL mismatch`);
    assert(record.artifact?.sizeBytes === asset.size, `${record.platform}: provenance size does not match GitHub release`);
    assert(record.artifact?.sha256 === asset.digest.slice('sha256:'.length), `${record.platform}: provenance digest does not match GitHub release`);
  }
}

async function validateLiveRoutes() {
  for (const pathname of ['/', '/app/', '/download/']) {
    const response = await request(`${PROD}${pathname}`, { redirect: 'follow' }, `Production ${pathname}`);
    assertRouteStatus(response, `Production ${pathname}`);
    await response.body?.cancel?.();
  }

  for (const [label, url] of [
    ['Android current APK (pinned release tag)', latestApk],
    ['Windows pinned release tag', latestExe],
    ['Android pinned', pinnedApk],
    ['Windows pinned', pinnedExe],
  ]) {
    const response = await request(url, { method: 'HEAD', redirect: 'manual' }, label);
    assertRouteStatus(response, label);
    assert(response.status !== 404, `${label}: download URL returned 404`);
    await response.body?.cancel?.();
  }

  for (const [label, pathname] of [
    ['Vercel Android redirect', `/download/${apkName}`],
    ['Vercel Windows redirect', `/download/${exeName}`],
  ]) {
    const response = await request(`${PROD}${pathname}`, { method: 'HEAD', redirect: 'manual' }, label);
    assertRouteStatus(response, label);
    assert(response.status !== 404, `${label}: route returned 404`);
    await response.body?.cancel?.();
  }
}

async function main() {
  console.log(`[downloads] validating VoiceIsolate Pro ${tag}`);
  console.log(`[downloads] GitHub API auth: ${GITHUB_TOKEN ? 'token' : 'anonymous (60 requests/hour per IP)'}`);
  const observed = await validateGitHubRelease();
  validateRepositoryReferences(observed);
  await validateLiveRoutes();

  console.log(`[downloads] release: ${observed.release.tag_name} (${observed.release.html_url})`);
  console.log(`[downloads] android: ${observed.apk.size} bytes ${observed.apk.digest}`);
  console.log(`[downloads] windows: ${observed.exe.size} bytes ${observed.exe.digest}`);
  console.log('[downloads] repository references, provenance, production routes, and direct download routes: OK');
}

main().catch((error) => {
  console.error(`[downloads] FAIL: ${error?.stack || error}`);
  process.exitCode = 1;
});
