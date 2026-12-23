#!/usr/bin/env node
/**
 * Windows Electron build (unsigned by default).
 * Produces a fully offline desktop package: UI + ONNX models + ORT wasm.
 * Skips code-sign tooling that requires symlink privileges on Windows.
 */
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { requiredModelFiles } from './generate-model-manifests.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const isWin = process.platform === 'win32';
const dirOnly = process.argv.includes('--dir');

// Unsigned by default: never auto-discover certs for local builds (avoids
// winCodeSign symlink errors). A signed build is opt-in with VIP_WIN_SIGN=1
// plus CSC_LINK / WIN_CSC_LINK (path or base64 .pfx) and CSC_KEY_PASSWORD in
// the environment; those values pass through untouched and are never logged.
const signWindows = process.env.VIP_WIN_SIGN === '1';
if (signWindows && !process.env.CSC_LINK && !process.env.WIN_CSC_LINK) {
  console.error('[electron] VIP_WIN_SIGN=1 but neither CSC_LINK nor WIN_CSC_LINK is set.');
  console.error('[electron] Set CSC_LINK to the .pfx path/base64 and CSC_KEY_PASSWORD, or unset VIP_WIN_SIGN for an unsigned build.');
  process.exit(1);
}
const env = signWindows
  ? { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
  : {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      WIN_CSC_LINK: '',
      CSC_LINK: '',
    };
console.log(`[electron] Windows signing: ${signWindows ? 'enabled via VIP_WIN_SIGN=1' : 'unsigned (default)'}`);

const REQUIRED_OFFLINE_MODELS = requiredModelFiles().map((m) => m.url.split('/').pop());

function run(cmd, args) {
  const result = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: isWin,
    env,
  });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function assertOfflineModels() {
  const modelsDir = path.join(ROOT, 'public', 'app', 'models');
  const missing = REQUIRED_OFFLINE_MODELS.filter(
    (f) => !fs.existsSync(path.join(modelsDir, f)),
  );
  if (missing.length) {
    console.error('[electron] Missing offline models in public/app/models/:');
    for (const f of missing) console.error(`  - ${f}`);
    console.error('[electron] Place ONNX weights before building the desktop installer.');
    process.exit(1);
  }
  console.log('[electron] Offline model check OK:', REQUIRED_OFFLINE_MODELS.join(', '));
}

assertOfflineModels();
run('pnpm', ['run', 'build']);

// Re-check after static build (build.mjs copies public/ → build/)
const builtModels = path.join(ROOT, 'build', 'app', 'models');
for (const f of REQUIRED_OFFLINE_MODELS) {
  if (!fs.existsSync(path.join(builtModels, f))) {
    console.error(`[electron] Model not copied into build/: ${f}`);
    process.exit(1);
  }
}

const builderArgs = [
  'electron-builder',
  '--config',
  'electron/electron-builder.yml',
  '--win',
];
if (dirOnly) builderArgs.push('--dir');

run('pnpm', ['exec', ...builderArgs]);

const dist = path.join(ROOT, 'dist', 'electron');
if (dirOnly) {
  const exe = path.join(dist, 'win-unpacked', 'VoiceIsolate Pro.exe');
  console.log(`[electron] Unpacked offline app → ${exe}`);
  console.log('[electron] Run offline (no network): double-click the .exe');
} else {
  const files = fs.existsSync(dist)
    ? fs.readdirSync(dist).filter((n) => /\.(exe|msi|blockmap)$/.test(n) || n === 'latest.yml')
    : [];
  console.log('[electron] Installer output →', dist);
  for (const f of files) console.log(`  - ${f}`);
  // electron-updater (GitHub provider) needs the .exe, its matching .blockmap,
  // and latest.yml uploaded to the SAME GitHub release, or update checks 404.
  const exes = files.filter((n) => n.endsWith('.exe'));
  if (!exes.length) {
    console.error('[electron] NSIS .exe missing from dist/electron.');
    process.exit(1);
  }
  if (!files.includes('latest.yml')) {
    console.error('[electron] latest.yml missing — auto-update would break. Check publish config in electron/electron-builder.yml.');
    process.exit(1);
  }
  const missingBlockmaps = exes.filter((exe) => !files.includes(`${exe}.blockmap`));
  if (missingBlockmaps.length) {
    console.error(`[electron] Missing .blockmap for: ${missingBlockmaps.join(', ')} — differential updates require EXE + latest.yml + .blockmap together.`);
    process.exit(1);
  }
  console.log('[electron] Ship the NSIS .exe AND latest.yml (+ .blockmap) to the GitHub release.');
}