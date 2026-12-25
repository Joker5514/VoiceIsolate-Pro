#!/usr/bin/env node
/**
 * Hash shared shell assets across web build, Android Capacitor assets, and
 * a produced Electron unpacked package. Missing native trees are reported
 * as absent; they are never treated as a match. The Electron tree is never
 * aliased to web `build/` — that would make parity tautological.
 *
 * Usage: node scripts/hash-platform-assets.mjs [--json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = [
  'index.html',
  'landing.js',
  'landing-v3.css',
  'ui-polish.css',
  'mobile-fit.css',
  'stems-overhaul.css',
  'app/index.html',
  'app/app.js',
  'app/engineer-console.js',
  'app/engineer-console.css',
  'app/premium-audio-control.css',
  'app/signature-3d-visualizer.js',
  'app/ui-overhaul.css',
  'src/workers/MLWorker.js',
  'lib/ort.min.js',
  'lib/ort-wasm-simd-threaded.jsep.wasm',
];

const ELECTRON_UNPACKED = [
  path.join('dist', 'electron', 'win-unpacked'),
  path.join('dist', 'electron', 'linux-unpacked'),
  path.join('dist', 'electron', 'mac', 'VoiceIsolate Pro.app', 'Contents'),
];

const ELECTRON_INNER = [
  path.join('resources', 'app', 'build'),
  path.join('resources', 'app'),
  path.join('Resources', 'app', 'build'),
  path.join('Resources', 'app'),
];

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function findAsarModule(root) {
  const pnpm = path.join(root, 'node_modules', '.pnpm');
  if (!fs.existsSync(pnpm)) return null;
  const hit = fs.readdirSync(pnpm).find((name) => name.startsWith('@electron+asar@'));
  if (!hit) return null;
  const mod = path.join(pnpm, hit, 'node_modules', '@electron', 'asar', 'lib', 'asar.js');
  return fs.existsSync(mod) ? mod : null;
}

function extractAsarAssetRoot(asarPath, root) {
  const asarMod = findAsarModule(root);
  if (!asarMod) return { asar: asarPath, reason: 'asar-extractor-missing' };
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-electron-asar-'));
  const extracted = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { extractAll } from ${JSON.stringify(pathToFileURL(asarMod).href)}; extractAll(${JSON.stringify(asarPath)}, ${JSON.stringify(dest)});`,
  ], { encoding: 'utf8' });
  if (extracted.status !== 0) return { asar: asarPath, reason: 'asar-extract-failed' };
  for (const inner of ['build', '.']) {
    const candidate = path.join(dest, inner);
    if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
  }
  return { asar: asarPath, reason: 'asar-missing-shell' };
}

export function resolveElectronAssetRoot(root = ROOT) {
  for (const unpacked of ELECTRON_UNPACKED) {
    const base = path.join(root, unpacked);
    for (const inner of ELECTRON_INNER) {
      const candidate = path.join(base, inner);
      if (fs.existsSync(path.join(candidate, 'index.html'))) return candidate;
    }
    for (const asarRel of [path.join('resources', 'app.asar'), path.join('Resources', 'app.asar')]) {
      const asar = path.join(base, asarRel);
      if (fs.existsSync(asar)) return extractAsarAssetRoot(asar, root);
    }
  }
  return null;
}

function hashTree(root) {
  if (!root || typeof root !== 'string' || !fs.existsSync(root)) {
    return { present: false, files: {}, root: typeof root === 'string' ? root : null };
  }
  const files = {};
  for (const rel of SHARED) {
    const abs = path.join(root, rel);
    files[rel] = fs.existsSync(abs) ? sha256File(abs) : null;
  }
  return { present: true, files, root };
}

export function defaultTrees(root = ROOT) {
  const electron = resolveElectronAssetRoot(root);
  return {
    web: path.join(root, 'build'),
    android: path.join(root, 'android', 'app', 'src', 'main', 'assets', 'public'),
    electron: typeof electron === 'string' ? electron : null,
    electronMeta: electron && typeof electron === 'object' ? electron : null,
  };
}

export function comparePlatformAssetHashes(trees = defaultTrees()) {
  const hashed = {};
  for (const name of ['web', 'android', 'electron']) hashed[name] = hashTree(trees[name]);
  const mismatches = [];
  const missing = [];
  if (trees.electronMeta?.reason) {
    missing.push({ platform: 'electron', file: '*', reason: trees.electronMeta.reason });
  }
  for (const rel of SHARED) {
    const web = hashed.web.files[rel];
    if (!hashed.web.present || !web) missing.push({ platform: 'web', file: rel });
    for (const platform of ['android', 'electron']) {
      if (!hashed[platform].present) {
        missing.push({ platform, file: rel, reason: 'tree-absent' });
        continue;
      }
      const got = hashed[platform].files[rel];
      if (!got) missing.push({ platform, file: rel });
      else if (web && got !== web) mismatches.push({ platform, file: rel, web, got });
    }
  }
  return {
    shared: SHARED,
    trees: hashed,
    mismatches,
    missing,
    ok: mismatches.length === 0
      && missing.length === 0
      && hashed.web.present
      && hashed.android.present
      && hashed.electron.present,
  };
}

const invoked = process.argv[1] && path.normalize(path.resolve(process.argv[1]));
if (invoked && path.normalize(fileURLToPath(import.meta.url)) === invoked) {
  const report = comparePlatformAssetHashes();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('[asset-hash] shared shell files:', SHARED.join(', '));
    for (const [name, tree] of Object.entries(report.trees)) {
      console.log(`[asset-hash] ${name}: ${tree.present ? tree.root : 'ABSENT'}`);
    }
    for (const m of report.missing) {
      console.log(`[asset-hash] missing ${m.platform} ${m.file}${m.reason ? ` (${m.reason})` : ''}`);
    }
    for (const m of report.mismatches) {
      console.error(`[asset-hash] MISMATCH ${m.platform} ${m.file}`);
      console.error(`  web ${m.web}`);
      console.error(`  got ${m.got}`);
    }
    console.log(report.ok ? '[asset-hash] OK' : '[asset-hash] FAILED');
  }
  process.exit(report.ok ? 0 : 1);
}
