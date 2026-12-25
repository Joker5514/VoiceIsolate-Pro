/**
 * A3 speed regression harness: phone-head cap stays default-off, thresholds
 * treat fixture timings as synthetic, and the default concurrency formula
 * is checksum-stable against the historical constrained?2:4 rule.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { evaluateThresholds, DEFAULT_THRESHOLDS } = require('../scripts/perf/perf-thresholds.cjs');

const ROOT = path.join(__dirname, '..');
const mlWorker = fs.readFileSync(path.join(ROOT, 'src/workers/MLWorker.js'), 'utf8');
const harness = fs.readFileSync(path.join(ROOT, 'scripts/perf/perf-harness.cjs'), 'utf8');

function loadResolver(constrained) {
  const match = mlWorker.match(/function resolveHeadConcurrency\(processingConfig\) \{[\s\S]*?\n\}/);
  expect(match).not.toBeNull();
  const context = {
    isConstrainedDevice: () => constrained,
    Number,
  };
  vm.createContext(context);
  vm.runInContext(`${match[0]}; this.resolveHeadConcurrency = resolveHeadConcurrency;`, context);
  return context.resolveHeadConcurrency;
}

describe('A3 speed regression harness', () => {
  test('default phone-head cap matches the historical constrained?2:4 formula', () => {
    const phone = loadResolver(true);
    const desktop = loadResolver(false);
    expect(phone(null)).toBe(2);
    expect(phone({})).toBe(2);
    expect(phone({ phoneHeadCapSwitch: false, phoneHeadConcurrency: 4 })).toBe(2);
    expect(desktop(null)).toBe(4);
    expect(desktop({ phoneHeadConcurrency: 1 })).toBe(4);
    const digest = crypto.createHash('sha256')
      .update(JSON.stringify({ phone: phone(null), desktop: desktop(null) }))
      .digest('hex');
    expect(digest).toBe(crypto.createHash('sha256').update(JSON.stringify({ phone: 2, desktop: 4 })).digest('hex'));
  });

  test('override applies only when phoneHeadCapSwitch is exactly true', () => {
    const phone = loadResolver(true);
    expect(phone({ phoneHeadCapSwitch: true, phoneHeadConcurrency: 1 })).toBe(1);
    expect(phone({ phoneHeadCapSwitch: true, phoneHeadConcurrency: 4 })).toBe(4);
    expect(phone({ phoneHeadCapSwitch: true, phoneHeadConcurrency: 9 })).toBe(2);
    expect(mlWorker).toMatch(/processingConfig\.phoneHeadCapSwitch !== true/);
    expect(mlWorker).toMatch(/resolveHeadConcurrency\(processingConfig\)/);
  });

  test('perf harness labels synthetic timings and gates thresholds behind a flag', () => {
    expect(harness).toMatch(/timingKind: 'synthetic'/);
    expect(harness).toMatch(/has\('thresholds'\)/);
    expect(harness).toMatch(/if \(THRESHOLDS\) failures\.push\(\.\.\.evaluateThresholds\(runs\)\)/);
    const fail = evaluateThresholds([
      { secs: 10, cycle: 1, processMs: DEFAULT_THRESHOLDS.processMsPerSec * 10 + 1, longTasks: { max: 1 }, heartbeatGaps: { max: 1 } },
    ]);
    expect(fail.length).toBe(1);
    const pass = evaluateThresholds([
      { secs: 10, cycle: 1, processMs: 1000, longTasks: { max: 10 }, heartbeatGaps: { max: 10 } },
    ]);
    expect(pass).toEqual([]);
  });

  test('E3 thresholds are tightened over the measured synthetic baseline', () => {
    expect(DEFAULT_THRESHOLDS).toEqual({
      processMsPerSec: 12000,
      longTaskMaxMs: 5000,
      heartbeatGapMaxMs: 7500,
      cancelMsMax: 2000,
    });
    // Measured 2026-12-25 Engineer 10s synthetic cycle (commit 659a8eb):
    // processMs 48286, long task 1383, heartbeat gap 2213, cancel 28.
    const measured = evaluateThresholds([
      { secs: 10, cycle: 1, processMs: 48286, longTasks: { max: 1383 }, heartbeatGaps: { max: 2213 }, cancelMs: 28 },
    ]);
    expect(measured).toEqual([]);
    // Each tightened limit still trips on a real regression past it.
    for (const run of [
      { secs: 10, cycle: 1, processMs: 120001 },
      { secs: 10, cycle: 1, processMs: 1, longTasks: { max: 5001 } },
      { secs: 10, cycle: 1, processMs: 1, heartbeatGaps: { max: 7501 } },
      { secs: 10, cycle: 1, processMs: 1, cancelMs: 2001 },
    ]) {
      expect(evaluateThresholds([run]).length).toBe(1);
    }
  });

  test('routing invariants stay pinned', () => {
    const hybrid = fs.readFileSync(path.join(ROOT, 'src/core/HybridRoute.js'), 'utf8');
    expect(hybrid).toMatch(/mono never routes to HTD/);
    const defaults = fs.readFileSync(path.join(ROOT, 'src/core/ml-defaults.js'), 'utf8');
    expect(defaults).toMatch(/DEFAULT_ML_MODEL_IDS = Object\.freeze\(\['bsrnn_vocals'\]\)/);
    const htd = fs.readFileSync(path.join(ROOT, 'src/core/Htd11kSeparator.js'), 'utf8');
    expect(htd).toMatch(/defaultEnabled: false/);
    expect(htd).toMatch(/WebGPU-only/);
    const asr = fs.readFileSync(path.join(ROOT, 'src/core/AsrWorkerCore.js'), 'utf8');
    expect(asr).toMatch(/getItem\?\.\(ASR_OPT_IN_KEY\) === '1'/);
    const sortformer = fs.readFileSync(path.join(ROOT, 'src/core/SortformerDiarization.js'), 'utf8');
    expect(sortformer).toMatch(/optInKey:'vip-sortformer-diarization'/);
  });

  test('shipping Process paths attach the cap switch only through the default-off helper', () => {
    const helper = fs.readFileSync(path.join(ROOT, 'src/pipeline/PhoneHeadCapSwitch.js'), 'utf8');
    expect(helper).toMatch(/vip-phone-head-cap-switch/);
    expect(helper).toMatch(/=== '1'/);
    const stems = fs.readFileSync(path.join(ROOT, 'src/pipeline/StemSeparation.js'), 'utf8');
    expect(stems).toMatch(/applyPhoneHeadCapSwitch/);
    const landing = fs.readFileSync(path.join(ROOT, 'public/landing.js'), 'utf8');
    expect(landing).toMatch(/applyPhoneHeadCapSwitch\(processPlan\.processingConfig \|\| null\)/);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['perf:head-cap-checksum']).toBe('node scripts/perf/head-cap-checksum.cjs');
    const checksum = fs.readFileSync(path.join(ROOT, 'scripts/perf/head-cap-checksum.cjs'), 'utf8');
    expect(checksum).not.toMatch(/\/opt\/cursor/);
    expect(checksum).toMatch(/flagOffMatchesBase && report\.flagOnMatchesFlagOff/);
    expect(checksum).toMatch(/if \(!report\.identical\) process\.exit\(1\)/);
  });

  test('phone-head helper stays inert unless localStorage is exactly 1', async () => {
    const mod = await import('../src/pipeline/PhoneHeadCapSwitch.js');
    const store = new Map();
    const env = { localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null) } };
    const base = { revision: 'std1', spectral: { maskStrength: 0.15 } };
    expect(mod.applyPhoneHeadCapSwitch(base, env)).toBe(base);
    expect(mod.phoneHeadCacheSuffix(env)).toBe('');
    store.set('vip-phone-head-cap-switch', 'true');
    expect(mod.applyPhoneHeadCapSwitch(base, env)).toBe(base);
    store.set('vip-phone-head-cap-switch', '1');
    store.set('vip-phone-head-concurrency', '1');
    const on = mod.applyPhoneHeadCapSwitch(base, env);
    expect(on).not.toBe(base);
    expect(on.phoneHeadCapSwitch).toBe(true);
    expect(on.phoneHeadConcurrency).toBe(1);
    expect(on.revision).toBe('std1');
    expect(mod.phoneHeadCacheSuffix(env)).toBe('|phoneHead:1');
  });
});
