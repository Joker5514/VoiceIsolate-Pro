'use strict';
/**
 * Dec 26 2026 stems no-output: Randy's log ended at
 * ort.provider-verified (webgpu, bsrnn_vocals) with no stems and no error.
 * Provider announce happens inside createSessionFromBytes, BEFORE the
 * startup self-test — the first real inference — and that test had no
 * timeout, while load heartbeats masked the host stall watchdogs
 * (landing 180 s heartbeat credit, Engineer until its 300 s cap).
 * A hung first WebGPU run therefore produced neither output nor error.
 *
 * Fix pinned here:
 *  - self-test bounded by SELF_TEST_TIMEOUT_MS; WebGPU timeout falls back
 *    to a WASM retry session, WASM timeout fails visibly (behavioral below
 *    via a gated/hung self-test in the Node WASM harness);
 *  - Engineer heartbeat credit capped at 180 s of real progress (landing
 *    parity);
 *  - landing diag logs terminal process.failed / stems.received and
 *    stage/progress milestones, so the next log shows where it stopped.
 */
const fs = require('fs');
const path = require('path');
const { createMlWorker } = require('../scripts/quality/lib/mlworker-node.cjs');
const S = require('../scripts/quality/lib/signals.cjs');

const TIMEOUT = 120000;
const ROOT = path.join(__dirname, '..');

/** Hang the bsrnn self-test forever; shrink its timeout so the test is fast. */
function hangBsrnnSelfTest(code) {
  const anchor = 'async function runWorkerSelfTest(entry, sessionOrSessions) {';
  if (!code.includes(anchor)) throw new Error('[test] runWorkerSelfTest anchor not found');
  if (!code.includes('const SELF_TEST_TIMEOUT_MS = 45000;')) {
    throw new Error('[test] SELF_TEST_TIMEOUT_MS anchor not found');
  }
  return code
    .replace('const SELF_TEST_TIMEOUT_MS = 45000;', 'const SELF_TEST_TIMEOUT_MS = 300;')
    .replace(
      anchor,
      `${anchor}\n    if (entry.id === 'bsrnn_vocals') await new Promise(() => {});`,
    );
}

describe('hung startup self-test fails visibly instead of silent no-output', () => {
  let worker;
  beforeAll(async () => {
    worker = await createMlWorker({ patchSource: hangBsrnnSelfTest });
  }, TIMEOUT);

  test('separate rejects with a self-test timeout, bounded well under host watchdogs', async () => {
    const v = S.talker({ seconds: 1, seed: 5 });
    const t0 = Date.now();
    await expect(worker.separate([v.signal], { modelIds: ['bsrnn_vocals'] }))
      .rejects.toThrow(/Self-test bsrnn_vocals timed out after 300ms/);
    expect(Date.now() - t0).toBeLessThan(30000);
  }, TIMEOUT);
});

/**
 * Hang only the FIRST real session.run (inside queuedSessionRun, where a
 * device hang actually sits), then let every later run proceed. The
 * self-test timeout abandons that hung run; its queue slot must not stay
 * held forever — on WASM every model shares the '__wasm_global__' queue,
 * so a held slot poisons every later inference in the same worker
 * (Engineer retries included: that host does not recycle on a plain
 * worker 'error' the way landing does).
 */
function hangFirstSessionRun(code) {
  const anchor = 'const result = await session.run(feeds);';
  if (!code.includes(anchor)) throw new Error('[test] session.run anchor not found');
  if (!code.includes('const SELF_TEST_TIMEOUT_MS = 45000;')) {
    throw new Error('[test] SELF_TEST_TIMEOUT_MS anchor not found');
  }
  // 8 s, not 300 ms: the retry's legitimate WASM self-test must fit
  // inside the bound (it takes ~1 s in this harness).
  return code
    .replace('const SELF_TEST_TIMEOUT_MS = 45000;', 'const SELF_TEST_TIMEOUT_MS = 8000;')
    .replace(
      anchor,
      `if (!self.__vipHangFirstRun) { self.__vipHangFirstRun = 1; await new Promise(() => {}); }\n    ${anchor}`,
    );
}

