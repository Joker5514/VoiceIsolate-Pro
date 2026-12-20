#!/usr/bin/env node
/**
 * Guarded Vercel production deploy + deploy-gate verifier.
 *
 * Why this exists:
 *   vercel.json keeps git.deploymentEnabled.main = false so ordinary merges to
 *   main do not silently push to production. Manually toggling main=true,
 *   pushing, and committing a revert caused accidental reverts (e.g. #1020).
 *
 * Preferred deploy path:
 *   Use `pnpm deploy:vercel:prod` (wraps `vercel --prod`) WITHOUT editing
 *   vercel.json. Run `pnpm check:vercel-gate` in CI/local checks to guarantee
 *   vercel.json never stays unlocked.
 */
'use strict';

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERCEL_JSON = path.join(ROOT, 'vercel.json');

export function verifyVercelDeployGate(vercelConfigPath = VERCEL_JSON) {
  const raw = fs.readFileSync(vercelConfigPath, 'utf8');
  const cfg = JSON.parse(raw);
  const enabled = cfg?.git?.deploymentEnabled?.main;
  if (enabled !== false) {
    return {
      ok: false,
      reason: `vercel.json git.deploymentEnabled.main must be false (got ${JSON.stringify(enabled)}). Deploy via \`pnpm deploy:vercel:prod\` instead of unlocking main in git.`,
    };
  }
  return { ok: true, reason: 'git.deploymentEnabled.main is false' };
}

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check-gate');
  const dryRun = args.has('--dry-run');
  const allowDirty = args.has('--allow-dirty');
  const skipBuild = args.has('--skip-build');

  const gate = verifyVercelDeployGate();
  if (!gate.ok) {
    console.error(`[vercel-gate] FAIL: ${gate.reason}`);
    process.exit(1);
  }
  console.log(`[vercel-gate] OK: ${gate.reason}`);
  if (checkOnly) process.exit(0);

  if (!allowDirty) {
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' });
    if (status.status !== 0 || status.stdout.trim()) {
      console.error('[vercel-deploy] Refusing to deploy from a dirty working tree. Commit/stash changes or pass --allow-dirty.');
      process.exit(1);
    }
  }

  if (dryRun) {
    console.log('[vercel-deploy] Dry run OK: vercel.json gate stays locked; would run build + `vercel --prod`.');
    process.exit(0);
  }

  if (!skipBuild) {
    run('pnpm', ['run', 'build']);
  }
  run('vercel', ['--prod']);

  const postGate = verifyVercelDeployGate();
  if (!postGate.ok) {
    console.error(`[vercel-gate] POST-DEPLOY FAIL: ${postGate.reason}`);
    process.exit(1);
  }
}
