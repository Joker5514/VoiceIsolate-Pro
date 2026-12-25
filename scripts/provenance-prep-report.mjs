#!/usr/bin/env node
/**
 * Provenance prep report. Records live HEAD, the reviewed SHA in
 * release-provenance.json, and remaining strict failures. Never rewrites
 * provenance JSON and never marks a platform current.
 *
 * Usage: node scripts/provenance-prep-report.mjs [--json]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProvenanceFile } from './validate-release-provenance.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROVENANCE = path.join(ROOT, 'docs/releases/release-provenance.json');

function gitHead() {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
}

const doc = JSON.parse(fs.readFileSync(PROVENANCE, 'utf8'));
const liveHead = gitHead();
const strict = validateProvenanceFile(PROVENANCE, { strict: true, root: ROOT });
const report = {
  liveHead,
  reviewedMainSha: doc.reviewedMainSha,
  liveHeadMatchesReviewed: liveHead === doc.reviewedMainSha,
  platforms: (doc.platforms || []).map((p) => ({
    platform: p.platform,
    status: p.status,
    sourceSha: p.sourceSha,
  })),
  claims: doc.claims,
  rebuildRequired: doc.rebuildRequired,
  strictOk: strict.ok === true,
  strictFailures: (strict.strictFailures || []).map((f) => f.message || String(f)),
  notes: [
    'This report does not update provenance JSON.',
    'Strict failures stay until web, Android, and Windows artifacts are rebuilt from one SHA and recorded.',
    'Signing is out of scope for this prep pass.',
  ],
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`[provenance-prep] live HEAD ${report.liveHead}`);
  console.log(`[provenance-prep] reviewedMainSha ${report.reviewedMainSha}`);
  console.log(`[provenance-prep] live HEAD matches reviewed: ${report.liveHeadMatchesReviewed}`);
  for (const p of report.platforms) {
    console.log(`[provenance-prep] ${p.platform}: ${p.status} sourceSha=${p.sourceSha}`);
  }
  for (const f of report.strictFailures) console.log(`[provenance-prep] strict ${f}`);
  console.log(report.strictOk ? '[provenance-prep] strict OK' : '[provenance-prep] strict FAILED');
}
process.exit(report.strictOk ? 0 : 1);
