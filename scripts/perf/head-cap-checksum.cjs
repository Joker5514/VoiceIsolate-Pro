#!/usr/bin/env node
/**
 * Checksum-identical proof for the default phone-head path.
 * Runs the production MLWorker on a synthetic fixture:
 *   1. base SHA worker (flag absent)
 *   2. current worker, switch off
 *   3. current worker, switch on
 * Timings are synthetic. Audio hashes are the proof, not wall clocks.
 *
 * Usage: node scripts/perf/head-cap-checksum.cjs [--base SHA]
 */
'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createMlWorker } = require('../quality/lib/mlworker-node.cjs');

const ROOT = path.join(__dirname, '..', '..');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function fixtureInput(seed = 1234) {
  const rand = mulberry32(seed);
  const n = 48000;
  const out = new Float32Array(n);
  const freqs = [110, 220, 330, 440, 660, 880];
  for (let i = 0; i < n; i += 1) {
    const t = i / 48000;
    const am = 0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * t);
    let s = 0;
    for (let k = 0; k < freqs.length; k += 1) s += Math.sin(2 * Math.PI * freqs[k] * t) / (k + 1);
    out[i] = 0.12 * am * s + 0.02 * (rand() * 2 - 1);
  }
  return [out];
}

function hashChannels(channels) {
  const h = createHash('sha256');
  for (const c of channels) h.update(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
  return h.digest('hex');
}

async function runOnce(patchSource, processingConfig) {
  const worker = await createMlWorker(patchSource ? { patchSource } : {});
  const result = await worker.separate(fixtureInput(), {
    modelIds: ['bsrnn_vocals'],
    processingConfig,
  });
  return {
    cleanSha256: hashChannels(result.clean),
    noiseSha256: hashChannels(result.noise),
    elapsedMs: Math.round(result.elapsedMs),
    timingKind: 'synthetic',
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const baseIdx = argv.indexOf('--base');
  const baseSha = baseIdx >= 0 ? argv[baseIdx + 1] : 'e27c140d85dc1a121f092f32c6221fef4e339f86';
  const baseSource = execFileSync('git', ['show', `${baseSha}:src/workers/MLWorker.js`], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  const baseline = await runOnce(() => baseSource, null);
  const flagOff = await runOnce(null, null);
  const flagOn = await runOnce(null, { phoneHeadCapSwitch: true, phoneHeadConcurrency: 1 });
  const report = {
    timingKind: 'synthetic',
    fixture: '1s-48k-mono-synthetic',
    modelIds: ['bsrnn_vocals'],
    baseSha,
    baseline,
    flagOff,
    flagOn,
    flagOffMatchesBase: flagOff.cleanSha256 === baseline.cleanSha256
      && flagOff.noiseSha256 === baseline.noiseSha256,
    flagOnMatchesFlagOff: flagOn.cleanSha256 === flagOff.cleanSha256
      && flagOn.noiseSha256 === flagOff.noiseSha256,
  };
  report.identical = report.flagOffMatchesBase && report.flagOnMatchesFlagOff;
  const outDir = process.env.VIP_PERF_ARTIFACT_DIR
    || path.join(ROOT, 'output', 'performance');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, 'a3-head-cap-audio-checksum.json');
  fs.writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (!report.identical) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
