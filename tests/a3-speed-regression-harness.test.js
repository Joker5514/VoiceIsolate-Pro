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

  test('routing invariants stay pinned', () => {
    const hybrid = fs.readFileSync(path.join(ROOT, 'tests/hybrid-route.test.js'), 'utf8');
    expect(hybrid).toMatch(/mono never HTD/);
    const defaults = fs.readFileSync(path.join(ROOT, 'src/core/ml-defaults.js'), 'utf8');
    expect(defaults).toMatch(/DEFAULT_ML_MODEL_IDS = Object\.freeze\(\['bsrnn_vocals'\]\)/);
    const asr = fs.readFileSync(path.join(ROOT, 'tests/asr-worker-core.test.js'), 'utf8');
    expect(asr).toMatch(/asrEnabled\(env\(null\)\)\)\.toBe\(false\)/);
  });
});
