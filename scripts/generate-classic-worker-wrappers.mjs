#!/usr/bin/env node
/**
 * Generate the classic-worker wrappers in src/workers/ from the canonical
 * ESM sources in src/core/. MLWorker is a classic worker (importScripts),
 * so it cannot import the ESM cores directly; these wrappers are the same
 * code with `export` stripped, wrapped in an IIFE that publishes the
 * scope.* handle MLWorker reads.
 *
 * src/core/* is the single source of truth. Never hand-edit the wrappers:
 * edit the core, then run `pnpm workers:generate`. `pnpm workers:check`
 * (also enforced by scripts/build.mjs) fails loudly on drift.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Normalize CRLF/CR to LF. Belt-and-suspenders with .gitattributes
 * (`* text=auto eol=lf`): a checkout made before that pin landed, or with
 * attributes ignored, can still carry CRLF cores/wrappers (Windows
 * core.autocrlf=true). Line endings are not DSP drift, so renders and the
 * stale check compare LF-normalized text; any real content change still
 * fails the check.
 */
export function normalizeLineEndings(source) {
  return source.replace(/\r\n?/g, '\n');
}

/** Core file -> wrapper file + scope handle MLWorker consumes. */
export const CLASSIC_WORKER_WRAPPERS = Object.freeze([
  Object.freeze({ core: 'src/core/GtcrnEnhancer.js', wrapper: 'src/workers/GtcrnEnhancer.js', scope: 'scope.vipGtcrn={GtcrnEnhancer,GTCRN,GTCRN_CASCADE_DEFAULTS,cascadeRetentionPct,computeCascadeBlendWeight};' }),
  Object.freeze({ core: 'src/core/InaSegmenter.js', wrapper: 'src/workers/InaSegmenter.js', scope: 'scope.vipIna={InaSegmenter,decideGate};' }),
  Object.freeze({ core: 'src/core/Htd11kWorkerCore.js', wrapper: 'src/workers/Htd11kWorkerCore.js', scope: 'scope.vipHtd11k={separateHtd11k,HTD11K_CORE};' }),
  Object.freeze({ core: 'src/core/SileroVadTrim.js', wrapper: 'src/workers/SileroVadTrim.js', scope: 'scope.vipSileroVad={detectSpeechSegments,runSileroProbs,probsToSegments,trimSilence,unionBranchSegments};' }),
]);

/**
 * Render one wrapper from its core source. Throws if the core uses module
 * syntax the classic transform cannot carry (imports, export lists) so a
 * core change can never silently produce a broken worker.
 */
export function renderClassicWorkerWrapper(rawCoreSource, { core, scope }) {
  const coreSource = normalizeLineEndings(rawCoreSource);
  if (/^import[\s{]/m.test(coreSource) || /^export\s*\{/m.test(coreSource)) {
    throw new Error(
      `[workers:generate] ${core} uses import/export-list syntax the classic-worker `
      + 'transform cannot carry. Keep the core self-contained (named exports only) '
      + 'or extend scripts/generate-classic-worker-wrappers.mjs deliberately.',
    );
  }
  const body = coreSource
    .replace(/^export default .*;$/m, '')
    .replace(/^export /gm, '');
  const header = `// GENERATED classic-worker wrapper from ${core} — do not hand-edit DSP here.\n'use strict';\n(function(scope){\n`;
  const footer = `\n${scope}\n})(typeof self!=='undefined'?self:globalThis);\n`;
  return header + body + footer;
}

/** @returns {{core:string, wrapper:string, expected:string, actual:string|null}[]} drifted entries */
export function findWrapperDrift(root = ROOT) {
  const drift = [];
  for (const entry of CLASSIC_WORKER_WRAPPERS) {
    const coreSource = fs.readFileSync(path.join(root, entry.core), 'utf8');
    const expected = renderClassicWorkerWrapper(coreSource, entry);
    const wrapperPath = path.join(root, entry.wrapper);
    const actual = fs.existsSync(wrapperPath)
      ? normalizeLineEndings(fs.readFileSync(wrapperPath, 'utf8'))
      : null;
    if (actual !== expected) drift.push({ ...entry, expected, actual });
  }
  return drift;
}

function main(argv) {
  const check = argv.includes('--check');
  const drift = findWrapperDrift();
  if (check) {
    if (drift.length) {
      for (const d of drift) {
        console.error(`[workers:check] ${d.wrapper} is stale vs ${d.core}. Run: pnpm workers:generate`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(`[workers:check] ${CLASSIC_WORKER_WRAPPERS.length} classic-worker wrappers match src/core sources.`);
    return;
  }
  for (const d of drift) {
    fs.writeFileSync(path.join(ROOT, d.wrapper), d.expected);
    console.log(`[workers:generate] wrote ${d.wrapper} from ${d.core}`);
  }
  if (!drift.length) console.log('[workers:generate] wrappers already up to date.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
