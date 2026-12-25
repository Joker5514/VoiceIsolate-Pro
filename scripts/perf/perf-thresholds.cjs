'use strict';

/**
 * Optional perf:browser thresholds. Timings from the harness fixtures are
 * synthetic (generated WAV, not a device recording). Defaults keep headroom
 * over measured synthetic runs so a slower CI box does not fail on
 * machine-specific wall clocks unless --thresholds is set.
 *
 * Measured baseline (E3, 2026-12-25, commit 659a8eb, Engineer surface,
 * 10s stereo 48kHz synthetic fixture, ML engine, shared VM under load):
 *   processMs 48286 (4829 ms per audio-second), long task max 1383ms,
 *   heartbeat gap max 2213ms, cancelMs 28ms (106ms on a second cycle).
 * A second cycle under heavy CPU contention (load avg 6-7 on 1.5 vCPU)
 * exceeded even the previous limits, so these thresholds are a regression
 * tripwire for an unloaded box, not a guarantee under contention.
 * Tightened from 20000/15000/15000/8000 with ~2.5-3.6x headroom over the
 * measured cycle (cancel keeps wider headroom for slow storage/CI).
 */

const DEFAULT_THRESHOLDS = Object.freeze({
  processMsPerSec: 12000,
  longTaskMaxMs: 5000,
  heartbeatGapMaxMs: 7500,
  cancelMsMax: 2000,
});

function evaluateThresholds(runs, thresholds = DEFAULT_THRESHOLDS) {
  const failures = [];
  for (const run of runs || []) {
    const budget = thresholds.processMsPerSec * Number(run.secs || 0);
    if (Number.isFinite(run.processMs) && run.processMs > budget) {
      failures.push(`${run.secs}s cycle ${run.cycle}: synthetic processMs ${run.processMs} > ${budget}`);
    }
    if (Number.isFinite(run.longTasks?.max) && run.longTasks.max > thresholds.longTaskMaxMs) {
      failures.push(`${run.secs}s cycle ${run.cycle}: long task ${run.longTasks.max}ms > ${thresholds.longTaskMaxMs}`);
    }
    if (Number.isFinite(run.heartbeatGaps?.max) && run.heartbeatGaps.max > thresholds.heartbeatGapMaxMs) {
      failures.push(`${run.secs}s cycle ${run.cycle}: heartbeat gap ${run.heartbeatGaps.max}ms > ${thresholds.heartbeatGapMaxMs}`);
    }
    if (run.cancelMs != null && Number.isFinite(run.cancelMs) && run.cancelMs > thresholds.cancelMsMax) {
      failures.push(`${run.secs}s cycle ${run.cycle}: cancelMs ${run.cancelMs} > ${thresholds.cancelMsMax}`);
    }
  }
  return failures;
}

module.exports = { DEFAULT_THRESHOLDS, evaluateThresholds };
