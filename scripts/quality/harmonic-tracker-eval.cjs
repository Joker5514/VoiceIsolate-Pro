#!/usr/bin/env node
'use strict';
/**
 * Harmonic-tracker A/B on the admitted corpus (dataset 2026-11-03.v1).
 *
 * Same protocol as corpus-eval.cjs (production MLWorker in the Node
 * harness, shipped DFN3 ONNX parts, WASM single thread, 16 -> 48 kHz linear
 * upsample for input and target alike), enhance chain only, run once with
 * the harmonic tracker OFF and once per ON setting, same clips, same
 * process. Reports per clip and aggregate:
 *  - SI-SDR (vs aligned target) and its delta ON - OFF;
 *  - speech-level delta (corpus-eval definition);
 *  - pauseLeakageDb: output RMS over target-inactive 20 ms frames minus
 *    target RMS over target-active frames (dB, lower = less leakage);
 *  - near-muting: share of target-active 20 ms frames where the output is
 *    more than 20 dB below the target (the overlap-clip failure mode);
 *  - wall-clock RTF per pass (box load recorded alongside).
 * Usage: node scripts/quality/harmonic-tracker-eval.cjs [--out dir] [--setting name ...] [--stems clipId ...]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createMlWorker } = require('./lib/mlworker-node.cjs');
const M = require('./lib/metrics.cjs');
const { readWav, writeWav16, upsampleLinear, activityMask } = require('./corpus-eval.cjs');

const CORPUS_DIR = path.join(__dirname, 'corpus');
const EVAL_SR = 48000;
/** Every setting tried is listed here and reported (no hidden sweep). */
const SETTINGS = {
  off: null,
  'on-default': { enabled: true }, // attenDb 0 (cut off), protectDb -12
  'on-protect20': { enabled: true, protectDb: -20 },
  'on-comb6-protect12': { enabled: true, attenDb: 6 },
  'on-comb6-only': { enabled: true, attenDb: 6, protectDb: -Infinity },
};

function frameDbs(x, sr) {
  const n = Math.round(sr * 0.02); const F = Math.floor(x.length / n); const out = new Float64Array(F);
  for (let f = 0; f < F; f++) { let s = 0; for (let i = 0; i < n; i++) { const v = x[f * n + i]; s += v * v; } out[f] = M.db(s / n); }
  return out;
}
function pauseLeakageDb(out, ref, mask) {
  const n = Math.round(EVAL_SR * 0.02); const F = Math.floor(ref.length / n);
  const pause = new Array(F * n).fill(false);
  let any = false;
  for (let f = 0; f < F; f++) if (!mask[f * n]) { any = true; for (let i = 0; i < n; i++) pause[f * n + i] = true; }
  if (!any) return null;
  return M.rmsDb(out.subarray(0, F * n), pause) - M.rmsDb(ref, mask);
}
function nearMutingPct(out, ref, mask) {
  const n = Math.round(EVAL_SR * 0.02); const o = frameDbs(out, EVAL_SR); const r = frameDbs(ref, EVAL_SR);
  let act = 0; let muted = 0;
  for (let f = 0; f < r.length; f++) if (mask[f * n]) { act++; if (o[f] < r[f] - 20) muted++; }
  return act ? (100 * muted) / act : null;
}
const sha = (a) => crypto.createHash('sha256').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex');

async function main() {
  const args = process.argv.slice(2);
  let outDir = path.join(__dirname, '..', '..', 'output', 'harmonic-tracker');
  const only = []; const stems = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--out') outDir = args[++i];
    else if (args[i] === '--setting') only.push(args[++i]);
    else if (args[i] === '--stems') stems.push(args[++i]);
  }
  const settings = Object.entries(SETTINGS).filter(([k]) => !only.length || only.includes(k));
  const manifest = JSON.parse(fs.readFileSync(path.join(CORPUS_DIR, 'corpus-manifest.json'), 'utf8'));
  const worker = await createMlWorker();
  const rows = []; const passes = {};
  for (const [name, cfg] of settings) {
    let wall = 0; let dur = 0;
    for (const clip of manifest.clips) {
      const input = readWav(path.join(CORPUS_DIR, clip.path)).samples;
      const target = readWav(path.join(CORPUS_DIR, clip.reference.alignedTargetPath)).samples;
      const in48 = upsampleLinear(input, clip.sampleRate, EVAL_SR);
      const tg48 = upsampleLinear(target, clip.sampleRate, EVAL_SR);
      const t0 = performance.now();
      const res = await worker.separate([in48], { modelIds: ['deepfilternet3'], processingConfig: cfg ? { harmonicTracker: cfg } : null, sampleRate: EVAL_SR });
      const ms = performance.now() - t0;
      const out = res.clean[0];
      wall += ms; dur += input.length / clip.sampleRate;
      const mask = activityMask(tg48, EVAL_SR);
      rows.push({
        setting: name, clip: clip.id, category: clip.category, selfTarget: clip.reference.alignedTargetPath === clip.path,
        lengthOk: out.length === in48.length, nonFinite: M.nonFinite(out), peak: M.peak(out),
        siSdrIn: M.siSdr(in48, tg48), siSdrOut: M.siSdr(out, tg48),
        speechLevelDelta: mask ? M.rmsDb(out, mask) - M.rmsDb(tg48, mask) : null,
        pauseLeakageDb: mask ? pauseLeakageDb(out, tg48, mask) : null,
        pauseLeakageInDb: mask ? pauseLeakageDb(in48, tg48, mask) : null,
        nearMutingPct: mask ? nearMutingPct(out, tg48, mask) : null,
        rtf: ms / 1000 / (input.length / clip.sampleRate), sha256: sha(out),
      });
      if (stems.includes(clip.id)) {
        fs.mkdirSync(path.join(outDir, 'wav'), { recursive: true });
        const down = new Float32Array(Math.floor(out.length / 3)); for (let i = 0; i < down.length; i++) down[i] = out[i * 3];
        writeWav16(path.join(outDir, 'wav', clip.id + '__' + name + '.wav'), down, clip.sampleRate);
      }
      process.stdout.write('.');
    }
    passes[name] = { wallMs: Math.round(wall), audioSec: Math.round(dur * 100) / 100, rtf: wall / 1000 / dur, load1: os.loadavg()[0] };
    console.log(' ' + name + ' rtf ' + passes[name].rtf.toFixed(4));
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'eval.json'), JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version, cpus: os.cpus().length, settings: SETTINGS, passes, rows }, (k, v) => (v === -Infinity ? '-Infinity' : v), 2) + '\n');
  console.log('wrote ' + path.join(outDir, 'eval.json'));
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { pauseLeakageDb, nearMutingPct, SETTINGS };
