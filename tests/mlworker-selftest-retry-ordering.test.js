'use strict';
/**
 * Z.ai audit Nov 29 (main 50910ef) — two MLWorker correctness bugs, both
 * confirmed in the actual code before fixing:
 *
 * Bug A (Z.ai F3/C3) — composite self-test bypass on retry.
 * getCompositeSessions (MLWorker.js:1720) skips the assembled-composite
 * self-test whenever ANY verdict is recorded. recordSelfTestVerdict
 * (MLWorker.js:493) records the failed verdict AND returns false on a hard
 * failure (passed === false, reason SELF_TEST_FAILED...), so the first call
 * throws — but the recorded failure makes every later call skip the test
 * and return the unverified composite sessions to the process path
 * (MLWorker.js:2306). A failed DFN3 self-test is never re-run and the
 * composite is used anyway.
 *
 * Bug B (Z.ai F4) — getSession returns before self-test finishes.
 * getSession (MLWorker.js:1036) stores the session in SESSIONS at :1077
 * (WASM retry path :1065) BEFORE awaiting runWorkerSelfTest at :1084
 * (:1068), and the cache-hit branch (:1037) returns it before the
 * in-flight check (:1044). A caller arriving in that window — e.g. a
 * process request racing a non-blocking warmup — receives a session whose
 * self-test has not finished (and which may then fail and be deleted).
 * Two process requests cannot race each other (enqueueRequest serialises
 * them), so the test races a warmup against a process request.
 *
 * Both tests use the harness patchSource seam (as audio-truth-pack.cjs
 * and measure-fricatives.cjs do) on dedicated worker instances; no
 * production code is touched by the patches.
 */
const { createMlWorker } = require('../scripts/quality/lib/mlworker-node.cjs');
const S = require('../scripts/quality/lib/signals.cjs');

const TIMEOUT = 120000;

/** Deterministic 1 s stereo fixture (same shape as mlworker-deepfilternet.test.js). */
function dfn3Input() {
  const v = S.talker({ seconds: 1, seed: 5 });
  const left = S.mixAtSnr(v.signal, S.whiteNoise(v.signal.length, 6), 5, v.active).mix;
  const right = S.mixAtSnr(v.signal, S.whiteNoise(v.signal.length, 9), 5, v.active).mix;
  return [left, right];
}

/** Force the deepfilternet3 composite self-test to hard-fail. */
function failDfn3SelfTest(code) {
  const anchor = 'async function runWorkerSelfTest(entry, sessionOrSessions) {';
  if (!code.includes(anchor)) throw new Error('[test] runWorkerSelfTest anchor not found');
  return code.replace(
    anchor,
    `${anchor}
    if (entry.id === 'deepfilternet3') return { passed: false, method: 'hash', outputSha256: null, expectedSha256: null, reason: 'SELF_TEST_FAILED: forced failure (test)', rms: 0, peak: 0 };`,
  );
}

/** Delay the bsrnn_vocals self-test 3 s and announce when it starts. */
function slowBsrnnSelfTest(code) {
  const anchor = 'async function runWorkerSelfTest(entry, sessionOrSessions) {';
  if (!code.includes(anchor)) throw new Error('[test] runWorkerSelfTest anchor not found');
  return code.replace(
    anchor,
    `${anchor}
    if (entry.id === 'bsrnn_vocals') {
      self.postMessage({ type: 'vip-test-selftest-started', modelId: entry.id });
      await new Promise((r) => setTimeout(r, 3000));
    }`,
  );
}

describe('Bug A — composite self-test bypass on retry (Z.ai F3/C3)', () => {
  let worker;
  beforeAll(async () => {
    worker = await createMlWorker({ patchSource: failDfn3SelfTest });
  }, TIMEOUT);

  test('a hard self-test failure refuses the composite on the first call AND on a retry', async () => {
    const input = dfn3Input();
    await expect(worker.separate(input, { modelIds: ['deepfilternet3'] }))
      .rejects.toThrow(/Self-test failed for 'deepfilternet3'/);
    // Retry must re-verify, not silently use the unverified composite.
    await expect(worker.separate(input, { modelIds: ['deepfilternet3'] }))
      .rejects.toThrow(/Self-test failed for 'deepfilternet3'/);
    // The capability record must still say unavailable — no stems were
    // produced from a failed model.
    const att = worker.getLastAttestation();
    expect(att.capabilities.deepfilternet3.state).toBe('unavailable');
    expect(att.capabilities.deepfilternet3.selfTest.passed).toBe(false);
  }, TIMEOUT);
});

describe('Bug B — getSession returns before self-test finishes (Z.ai F4)', () => {
  let worker;
  beforeAll(async () => {
    worker = await createMlWorker({ patchSource: slowBsrnnSelfTest });
  }, TIMEOUT);

  test('a process arriving during warmup self-test must wait for the self-test', async () => {
    const started = new Promise((resolve) => {
      const unsub = worker.on((m) => {
        if (m.type === 'vip-test-selftest-started' && m.modelId === 'bsrnn_vocals') {
          unsub();
          resolve();
        }
      });
    });
    // Warmup compiles bsrnn_vocals, then sits in the (patched) 3 s self-test.
    worker.send({ type: 'warmup', modelIds: ['bsrnn_vocals'] });
    await started;
    // The warmup self-test is in flight; on unpatched code the session is
    // already in SESSIONS. The process must not complete on that untested
    // session — it may only finish once the self-test has recorded.
    const attested = new Promise((resolve) => {
      const unsub = worker.on((m) => {
        if (m.type === 'model-attestation' && m.attestation?.capabilities?.bsrnn_vocals?.selfTest) {
          unsub();
          resolve();
        }
      });
    });
    const input = dfn3Input();
    const p = worker.separate([input[0]], { modelIds: ['bsrnn_vocals'] });
    const winner = await Promise.race([
      p.then(() => 'separate'),
      attested.then(() => 'attested'),
    ]);
    expect(winner).toBe('attested');
    await p; // must still succeed once the self-test has passed
  }, TIMEOUT);
});
