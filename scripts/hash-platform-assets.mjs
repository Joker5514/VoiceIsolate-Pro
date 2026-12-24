#!/usr/bin/env node
/**
 * Hash shared shell assets across web build, Android Capacitor assets, and
 * the Electron file set (electron-builder packs build/). Missing native
 * trees are reported as absent; they are never treated as a match.
 *
 * Usage: node scripts/hash-platform-assets.mjs [--json]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHARED = [
  'index.html',
  'landing.js',
  'app/index.html',
  'app/app.js',
  'app/engineer-console.js',
  'app/engineer-console.css',
  'src/workers/MLWorker.js',
  'lib/ort.min.js',
];

const TREES = {
  web: path.join(ROOT, 'build'),
  android: path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'public'),
  electron: path.join(ROOT, 'build'),
};

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function hashTree(root) {
  if (!fs.existsSync(root)) return { present: false, files: {} };
  const files = {};
  for (const rel of SHARED) {
    const abs = path.join(root, rel);
    files[rel] = fs.existsSync(abs) ? sha256File(abs) : null;
  }
  return { present: true, files };
}

export function comparePlatformAssetHashes(trees = TREES) {
  const hashed = {};
  for (const [name, root] of Object.entries(trees)) hashed[name] = hashTree(root);
  const mismatches = [];
  const missing = [];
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
      console.log(`[asset-hash] ${name}: ${tree.present ? 'present' : 'ABSENT'}`);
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
