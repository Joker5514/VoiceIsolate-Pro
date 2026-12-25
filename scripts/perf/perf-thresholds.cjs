'use strict';

/**
 * Optional perf:browser thresholds. Timings from the harness fixtures are
 * synthetic (generated WAV, not a device recording). Defaults are generous
 * so a slower CI box does not fail on machine-specific wall clocks unless
 * --thresholds is set.
 */

const DEFAULT_THRESHOLDS = Object.freeze({
  processMsPerSec: 20000,
  longTaskMaxMs: 15000,
  heartbeatGapMaxMs: 15000,
  cancelMsMax: 8000,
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
