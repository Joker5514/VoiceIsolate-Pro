/**
 * Processing gate — pause/defer non-critical work while Process runs.
 *
 * Import-time auto-analysis (main-thread DSP slices + the speaker hook's
 * k-means worker), fingerprint hashing and decorative visual loops all start
 * at import and were never paused when the user pressed Process, so they
 * competed with the ML worker and the main-thread stem install for the whole
 * separation (Dec 23 speed profile: ~57 s of long tasks alongside a 62 s
 * click-to-stems on a 30 s clip). Process is the critical path; analysis
 * regions/speaker labels are metadata that can finish after stems are ready.
 *
 * Contract:
 *  - Process entry points (Landing onProcess/processChunked, Engineer
 *    runPipeline) `acquireProcessingGate()` for the duration of the run and
 *    release it on stems-installed / failure / cancel. The gate is
 *    reference-counted and each release is idempotent, so overlapping or
 *    double-released holds can neither leak nor open the gate early.
 *  - Cooperative work parks at its existing yield points via
 *    `waitForProcessingGate(signal)` and resumes exactly where it stopped —
 *    no recompute, no result change (pinned by checksum in tests/bench).
 *  - Work that cannot park mid-flight (the speaker hook's worker) subscribes
 *    with `onProcessingGateChange` and aborts+retries after the gate opens;
 *    the retry runs off the critical path.
 *  - Visual loops listen for the `vip:processingGate` window event (classic
 *    scripts cannot import this module) or subscribe directly.
 *
 * The gate never blocks Process itself: nothing on the critical path waits
 * on it, and a leaked hold only delays metadata/visuals, never stems.
 */
'use strict';

let holdCount = 0;
const waiters = new Set();
const listeners = new Set();

function abortError() {
  return typeof DOMException === 'function'
    ? new DOMException('Aborted', 'AbortError')
    : Object.assign(new Error('Aborted'), { name: 'AbortError' });
}

function notify(held) {
  for (const listener of [...listeners]) {
    try { listener(held); } catch { /* a visual listener must not break Process */ }
  }
  try {
    const target = typeof window !== 'undefined' && window === globalThis ? window : null;
    if (target && typeof CustomEvent === 'function') {
      target.dispatchEvent(new CustomEvent('vip:processingGate', { detail: { held } }));
    }
  } catch { /* event fan-out is best-effort */ }
}

/** True while any Process run holds the gate. */
export function isProcessingGateHeld() {
  return holdCount > 0;
}

/**
 * Hold the gate for one Process run. Returns an idempotent release function;
 * call it exactly when stems are installed, processing fails, or the run is
 * cancelled — whichever ends the critical path.
 * @returns {() => void} release
 */
export function acquireProcessingGate() {
  holdCount += 1;
  if (holdCount === 1) notify(true);
  let released = false;
  return function releaseProcessingGate() {
    if (released) return;
    released = true;
    holdCount = Math.max(0, holdCount - 1);
    if (holdCount === 0) {
      const parked = [...waiters];
      waiters.clear();
      for (const wake of parked) wake();
      notify(false);
    }
  };
}

/**
 * Park until no Process run holds the gate. Resolves immediately when the
 * gate is open. Rejects with AbortError if `signal` aborts while parked, so
 * a superseded analysis still cancels promptly instead of hanging.
 * @param {AbortSignal|null} [signal]
 * @returns {Promise<void>}
 */
export function waitForProcessingGate(signal = null) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (holdCount === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const wake = () => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      waiters.delete(wake);
      reject(abortError());
    };
    waiters.add(wake);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * Subscribe to gate transitions. The listener receives `held` (boolean) on
 * the 0→1 and 1→0 edges only. Returns an unsubscribe function.
 * @param {(held: boolean) => void} listener
 * @returns {() => void}
 */
export function onProcessingGateChange(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The pause-gate shape injected into pure core modules (AutoAnalysis) so
 * they can park/abort-retry without importing pipeline state.
 */
export const processingPauseGate = Object.freeze({
  isHeld: isProcessingGateHeld,
  wait: waitForProcessingGate,
  subscribe: onProcessingGateChange,
});

/** Test hook: force the gate open and drop parked waiters/listeners. */
export function __resetProcessingGateForTests() {
  holdCount = 0;
  const parked = [...waiters];
  waiters.clear();
  for (const wake of parked) wake();
  listeners.clear();
}

export default processingPauseGate;
