#!/usr/bin/env node
/**
 * Local Electron auto-update harness.
 *
 * 1. Validates the GitHub publish config and latest.yml contract.
 * 2. Serves a synthetic latest.yml + installer bytes on 127.0.0.1.
 * 3. Asks unpackaged Electron + electron-updater to check that feed.
 * 4. Records whether the published GitHub release actually has latest.yml
 *    and the Windows .blockmap. Missing published updater assets are a
 *    reported gap, not a fake pass.
 *
 * No signing keys. No GitHub upload.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  evaluatePublishedReadiness,
  githubBlockmapUrl,
  githubLatestYmlUrl,
  nextPatchVersion,
  parseLatestYml,
  validateLatestYml,
} from './lib/electron-update-feed.mjs';
import { linkProbeNodeModules, resolveElectronLaunch } from './lib/electron-update-launch.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const provenance = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/releases/release-provenance.json'), 'utf8'));
const EXE_NAME = `VoiceIsolate-Pro-${pkg.version}-win-x64.exe`;
// Published artifact name comes from the provenance manifest (its filename
// may embed an older package version than the release tag); fall back to
// the package-derived name only when the manifest does not name one.
const PUBLISHED_EXE_NAME = provenance.platforms
  ?.find((entry) => entry.platform === 'windows')?.artifact?.filename || EXE_NAME;
const OWNER = 'Joker5514';
const REPO = 'VoiceIsolate-Pro';

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sha512Base64(buf) {
  return crypto.createHash('sha512').update(buf).digest('base64');
}

function buildLatestYml({ version, fileName, bytes }) {
  const sha512 = sha512Base64(bytes);
  return [
    `version: ${version}`,
    'files:',
    `  - url: ${fileName}`,
    `    sha512: ${sha512}`,
    `    size: ${bytes.length}`,
    `path: ${fileName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    '',
  ].join('\n');
}

async function head(url) {
  const response = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(15000) });
  return { url, status: response.status, ok: response.ok };
}

async function getText(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000) });
  const text = response.ok ? await response.text() : '';
  return { url, status: response.status, ok: response.ok, text };
}

async function downloadDigest(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(120000) });
  if (!response.ok) {
    return { url, status: response.status, ok: false, sha256: null, sha512: null, sizeBytes: null };
  }
  const sha256 = crypto.createHash('sha256');
  const sha512 = crypto.createHash('sha512');
  let sizeBytes = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      const bytes = Buffer.from(chunk);
      sha256.update(bytes);
      sha512.update(bytes);
      sizeBytes += bytes.length;
    }
  } else {
    const bytes = Buffer.from(await response.arrayBuffer());
    sha256.update(bytes);
    sha512.update(bytes);
    sizeBytes = bytes.length;
  }
  return {
    url,
    status: response.status,
    ok: true,
    sha256: sha256.digest('hex'),
    sha512: sha512.digest('base64'),
    sizeBytes,
  };
}

async function inspectPublishedFeed() {
  const windows = provenance.platforms?.find((entry) => entry.platform === 'windows') || {};
  const latestYmlUrl = githubLatestYmlUrl(OWNER, REPO, provenance.tag);
  const latestYml = await getText(latestYmlUrl);
  const exeUrl = `https://github.com/${OWNER}/${REPO}/releases/download/${provenance.tag}/${PUBLISHED_EXE_NAME}`;
  const exe = await head(exeUrl);
  const blockmap = await head(githubBlockmapUrl(OWNER, REPO, provenance.tag, PUBLISHED_EXE_NAME));
  let manifest = { ok: false, error: latestYml.ok ? null : `latest.yml HTTP ${latestYml.status}` };
  let downloaded = { ok: false, sha256: null, sha512: null, sizeBytes: null };
  let latestYmlDoc = null;
  if (latestYml.ok) {
    try {
      latestYmlDoc = validateLatestYml(parseLatestYml(latestYml.text), { artifactName: PUBLISHED_EXE_NAME });
      const referenced = [];
      for (const file of latestYmlDoc.files) {
        const assetUrl = `https://github.com/${OWNER}/${REPO}/releases/download/${provenance.tag}/${file.url}`;
        referenced.push(await head(assetUrl));
      }
      downloaded = await downloadDigest(exeUrl);
      manifest = {
        ok: referenced.every((entry) => entry.ok),
        version: latestYmlDoc.version,
        files: latestYmlDoc.files.map((file) => file.url),
        referenced,
        error: referenced.every((entry) => entry.ok) ? null : 'latest.yml references a missing release asset',
      };
    } catch (error) {
      manifest = { ok: false, error: error?.message || String(error) };
    }
  }
  const readiness = evaluatePublishedReadiness({
    packageVersion: pkg.version,
    provenanceVersion: windows.version,
    provenanceSha256: windows.artifact?.sha256,
    provenanceSizeBytes: windows.artifact?.sizeBytes,
    latestYmlOk: latestYml.ok,
    manifestOk: manifest.ok,
    manifestError: manifest.error,
    latestYmlDoc,
    artifactName: PUBLISHED_EXE_NAME,
    blockmapOk: blockmap.ok,
    exeOk: exe.ok && downloaded.ok,
    downloadedSha256: downloaded.sha256,
    downloadedSha512: downloaded.sha512,
    downloadedSizeBytes: downloaded.sizeBytes,
  });
  return {
    latestYml: { url: latestYml.url, status: latestYml.status, ok: latestYml.ok },
    blockmap,
    exe,
    downloaded: {
      sha256: downloaded.sha256,
      sha512: downloaded.sha512,
      sizeBytes: downloaded.sizeBytes,
      ok: downloaded.ok,
    },
    manifest,
    readiness,
    ready: readiness.ready,
  };
}

function startFeed(files) {
  const server = http.createServer((req, res) => {
    const name = decodeURIComponent((req.url || '/').split('?')[0].replace(/^\//, ''));
    const body = files.get(name);
    if (!body) {
      res.writeHead(404);
      res.end('missing');
      return;
    }
    res.writeHead(200, {
      'Content-Type': name.endsWith('.yml') ? 'text/yaml' : 'application/octet-stream',
      'Content-Length': body.length,
    });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function runElectronProbe(feedUrl, probeDir) {
  const electronCli = path.join(ROOT, 'node_modules', 'electron', 'cli.js');
  const outPath = path.join(probeDir, 'probe-result.json');
  const env = {
    ...process.env,
    VIP_UPDATE_FEED_URL: feedUrl,
    VIP_UPDATE_PROBE_OUT: outPath,
    ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
  };
  const launch = resolveElectronLaunch({ electronCli });
  const command = launch.command;
  const args = [...launch.args, probeDir];
  // spawn, not spawnSync: the local feed lives in this process and must keep
  // answering while Electron checks latest.yml.
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 60000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ status: null, signal: null, error: String(error), stderr, stdout, report: null });
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const report = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : null;
      resolve({ status, signal, error: null, stderr, stdout, report });
    });
  });
}

async function main() {
  const builder = read('electron/electron-builder.yml');
  assert(builder.includes('provider: github'), 'electron-builder.yml must publish to GitHub');
  assert(builder.includes('owner: Joker5514'), 'electron-builder.yml GitHub owner mismatch');
  assert(builder.includes('repo: VoiceIsolate-Pro'), 'electron-builder.yml GitHub repo mismatch');
  assert(read('electron/main.cjs').includes('autoUpdater.checkForUpdates'), 'main.cjs must check for updates');
  assert(read('scripts/electron-build-win.mjs').includes("files.includes('latest.yml')"), 'Windows build must require latest.yml');

  const localYml = path.join(ROOT, 'dist', 'electron', 'latest.yml');
  let localBuild = { present: false };
  if (fs.existsSync(localYml)) {
    const parsed = validateLatestYml(parseLatestYml(fs.readFileSync(localYml, 'utf8')), {
      version: pkg.version,
      artifactName: EXE_NAME,
    });
    localBuild = { present: true, version: parsed.version, files: parsed.files.map((file) => file.url) };
  }

  const installer = Buffer.from('VIP synthetic updater fixture — not a real installer\n');
  // Synthetic feed must be newer than the probe app (package version);
  // derive both from package.json so a version bump cannot stale the harness.
  const feedVersion = nextPatchVersion(pkg.version);
  const feedExeName = `VoiceIsolate-Pro-${feedVersion}-win-x64.exe`;
  const yml = buildLatestYml({ version: feedVersion, fileName: feedExeName, bytes: installer });
  validateLatestYml(parseLatestYml(yml), { version: feedVersion, artifactName: feedExeName });

  const ymlBytes = Buffer.from(yml);
  const { server, url } = await startFeed(new Map([
    ['latest.yml', ymlBytes],
    ['latest-linux.yml', ymlBytes],
    ['latest-mac.yml', ymlBytes],
    [feedExeName, installer],
  ]));

  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-update-probe-'));
  let probe;
  try {
    fs.writeFileSync(path.join(probeDir, 'package.json'), JSON.stringify({
      name: 'vip-update-probe',
      version: pkg.version,
      main: 'probe.cjs',
    }));
    fs.copyFileSync(path.join(ROOT, 'scripts/electron-update-probe.cjs'), path.join(probeDir, 'probe.cjs'));
    fs.writeFileSync(path.join(probeDir, 'dev-app-update.yml'), [
      'provider: generic',
      `url: ${url}`,
      '',
    ].join('\n'));
    // electron-updater resolves from the probe app; point it at the repo install.
    linkProbeNodeModules(path.join(ROOT, 'node_modules'), path.join(probeDir, 'node_modules'));
    probe = await runElectronProbe(url, probeDir);
  } finally {
    server.close();
    fs.rmSync(probeDir, { recursive: true, force: true });
  }

  const published = await inspectPublishedFeed();

  const summary = {
    packageVersion: pkg.version,
    publishedTag: provenance.tag,
    localBuild,
    localFeed: url,
    probe: probe.report,
    probeStatus: probe.status,
    published,
    publishedUpdaterReady: published.ready,
  };
  console.log(JSON.stringify(summary, null, 2));

  if (!probe.report?.ok) {
    console.error('[update-harness] local electron-updater probe failed');
    if (probe.error) console.error(probe.error);
    if (probe.signal) console.error(`signal ${probe.signal}`);
    if (probe.stderr) console.error(probe.stderr);
    if (probe.stdout) console.error(probe.stdout);
    process.exitCode = 1;
    return;
  }
  if (probe.report.updateInfoVersion !== feedVersion && probe.report.availableVersion !== feedVersion) {
    console.error('[update-harness] local feed version was not observed by electron-updater');
    process.exitCode = 1;
    return;
  }
  if (!summary.publishedUpdaterReady) {
    console.error(`[update-harness] SYNTHETIC_OK_PUBLISHED_NOT_READY: local latest.yml feed check passed, but the published GitHub release is not updater-ready (${published.readiness?.error || 'unknown'}). This is not production updater readiness.`);
    process.exitCode = 2;
    return;
  }
  console.log('[update-harness] local latest.yml feed check: OK');
  console.log('[update-harness] published updater assets: OK');
}

main().catch((error) => {
  console.error(`[update-harness] FAIL: ${error?.stack || error}`);
  process.exitCode = 1;
});