describe('hung first session.run does not poison the inference queue', () => {
  let worker;
  beforeAll(async () => {
    worker = await createMlWorker({ patchSource: hangFirstSessionRun });
  }, TIMEOUT);

  test('first separate times out visibly, retry in same worker produces stems', async () => {
    const v = S.talker({ seconds: 1, seed: 5 });
    await expect(worker.separate([v.signal], { modelIds: ['bsrnn_vocals'] }))
      .rejects.toThrow(/Self-test bsrnn_vocals timed out after 8000ms/);
    const retry = await worker.separate([v.signal], { modelIds: ['bsrnn_vocals'] });
    expect(retry.clean?.[0]?.length).toBeGreaterThan(0);
    expect(retry.noise?.[0]?.length).toBe(retry.clean[0].length);
  }, TIMEOUT);
});

describe('source contracts', () => {
  const workerSrc = fs.readFileSync(path.join(ROOT, 'src/workers/MLWorker.js'), 'utf8');
  const landingSrc = fs.readFileSync(path.join(ROOT, 'public/landing.js'), 'utf8');
  const orchSrc = fs.readFileSync(path.join(ROOT, 'src/pipeline/ProcessingOrchestrator.js'), 'utf8');

  test('WebGPU self-test timeout disables WebGPU and retries on WASM', () => {
    expect(workerSrc).toMatch(/selfTestSessionOrFallback/);
    expect(workerSrc).toMatch(/err\?\.code !== 'VIP_TIMEOUT' \|\| SESSION_BACKENDS\[sessionKey\] !== 'webgpu'/);
    expect(workerSrc).toMatch(/disableWebGpu\(`self-test timeout:/);
    expect(workerSrc).toMatch(/reason: 'self-test-timeout'/);
  });

  test('every runWorkerSelfTest call site is timeout-bounded', () => {
    const calls = workerSrc.match(/await runWorkerSelfTest\(/g) || [];
    expect(calls).toHaveLength(0);
    const bounded = workerSrc.match(/withTimeout\(\s*\n?\s*runWorkerSelfTest\(/g) || [];
    expect(bounded.length).toBeGreaterThanOrEqual(4);
  });

  test('self-test timeout abandons the hung inference queue', () => {
    expect(workerSrc).toMatch(/function abandonHungInferenceRuns\(/);
    expect(workerSrc).toMatch(/abandonOnSelfTestTimeout\(Object\.values\(entry\.parts/);
    expect(workerSrc).toMatch(/if \(err\?\.code === 'VIP_TIMEOUT'\) abandonHungInferenceRuns\(sessionKey\);/);
    // Late-settling abandoned runs must not steal the new queue's depth.
    expect(workerSrc).toMatch(/_runQueueGeneration\[key\] \|\| 0\) === generation/);
  });

  test('ort-fallback stage carries requestId so hosts do not drop it as stale', () => {
    const fallbacks = workerSrc.match(/stage: 'ort-fallback'/g) || [];
    const withRequestId = workerSrc.match(/requestId: ACTIVE_REQUEST_ID,\n\s+stage: 'ort-fallback'/g) || [];
    expect(fallbacks.length).toBeGreaterThanOrEqual(2);
    expect(withRequestId).toHaveLength(fallbacks.length);
  });

  test('worker error carries code; Engineer recycles on VIP_TIMEOUT', () => {
    expect(workerSrc).toMatch(/code: err\?\.code \|\| null/);
    expect(orchSrc).toMatch(/msg\.code === 'VIP_TIMEOUT'/);
  });

  test('Engineer heartbeat credit capped like landing', () => {
    expect(orchSrc).toMatch(/Date\.now\(\) - lastRealProgressAt < 180000/);
  });

  test('landing logs terminal outcome and progress milestones', () => {
    expect(landingSrc).toMatch(/vipLog\('error', 'process\.failed'/);
    expect(landingSrc).toMatch(/vipLog\('info', 'stems\.received'/);
    expect(landingSrc).toMatch(/vipLog\('info', 'process\.progress'/);
    expect(landingSrc).toMatch(/msg\.stage === 'separate-fused'/);
    expect(landingSrc).toMatch(/vipLog\('error', 'process\.stalled'/);
  });
});
