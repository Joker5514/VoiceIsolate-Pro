/**
 * VoiceIsolate Pro — ML Inference Worker (Layer 2: Workers)
 *
 * Classic Web Worker that owns the entire offline-inference lifecycle:
 *
 *   1. Fetch the .onnx model named by the manifest entry (same-origin
 *      /app/models — committed, trained spectral-mask networks)
 *   2. Verify its SHA-256 against the pinned manifest hash
 *   3. Cache verified bytes in IndexedDB (re-verified on every load)
 *   4. Run offline ONNX Runtime inference over the full file: STFT →
 *      batched magnitude-mask inference → masked iSTFT overlap-add
 *   5. Post back two stems as transferable Float32Arrays:
 *        clean  — the model's voice estimate
 *        noise  — the residual (input − clean)
 *
 * Protocol (postMessage):
 *   → { type: 'init', manifest: ManifestEntry[] }
 *   ← { type: 'ready', backend: 'wasm', gpuCandidate: boolean, providerVerified: false }
 *   ← { type: 'ort-provider', backend: 'webgpu'|'wasm', providerVerified: true }
 *   ← { type: 'model-attestation', attestation } (ML-02: after init and on
 *       every capability change; schemaVersion, workerInstanceId, issuedAt,
 *       per-model capabilities, self-test summary, runtime provider)
 *   → { type: 'self-test', requestId, modelId, force? } (ML-02: run/return
 *       the in-worker self-test verdict for one model)
 *   ← { type: 'self-test-result', requestId, modelId, passed, state, ...verdict }
 *   → { type: 'counters' } / { type: 'reset-counters' } (DSP-03: inference
 *       counts at the session.run boundary)
 *   ← { type: 'counters', requestId, sessionRuns, bySessionKey, startedAt }
 *   → { type: 'process', requestId, modelId, channelData: Float32Array[], sampleRate }
 *   → { type: 'process', requestId, modelIds: string[], channelData, sampleRate }
 *        (chain — runs models in series, e.g. vocals → denoise, for maximum
 *         isolation; each stage's clean output feeds the next)
 *   ← { type: 'progress', requestId, percent }
 *   ← { type: 'stage', requestId, stage, percent, modelId?, label? }
 *   ← { type: 'stems', requestId, clean: Float32Array[], noise: Float32Array[],
 *       sampleRate, passthrough: boolean, vadTrim } (vadTrim is a deferred
 *       placeholder when the Silero report is still running — see below)
 *   ← { type: 'vad-trim', requestId, vadTrim } (post-separation Silero VAD
 *       segment report, metadata only; posted after 'stems' so it never
 *       delays stem delivery. Hosts that do not consume it may ignore it.)
 *   → { type: 'warmup', modelIds: string[] }
 *   ← { type: 'warmed', modelIds: string[] }
 *   → { type: 'prefetch', modelIds: string[] }  (bytes only, no compile)
 *   ← { type: 'prefetched', modelIds: string[] }
 *   → { type: 'vad', requestId, samples: Float32Array, sampleRate }
 *   ← { type: 'vad-result', requestId, scores: Float32Array, times: Float32Array,
 *       hopSec, source: 'silero'|'unavailable' }
 *   → { type: 'universal_separate', requestId, waveform, sampleRate,
 *       mode?: 'auto'|'query', numSources?: number, queries?: string[] }
 *   ← { type: 'universal_separate_result', requestId, sources: [{id,label,pcm,mask?}],
 *       shape: { frames, bins } }
 *   ← { type: 'error', requestId?, message }
 *
 * This worker NEVER touches the DOM, never opens a microphone, and never
 * re-runs on slider changes — inference happens exactly once per file.
 * The manifest arrives via the init message (single source of truth lives in
 * src/core/ModelManifest.js; classic workers cannot import ES modules).
 */
'use strict';

importScripts('/lib/ort.min.js');
// Classic-worker helper: applies the immutable Engineer Mode snapshot inside
// the existing fused STFT/iSTFT. Do not convert this worker to ESM; ORT uses
// importScripts in this production path.
importScripts('/src/workers/EngineerSpectralControls.js');
// Classic-worker helper: mask-aware HF post-filter applied to the masked bins
// inside the same fused STFT/iSTFT (src/workers/HfPostFilter.js).
importScripts('/src/workers/HfPostFilter.js');
// Classic-worker helper: offline mains-hum notch run on each channel once per
// Process before the model chain (src/workers/MainsHumFilter.js).
importScripts('/src/workers/MainsHumFilter.js');
// Classic-worker helper: DeepFilterNet3 feature extraction, deep filter and
// its own 960-point STFT/iSTFT (src/workers/DeepFilterNet.js).
importScripts('/src/workers/DeepFilterNet.js');
// Optional causal harmonic tracker for the DFN3 branch (off unless
// processingConfig.harmonicTracker.enabled === true).
importScripts('/src/workers/HarmonicTracker.js');
// Classic-worker helper: Kaiser windowed-sinc rate conversion. The short-file
// path uses OfflineAudioContext; this is the in-worker path (Demucs and any
// other waveform model whose rate is not the file rate). Do not replace it
// with linear interpolation — that folds content above the lower Nyquist.
importScripts('/src/workers/BandlimitedResampler.js');
// Best-workers phase 2 classic wrappers (generated from src/core ESM).
importScripts('/src/workers/GtcrnEnhancer.js');
importScripts('/src/workers/InaSegmenter.js');
importScripts('/src/workers/Htd11kWorkerCore.js');
importScripts('/src/workers/SileroVadTrim.js');

// Canonical schema (keep in sync with ModelIdbSchema.js + ml-worker-fetch-cache.js)
const IDB_NAME = 'vip-model-cache';
const IDB_STORE = 'models';
const IDB_VERSION = 3;

/** Map of modelId → manifest entry, populated by 'init'. */
let MANIFEST = Object.create(null);

/** Map of sessionKey → InferenceSession (lazy, persistent for worker lifetime). */
const SESSIONS = Object.create(null);

/** In-flight session compiles — dedup concurrent getSession for the same key. */
const _sessionInflight = Object.create(null);

/** Serialize process requests — ONNX sessions are not safe for overlapping jobs. */
let _processChain = Promise.resolve();

/** Per-session ONNX run queue. WASM JSEP allows only one active run worker-wide. */
const _runQueues = Object.create(null);
/** Queued+running count per queue key; 0 lets a run start synchronously. */
const _runQueueDepth = Object.create(null);
/** Queue generation per key; bumped when a hung run is abandoned (below). */
const _runQueueGeneration = Object.create(null);

/** Actual backend used to compile each sessionKey ('webgpu' | 'wasm'). */
const SESSION_BACKENDS = Object.create(null);

/** Session keys pinned to WASM after a graph compile/OOM WebGPU failure. */
const _wasmSessionKeys = Object.create(null);

function sessionBackend(sessionKey) {
  if (sessionKey && SESSION_BACKENDS[sessionKey]) return SESSION_BACKENDS[sessionKey];
  if (sessionKey && _wasmSessionKeys[sessionKey]) return 'wasm';
  if (_webgpuDisabledReason) return 'wasm';
  return BACKEND || 'wasm';
}

function disableWebGpu(reason) {
  _webgpuDisabledReason = String(reason || 'device-loss').slice(0, 240);
  for (const key of Object.keys(SESSION_BACKENDS)) {
    if (SESSION_BACKENDS[key] !== 'webgpu') continue;
    delete SESSIONS[key];
    _wasmSessionKeys[key] = true;
    delete SESSION_BACKENDS[key];
  }
}

function inferenceQueueKey(sessionKey) {
  return sessionBackend(sessionKey) === 'webgpu' ? sessionKey : '__wasm_global__';
}

/**
 * Abandon the inference queue(s) a timed-out self-test was running on.
 * withTimeout only stops WAITING for the hung run — queuedSessionRun's
 * finally never executes while session.run never settles, so the queue
 * tail/depth stay held. On WASM every model shares '__wasm_global__', so
 * one hung first run poisoned every later inference in this worker:
 * Engineer retries (that host does not recycle on a plain worker error)
 * timed out at the self-test forever, and an optional lane's caught
 * timeout (ina/gtcrn) left the main chain queued behind the hung run
 * until the host stall watchdog killed the job. Resetting the queue lets
 * the next run start; the abandoned run, if it ever settles, finds its
 * generation stale and cannot steal the new queue's depth. This mirrors
 * the WebGPU self-test fallback, which already runs WASM while the hung
 * WebGPU run is outstanding.
 * @param {string|string[]} sessionKeys
 */
function abandonHungInferenceRuns(sessionKeys, opts = {}) {
  for (const sessionKey of [].concat(sessionKeys || [])) {
    const key = inferenceQueueKey(sessionKey);
    _runQueueGeneration[key] = (_runQueueGeneration[key] || 0) + 1;
    _runQueueDepth[key] = 0;
    _runQueues[key] = Promise.resolve();
    // Quarantine the session the hung run is executing on: resetting the
    // queue alone let the next job start a second concurrent WASM run on
    // that same InferenceSession (the queue exists to prevent exactly
    // that). Dropping it from SESSIONS forces the next getSession to
    // compile a fresh session; the abandoned run, if it ever settles,
    // finishes on the orphaned object nobody else can reach. A hung run
    // on the main chain still propagates VIP_TIMEOUT to the host, which
    // recycles the whole worker — the only true kill.
    // opts.quarantine === false: queue-wait timeouts abandon the queue
    // generation without dropping the WAITING run's session — that session
    // never ran; the hung run's own timeout already quarantined its own.
    if (opts.quarantine !== false && sessionKey && SESSIONS[sessionKey]) delete SESSIONS[sessionKey];
  }
}

/** .catch handler for timeout-bounded self-tests: abandon, then rethrow. */
function abandonOnSelfTestTimeout(sessionKeys) {
  return (err) => {
    if (err?.code === 'VIP_TIMEOUT') abandonHungInferenceRuns(sessionKeys);
    throw err;
  };
}

/**
 * Inference loops only await ORT promises, which settle as microtasks, so a
 * 'cancel' message (a macrotask) was not dispatched until the whole file had
 * been processed. The host's 1.5 s cancel grace then expired and recycled the
 * worker, and the next Process paid a full model reload. Yield one macrotask
 * per CANCEL_POLL_MS of work so cancel is seen between batches.
 */
const CANCEL_POLL_MS = 100;
let _lastCancelPoll = null;
const pollNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
async function cancellationPoint(requestId) {
  checkCancelled(requestId);
  if (_lastCancelPoll == null) _lastCancelPoll = pollNow();
  if (pollNow() - _lastCancelPoll >= CANCEL_POLL_MS && typeof setTimeout === 'function') {
    await new Promise((resolve) => setTimeout(resolve, 0));
    _lastCancelPoll = pollNow();
  }
  checkCancelled(requestId);
}

async function queuedSessionRun(sessionKey, session, feeds, requestId) {
  checkCancelled(requestId);
  const key = inferenceQueueKey(sessionKey);
  const generation = _runQueueGeneration[key] || 0;
  const depth = _runQueueDepth[key] || 0;
  _runQueueDepth[key] = depth + 1;
  let release;
  const tail = new Promise((resolve) => { release = resolve; });
  const prev = _runQueues[key] || Promise.resolve();
  _runQueues[key] = tail;
  try {
    if (depth > 0) {
      // Contended: wait FIFO. The macrotask cancel poll lives here (and in
      // the batch loops) so a cancel message is still dispatched regularly;
      // the uncontended fast path below starts session.run synchronously,
      // which is what lets the fused pipeline launch batch k+1 inference
      // before the JS apply/iSTFT of batch k-1 instead of after it
      // (await layers would otherwise defer the run past that sync block).
      await cancellationPoint(requestId);
      // Bounded queue wait (Dec 28 audit): a run queued behind a hung run
      // previously waited on `prev` with no timeout — the run bound only
      // started after dequeue. Bound the wait at 4x the per-run bound
      // (legit FIFO waits are one batch deep; this only fires on a hang),
      // then abandon the queue generation so sibling waiters abort via the
      // generation check below instead of waking into a stale queue.
      try {
        await withTimeout(prev, sessionRunTimeoutMs(sessionKey) * 4,
          `Inference queue wait ${sessionKey || 'session'}`);
      } catch (err) {
        if (err?.code === 'VIP_TIMEOUT') {
          abandonHungInferenceRuns(sessionKey, { quarantine: false });
        }
        throw err;
      }
      // Stale-generation guard: if the queue was abandoned while we waited
      // (hung predecessor), do NOT proceed to run on the captured session
      // when the old tail finally releases — that put a second run on the
      // shared WASM global concurrently with the new generation, on a
      // quarantined session. Abort as a timeout instead; optional lanes
      // catch it, the main chain's host recycles the worker.
      if ((_runQueueGeneration[key] || 0) !== generation) {
        const err = new Error(
          `Inference ${sessionKey || 'session'} aborted: queue generation abandoned (hung predecessor)`);
        err.code = 'VIP_TIMEOUT';
        throw err;
      }
      checkCancelled(requestId);
    }
    // DSP-03: count at the actual model-invocation boundary. This is the
    // only session.run call in the worker — every inference passes here.
    recordSessionRun(sessionKey);
    // Bounded run: every caller feeds one chunk/batch/frame, never a whole
    // file, so a run that does not settle inside the bound is hung, not
    // slow. Without this, an optional lane's hung run (GTCRN/ina) produced
    // no progress and the host stall watchdog killed the whole job —
    // finished BSRNN stem included — instead of the lane's own catch
    // returning the stem unchanged. On timeout the queue is abandoned and
    // the session quarantined (abandonHungInferenceRuns), then the coded
    // error propagates: optional lanes catch it, the main chain's host
    // recycles the worker on VIP_TIMEOUT.
    let result;
    try {
      result = await withTimeout(
        (async () => {
          const result = await session.run(feeds);
          return result;
        })(),
        sessionRunTimeoutMs(sessionKey),
        `Inference ${sessionKey || 'session'}`,
      );
    } catch (err) {
      if (err?.code === 'VIP_TIMEOUT') abandonHungInferenceRuns(sessionKey);
      throw err;
    }
    checkCancelled(requestId);
    return result;
  } finally {
    // A run abandoned after a self-test timeout (abandonHungInferenceRuns)
    // must not decrement the replacement queue's depth if it settles late.
    if ((_runQueueGeneration[key] || 0) === generation) _runQueueDepth[key] -= 1;
    release();
  }
}

/** Preferred execution backend from the one-shot GPU probe (not mutated by per-session fallback). */
let BACKEND = null;
/** Last verified session provider announced to the UI. */
let _announcedProvider = null;
/** Worker-wide WebGPU disable reason (device loss). Null while WebGPU remains eligible. */
let _webgpuDisabledReason = null;

function announceVerifiedProvider(provider, sessionKey) {
  if (provider !== 'webgpu' && provider !== 'wasm') return;
  // A later WASM session must not hide a live WebGPU session.
  // Device loss clears that eligibility, so the WASM retry is announced.
  if (provider === 'wasm' && _announcedProvider === 'webgpu' && !_webgpuDisabledReason) return;
  if (_announcedProvider === provider) return;
  _announcedProvider = provider;
  self.postMessage({
    type: 'ort-provider',
    backend: provider,
    providerVerified: true,
    sessionKey,
  });
}

// ─── ML-01 / ML-02 / DSP-03 — integrity, self-test, attestation, counters ──
// (LOCAL 2026-11-25, finish plan)
//
// Worker instance identity: a new Worker() boot gets a new id. The browser
// records the first attestation's id as current; any later attestation with
// a different id means the worker was recycled, and the browser invalidates
// its stored attestation (ML-02: invalidated on restart OR model change).
const WORKER_INSTANCE_ID = (() => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* fall through to the fallback below */ }
  return `vip-worker-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`;
})();
const ATTESTATION_SCHEMA_VERSION = 1;
const SELF_TEST_VERSION = 'worker-selftest-v1';
const SELF_TEST_FIXTURE_ID = 'worker-selftest-noise-1s-v1';
/** @type {Record<string, { id: string, state: 'pending'|'ready'|'degraded'|'unavailable', reason?: string|null, sha256?: string|null, provider?: string|null, selfTest?: object|null }>} */
const MODEL_CAPABILITIES = Object.create(null);

/** Disabled preset names, from the init payload (authoritative source: PresetCalibration via the host). */
const _disabledPresets = new Set();
/** Canonical Standard config, from the init payload (authoritative source: PresetCalibration via the host). */
let _standardConfig = null;

/**
 * Merge a capability patch and re-emit the attestation. The worker is the
 * authority on its own model state; the browser only validates the
 * attestation it receives.
 * @param {string} id
 * @param {object} patch
 */
function setCapability(id, patch) {
  const prev = MODEL_CAPABILITIES[id] || { id, state: 'pending', reason: null, sha256: null, provider: null, selfTest: null };
  MODEL_CAPABILITIES[id] = { ...prev, ...patch, id };
  emitAttestation();
}

function attestationSelfTestSummary() {
  const caps = Object.values(MODEL_CAPABILITIES);
  const pinned = caps.filter((c) => c.selfTest?.pinned === true);
  const passed = pinned.filter((c) => c.selfTest?.passed === true).length;
  const failed = pinned.filter((c) => c.selfTest?.passed === false).map((c) => c.id);
  return {
    passed: pinned.length > 0 && failed.length === 0 && passed === pinned.length,
    testVersion: SELF_TEST_VERSION,
    fixtureId: SELF_TEST_FIXTURE_ID,
    pinned: pinned.length,
    passedCount: passed,
    failed,
  };
}

function buildWorkerAttestation() {
  const capabilities = Object.create(null);
  for (const [id, cap] of Object.entries(MODEL_CAPABILITIES)) {
    capabilities[id] = { ...cap, selfTest: cap.selfTest ? { ...cap.selfTest } : null };
  }
  return {
    schemaVersion: ATTESTATION_SCHEMA_VERSION,
    workerInstanceId: WORKER_INSTANCE_ID,
    issuedAt: Date.now(),
    capabilities,
    selfTest: attestationSelfTestSummary(),
    runtime: {
      executionProvider: _announcedProvider || 'unverified',
      backend: BACKEND || 'unverified',
    },
  };
}

function emitAttestation() {
  self.postMessage({ type: 'model-attestation', attestation: buildWorkerAttestation() });
}

/**
 * DSP-03: inference counters at the actual model-invocation boundary
 * (queuedSessionRun is the only caller of session.run in this worker).
 * A slider sweep that runs zero inference must leave these at zero; any
 * claim of "no re-inference" is checkable against them.
 */
const _inferenceCounters = {
  sessionRuns: 0,
  bySessionKey: Object.create(null),
  startedAt: Date.now(),
};
function recordSessionRun(sessionKey) {
  _inferenceCounters.sessionRuns += 1;
  _inferenceCounters.bySessionKey[sessionKey] = (_inferenceCounters.bySessionKey[sessionKey] || 0) + 1;
}
function getInferenceCounters() {
  return {
    sessionRuns: _inferenceCounters.sessionRuns,
    bySessionKey: { ..._inferenceCounters.bySessionKey },
    startedAt: _inferenceCounters.startedAt,
  };
}
function resetInferenceCounters() {
  _inferenceCounters.sessionRuns = 0;
  _inferenceCounters.bySessionKey = Object.create(null);
  _inferenceCounters.startedAt = Date.now();
}

/**
 * ML-02 self-test fixture: 1 s of deterministic white noise at 48 kHz.
 * mulberry32 uses integer ops only, so the fixture is bit-identical on
 * every JS engine (no Math.sin / Math.random). It is NOT the S3 fixture
 * (scripts/quality/model-self-test.cjs, talker + mix — not reproducible
 * inside a classic worker); the S3 pins stay as the independent external
 * check, and this fixture gets its own pins (workerSelfTest in the
 * manifest, measured in Node via the 'self-test' message).
 * @returns {Float32Array}
 */
function workerSelfTestFixture() {
  const n = 48000;
  const out = new Float32Array(n);
  let seed = 41;
  for (let i = 0; i < n; i++) {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const u = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    out[i] = (u * 2 - 1) * 0.1;
  }
  return out;
}

async function sha256Float32Hex(arr) {
  return sha256Hex(arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength));
}

/**
 * Behavioral sanity for a model output: finite, correct length, sane level.
 * Used as the fallback when an exact-hash comparison cannot apply (WebGPU
 * runs are not bit-pinned — no WebGPU reference exists in this VM — and when
 * a WASM hash mismatches: the model still proves it runs, but the capability
 * is flagged degraded rather than silently trusted).
 * @param {Float32Array} out
 * @param {number} expectedLength
 * @returns {{ ok: boolean, reason: string|null, rms: number, peak: number }}
 */
function selfTestBehavioralCheck(out, expectedLength) {
  if (!out || out.length !== expectedLength) {
    return { ok: false, reason: `output length ${out?.length ?? 0} !== ${expectedLength}`, rms: 0, peak: 0 };
  }
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    const v = out[i];
    if (!Number.isFinite(v)) return { ok: false, reason: 'non-finite output sample', rms: 0, peak: 0 };
    sumSq += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const rms = Math.sqrt(sumSq / out.length);
  if (rms < 1e-6) return { ok: false, reason: 'silent output (rms < 1e-6)', rms, peak };
  if (peak > 1.5) return { ok: false, reason: `output peak ${peak.toFixed(3)} > 1.5`, rms, peak };
  return { ok: true, reason: null, rms, peak };
}

/**
 * ML-02: run the in-worker self-test for one loaded model and return the
 * verdict. Spectral-mask: hum-removed fixture → fused chain with
 * processingConfig null (maskStrength 1 = as trained, matching the pin
 * measurement) → output hash. DeepFilterNet composite: hum-removed
 * fixture → runDeepFilterNetEntry → output hash. VAD: one 512-sample
 * chunk through the session directly (mirrors runVadRequest's feed) →
 * behavioral check only (no hash pin exists for VAD).
 *
 * passed === true only on an exact hash match against the manifest
 * workerSelfTest pin AND only when the session backend is WASM (the pin
 * is a WASM reference; no WebGPU reference exists in this VM — a WebGPU
 * run records its hash but decides on the behavioral check alone).
 * A WASM hash mismatch with a passing behavioral check is a SOFT failure
 * (passed false, reason SELF_TEST_HASH_MISMATCH): thread-count
 * nondeterminism can move last-ulp results between machines, which is
 * not evidence of a corrupt model. The hard integrity gate is the
 * manifest SHA-256 refusal in verifyIntegrity, not this. A behavioral
 * failure or a thrown run is a HARD failure (passed false, reason
 * SELF_TEST_FAILED) and the caller must refuse the session.
 * @param {object} entry manifest entry
 * @param {object} sessionOrSessions InferenceSession (or {enc, erb_dec, df_dec} for composites)
 * @returns {Promise<{ passed: boolean|null, method: string, outputSha256: string|null, expectedSha256: string|null, reason: string|null, rms: number, peak: number }>}
 */
async function runWorkerSelfTest(entry, sessionOrSessions) {
  const pin = entry.workerSelfTest || null;
  const expectedSha256 = pin?.expectedOutputSha256 || null;
  const fixture = workerSelfTestFixture();
  let input = fixture;
  if (typeof self.removeMainsHum === 'function') {
    const r = await self.removeMainsHum(fixture, 48000, () => cancellationPoint(null));
    input = r.samples;
  }
  const backend = sessionBackend(entry.id);
  const noop = () => {};
  let clean = null;
  if (entry.strategy === 'spectral-mask') {
    clean = await runFusedSpectralMaskChain(
      [{ entry, session: sessionOrSessions }], input, noop, null, 48000, null,
    );
  } else if (entry.strategy === 'deepfilternet') {
    clean = await runDeepFilterNetEntry(entry, sessionOrSessions, input, noop, null);
  } else if (entry.strategy === 'vad') {
    // One chunk, mirroring runVadRequest's feed (48 kHz → 16 kHz, step 3).
    const step = 3;
    const chunk = new Float32Array(SILERO_CHUNK);
    for (let i = 0; i < SILERO_CHUNK; i++) {
      const j = i * step;
      const prev = j > 0 ? input[j - 1] : input[j];
      const next = j < input.length - 1 ? input[j + 1] : input[j];
      chunk[i] = 0.25 * prev + 0.5 * input[j] + 0.25 * next;
    }
    const state = new Float32Array(2 * 1 * 128);
    const framed = new Float32Array(576); framed.set(chunk, 64); // v5: 64 ctx + 512
    const srData = typeof BigInt64Array !== 'undefined'
      ? BigInt64Array.from([BigInt(SILERO_SR)])
      : new Int32Array([SILERO_SR]);
    const result = await queuedSessionRun(entry.id, sessionOrSessions, {
      input: new ort.Tensor('float32', framed, [1, 576]),
      state: new ort.Tensor('float32', state, [2, 1, 128]),
      sr: new ort.Tensor(typeof BigInt64Array !== 'undefined' ? 'int64' : 'int32', srData, []),
    }, null);
    const score = result.output?.data?.[0];
    const ok = Number.isFinite(score) && score >= 0 && score <= 1;
    return {
      passed: ok,
      method: 'behavioral',
      outputSha256: null,
      expectedSha256: null,
      reason: ok ? null : `VAD self-test score ${String(score)} not in [0, 1]`,
      rms: ok ? score : 0,
      peak: ok ? score : 0,
    };
  } else if (entry.strategy === 'gtcrn' || entry.strategy === 'ina-segmenter') {
    // Behavioral: run the real helper on the fixture; no hash pin invented.
    try {
      if (entry.strategy === 'gtcrn') {
        // No resample injection: the cascade default is the chunked
        // speech resampler (see runGtcrnCascade). Self-test must exercise
        // the same path production runs.
        const enh = new self.vipGtcrn.GtcrnEnhancer({ ort, session: { run: (f) => queuedSessionRun(entry.id, sessionOrSessions, f, null) },
          fallback: 'throw' });
        const r = await enh.enhanceWithReport(input.subarray(0, 16000), { sampleRate: 48000 });
        const ok = r.applied && r.samples.length === 16000;
        return { passed: ok, method: 'behavioral', outputSha256: null, expectedSha256: null,
          reason: ok ? null : `GTCRN self-test not applied: ${r.reason}`, rms: 0, peak: 0 };
      }
      const seg = new self.vipIna.InaSegmenter({ createSession: async () => ({ run: (f) => queuedSessionRun(entry.id, sessionOrSessions, f, null), outputNames: ['output'] }), Tensor: ort.Tensor, model: entry.url });
      const r = await seg.analyze([input], 48000, { maxWindows: 1, windowSec: 1 });
      const ok = r.available && ['allow', 'veto', 'abstain'].includes(r.htdGate);
      return { passed: ok, method: 'behavioral', outputSha256: null, expectedSha256: null,
        reason: ok ? null : 'ina self-test unavailable', rms: 0, peak: 0 };
    } catch (err) {
      return { passed: false, method: 'behavioral', outputSha256: null, expectedSha256: null,
        reason: `SELF_TEST_FAILED: ${err.message}`, rms: 0, peak: 0 };
    }
  } else if (entry.strategy === 'htd11k') {
    return { passed: null, method: 'none', outputSha256: null, expectedSha256: null,
      reason: 'HTD lazy opt-in: no self-test download', rms: 0, peak: 0 };
  } else {
    return {
      passed: null,
      method: 'none',
      outputSha256: null,
      expectedSha256: null,
      reason: `no worker self-test for strategy '${entry.strategy}'`,
      rms: 0,
      peak: 0,
    };
  }
  const behavioral = selfTestBehavioralCheck(clean, input.length);
  if (!behavioral.ok) {
    return {
      passed: false,
      method: 'hash',
      outputSha256: null,
      expectedSha256,
      reason: `SELF_TEST_FAILED: ${behavioral.reason}`,
      rms: behavioral.rms,
      peak: behavioral.peak,
    };
  }
  const outputSha256 = await sha256Float32Hex(clean);
  if (!expectedSha256) {
    return {
      passed: null,
      method: 'hash',
      outputSha256,
      expectedSha256: null,
      reason: 'SELF_TEST_UNPINNED: no workerSelfTest pin in manifest for this model',
      rms: behavioral.rms,
      peak: behavioral.peak,
    };
  }
  if (backend !== 'wasm') {
    // WebGPU runs are not bit-pinned; the hash is recorded for forensics
    // but only the behavioral check decides.
    return {
      passed: true,
      method: 'behavioral',
      outputSha256,
      expectedSha256,
      reason: `hash recorded but not compared (backend ${backend} has no bit-pin)`,
      rms: behavioral.rms,
      peak: behavioral.peak,
    };
  }
  if (outputSha256 === expectedSha256) {
    return {
      passed: true,
      method: 'hash',
      outputSha256,
      expectedSha256,
      reason: null,
      rms: behavioral.rms,
      peak: behavioral.peak,
    };
  }
  return {
    passed: false,
    method: 'hash',
    outputSha256,
    expectedSha256,
    reason: `SELF_TEST_HASH_MISMATCH: got ${outputSha256}, want ${expectedSha256} (behavioral check passed; see runWorkerSelfTest)`,
    rms: behavioral.rms,
    peak: behavioral.peak,
  };
}

/**
 * Record a self-test verdict in the capability table.
 * @param {object} entry manifest entry
 * @param {object} verdict runWorkerSelfTest result
 * @returns {boolean} true when the session may be used, false on hard failure (caller must refuse it)
 */
function recordSelfTestVerdict(entry, verdict) {
  const selfTest = {
    passed: verdict.passed,
    pinned: Boolean(verdict.expectedSha256),
    method: verdict.method,
    outputSha256: verdict.outputSha256,
    expectedSha256: verdict.expectedSha256,
    reason: verdict.reason,
  };
  if (verdict.passed === true) {
    setCapability(entry.id, {
      state: 'ready',
      provider: sessionBackend(entry.id),
      sha256: entry.sha256 || null,
      selfTest,
    });
    return true;
  }
  if (verdict.passed === false && String(verdict.reason || '').startsWith('SELF_TEST_FAILED')) {
    setCapability(entry.id, {
      state: 'unavailable',
      reason: verdict.reason,
      provider: sessionBackend(entry.id),
      sha256: entry.sha256 || null,
      selfTest,
    });
    return false;
  }
  if (verdict.passed === false) {
    // Hash mismatch with a passing behavioral check: degraded, usable.
    setCapability(entry.id, {
      state: 'degraded',
      reason: verdict.reason,
      provider: sessionBackend(entry.id),
      sha256: entry.sha256 || null,
      selfTest,
    });
    return true;
  }
  // passed === null: no pin (hash) or no test for this strategy (none).
  setCapability(entry.id, {
    state: verdict.method === 'none' ? 'ready' : 'degraded',
    reason: verdict.reason,
    provider: sessionBackend(entry.id),
    sha256: entry.sha256 || null,
    selfTest,
  });
  return true;
}

/**
 * Run (or re-run) the self-test for one model and return the verdict.
 * Composite entries test the assembled sessions; part entries refuse
 * (test the composite instead). A cached session reuses its recorded
 * verdict unless force re-runs the test.
 * @param {object} entry
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<object>} runWorkerSelfTest verdict
 */
async function runSelfTestForModel(entry, { force = false } = {}) {
  if (entry.strategy === 'deepfilternet-part') {
    throw new Error(`[VIP][MLWorker] '${entry.id}' is part of a composite model; self-test its composite entry instead.`);
  }
  if (entry.composite) {
    const sessions = await getCompositeSessions(entry, null);
    const verdict = await withTimeout(runWorkerSelfTest(entry, sessions), SELF_TEST_TIMEOUT_MS, `Self-test ${entry.id}`)
      .catch(abandonOnSelfTestTimeout(Object.values(entry.parts || {})));
    if (!recordSelfTestVerdict(entry, verdict)) {
      throw new Error(`[VIP][MLWorker] Self-test failed for '${entry.id}': ${verdict.reason}`);
    }
    return verdict;
  }
  const session = await getSession(entry, entry.id, { quiet: true });
  if (!force) {
    const recorded = MODEL_CAPABILITIES[entry.id]?.selfTest;
    if (recorded) return recorded;
  }
  const verdict = await withTimeout(runWorkerSelfTest(entry, session), SELF_TEST_TIMEOUT_MS, `Self-test ${entry.id}`)
    .catch((err) => {
      // A forced re-test that hangs leaves a published session whose queue
      // is held by the hung run — unpublish it like a hard verdict failure.
      if (err?.code === 'VIP_TIMEOUT') delete SESSIONS[entry.id];
      return abandonOnSelfTestTimeout(entry.id)(err);
    });
  if (!recordSelfTestVerdict(entry, verdict)) {
    delete SESSIONS[entry.id];
    throw new Error(`[VIP][MLWorker] Self-test failed for '${entry.id}': ${verdict.reason}`);
  }
  return verdict;
}

/** Active process request id for stage/progress messages. */
let ACTIVE_REQUEST_ID = null;

/** Request-scoped cancellation survives queueing and cannot affect later jobs. */
const _cancelledRequests = new Set();

class CancellationError extends Error {
  constructor(requestId) {
    super(`[VIP][MLWorker] request ${requestId} cancelled`);
    this.name = 'AbortError';
    this.code = 'VIP_CANCELLED';
  }
}

/** Throws a cancellation error if requestId has been cancelled. */
function checkCancelled(requestId) {
  if (requestId != null && _cancelledRequests.has(requestId)) throw new CancellationError(requestId);
}

function postRequestProgress(requestId, message) {
  checkCancelled(requestId);
  self.postMessage({ requestId, ...message });
}

const SESSION_COMPILE_TIMEOUT_MS = 90000;
/**
 * Outer bound for a whole createSessionFromBytes call (WebGPU attempt +
 * WASM retry, each per-attempt bounded above, plus TOCTOU re-verify).
 * Must exceed one attempt, or the outer timer pre-empts the fallback.
 */
const SESSION_CREATE_TOTAL_TIMEOUT_MS = SESSION_COMPILE_TIMEOUT_MS * 2 + 15000;
/**
 * Bound on the 1 s startup self-test — the first real inference a session
 * runs. Dec 26 2026 stems log: ort.provider-verified (webgpu, bsrnn_vocals)
 * was the last line and no output ever arrived. Provider announce happens
 * inside createSessionFromBytes, BEFORE this self-test, and the test had
 * no timeout: a hung first WebGPU run was masked by load heartbeats
 * (landing credits them for 180 s, Engineer until its 300 s cap), so the
 * user got neither stems nor an error for minutes. 45 s is generous for a
 * 1 s fixture even on slow WASM; on timeout a WebGPU session falls back to
 * WASM (below), a WASM session fails visibly.
 */
const SELF_TEST_TIMEOUT_MS = 45000;

/**
 * Per-run bound for queuedSessionRun. All runs are one batch/chunk/frame:
 * spectral batches (≤512 frames), waveform segments (~7.8 s), HTD chunks,
 * DFN chunks, universal ≤4 s windows. 60 s is far beyond a healthy chunk
 * even on slow WASM, yet bounded so a hung run fails visibly instead of
 * relying on the host's 45 s no-progress watchdog (which load heartbeats
 * can mask and which kills the whole job). Small-frame optional lanes
 * (GTCRN frame, Silero chunk, ina segment) get 20 s so their catch —
 * return the finished stem unchanged — fires well inside that watchdog.
 */
const SESSION_RUN_TIMEOUT_MS = 60000;
const SESSION_RUN_TIMEOUT_SMALL_MS = 20000;
function sessionRunTimeoutMs(sessionKey) {
  return ['gtcrn', 'vad', 'vad_int8', 'ina_smn'].includes(sessionKey)
    ? SESSION_RUN_TIMEOUT_SMALL_MS
    : SESSION_RUN_TIMEOUT_MS;
}

const IDB_TIMEOUT_MS = 10000;
const MODEL_FETCH_TIMEOUT_MS = 120000;

function withTimeout(promise, ms, label) {
  const p = Promise.resolve(promise);
  if (typeof setTimeout !== 'function' || !Number.isFinite(ms) || ms <= 0) {
    return p;
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`[VIP][MLWorker] ${label} timed out after ${ms}ms`);
      err.code = 'VIP_TIMEOUT';
      reject(err);
    }, ms);
    const clear = () => {
      if (typeof clearTimeout === 'function') clearTimeout(timer);
    };
    p.then(
      (value) => { clear(); resolve(value); },
      (err) => { clear(); reject(err); },
    );
  });
}

function disposeTensors(bag) {
  if (!bag || typeof bag !== 'object') return;
  if (typeof bag.dispose === 'function') {
    try { bag.dispose(); } catch { /* ignore */ }
    return;
  }
  for (const k of Object.keys(bag)) {
    try { bag[k]?.dispose?.(); } catch { /* ignore */ }
  }
}

/** When true, cache I/O is proxied to the main thread (filesystem-first on desktop). */
let USE_DESKTOP_CACHE = false;

let _cacheReqId = 0;
/** @type {Map<number, { resolve: Function, reject: Function }>} */
const _cachePending = new Map();

// ─── IndexedDB model byte-cache (single connection — no open/close per op) ───

let _idb = null;
let _idbPromise = null;

function openDb() {
  if (_idb) return Promise.resolve(_idb);
  if (_idbPromise) return _idbPromise;
  _idbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      const oldVersion = ev.oldVersion || 0;
      // v2 used keyPath:'key' — cannot alter keyPath; rebuild store as key-value.
      if (oldVersion > 0 && oldVersion < 3 && db.objectStoreNames.contains(IDB_STORE)) {
        try { db.deleteObjectStore(IDB_STORE); } catch { /* ignore */ }
      }
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      _idb = db;
      // Release the cache for Clear Local Data or another tab's upgrade; the
      // next read reopens it (a deleted cache is just a miss).
      db.onversionchange = () => {
        try { db.close(); } catch { /* ignore */ }
        if (_idb === db) {
          _idb = null;
          _idbPromise = null;
        }
      };
      resolve(db);
    };
    req.onerror = () => { _idbPromise = null; reject(req.error); };
  });
  return _idbPromise;
}

async function idbGet(key) {
  const db = await withTimeout(openDb(), IDB_TIMEOUT_MS, 'IndexedDB open (get)');
  return withTimeout(new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  }), IDB_TIMEOUT_MS, `IndexedDB get ${key}`);
}

async function idbPut(key, value) {
  const db = await withTimeout(openDb(), IDB_TIMEOUT_MS, 'IndexedDB open (put)');
  return withTimeout(new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  }), IDB_TIMEOUT_MS, `IndexedDB put ${key}`);
}

/**
 * Stage progress, deduped everywhere and throttled for GTCRN. GTCRN
 * reports every 64 frames (~2.2/s on long files); the host only needs
 * ~2 updates/s. Rules: a stage change, a label (phase) change, or a
 * terminal percent (≥99) posts immediately; an identical
 * stage+percent+label is dropped for every stage; GTCRN same-phase
 * percent movement inside POST_STAGE_MIN_INTERVAL_MS is dropped (the
 * next report carries the newer percent, so nothing is lost but paint
 * churn). Other stages (hum notches, load steps) are naturally sparse
 * and keep their exact cadence — hosts/watchdogs pin it.
 */
const POST_STAGE_MIN_INTERVAL_MS = 500;
let _lastPostStage = null;
function postStage(stage, percent, extra = {}) {
  if (ACTIVE_REQUEST_ID == null) return;
  checkCancelled(ACTIVE_REQUEST_ID);
  const label = extra.label || '';
  // Phase identity ignores embedded percents ("…enhancing… (42%)"), so a
  // percent ticking inside the label cannot defeat the throttle, while a
  // real phase change (resample → enhance) still posts immediately.
  const phase = label.replace(/[\d.]+%?/g, '#');
  const now = Date.now();
  const last = _lastPostStage;
  if (last && last.requestId === ACTIVE_REQUEST_ID && last.stage === stage) {
    if (last.percent === percent && last.label === label) return;
    if (stage === 'gtcrn' && last.phase === phase && percent < 99
      && now - last.at < POST_STAGE_MIN_INTERVAL_MS) return;
  }
  _lastPostStage = { requestId: ACTIVE_REQUEST_ID, stage, percent, label, phase, at: now };
  self.postMessage({ type: 'stage', requestId: ACTIVE_REQUEST_ID, stage, percent, ...extra });
}

/**
 * Phone-head cap. Default is the historical constrained?2:4 formula.
 * The override is inert unless phoneHeadCapSwitch is exactly true.
 */
function resolveHeadConcurrency(processingConfig) {
  const fallback = isConstrainedDevice() ? 2 : 4;
  if (!processingConfig || processingConfig.phoneHeadCapSwitch !== true) return fallback;
  const override = Number(processingConfig.phoneHeadConcurrency);
  if (Number.isInteger(override) && override >= 1 && override <= 4) return override;
  return fallback;
}

/** True on Android WebView / Capacitor / small phones (lower peak RAM). */
function isConstrainedDevice() {
  try {
    const ua = String(self.navigator?.userAgent || '');
    if (/Android|Mobile|Capacitor/i.test(ua)) return true;
    const mem = self.navigator?.deviceMemory; // GiB, Chromium
    if (typeof mem === 'number' && mem > 0 && mem <= 4) return true;
    const cores = self.navigator?.hardwareConcurrency || 4;
    if (cores <= 4 && /Linux/i.test(ua) && !/X11|Wayland/i.test(ua)) return true;
  } catch { /* ignore */ }
  return false;
}

function effectiveBatchFrames(entry, sessionKey) {
  const base = entry.maxBatchFrames || 64;
  const mobile = isConstrainedDevice();
  const backend = sessionKey ? sessionBackend(sessionKey) : (BACKEND || 'wasm');
  if (backend === 'webgpu') {
    // WebGPU is fast; still cap mobile VRAM/host allocs.
    return mobile ? Math.min(256, base * 3) : Math.min(512, base * 4);
  }
  // WASM: larger batches cut session.run overhead. Mobile uses a lower cap to
  // avoid OOM on mid-tier Android while staying faster than tiny batches.
  if (mobile) return Math.min(160, Math.max(base, 96));
  return Math.min(384, Math.max(base * 3, 192));
}

function classifyOrtFailure(err) {
  const msg = String(err?.message || err || '');
  if (/device.?lost|GPUDevice was lost|lost the (gpu )?device/i.test(msg)) return 'device-loss';
  if (/webgpu|gpu|out of memory|\boom\b|failed to create|graph compile|compile error/i.test(msg)) {
    return 'graph-compile';
  }
  return 'other';
}

// Alias used by tests (ml-worker-backend.test.js) — do not remove.
const classifyWebGpuFailure = classifyOrtFailure;

function actualBackendsFor(chain) {
  const ids = Array.isArray(chain) ? chain : [];
  const map = Object.create(null);
  let backend = null;
  let mixed = false;
  for (const id of ids) {
    // A composite (DeepFilterNet3) reports 'mixed' unless all part sessions agree.
    const parts = MANIFEST[id]?.parts ? Object.values(MANIFEST[id].parts) : [id];
    const partBackends = new Set(parts.map((p) => sessionBackend(p)));
    const used = partBackends.size === 1 ? [...partBackends][0] : 'mixed';
    map[id] = used;
    if (backend == null) backend = used;
    else if (used !== backend) mixed = true;
  }
  return {
    preferredBackend: BACKEND || null,
    backend: mixed ? 'mixed' : (backend || BACKEND || null),
    sessionBackends: map,
  };
}

/**
 * Adaptive hop for long files — model bins stay fftSize/2+1; hop only changes
 * time resolution. Speed-up is allowed, but hop is **always COLA-safe** for
 * periodic Hann: only fft/4 (75%) or fft/2 (50%). Hop ≥ fft (zero overlap)
 * previously produced hard frame-boundary clicks / zipper noise after masks.
 *
 * @param {object} entry
 * @param {number} sampleCount
 * @param {number} sampleRate
 */
function adaptiveHopSize(entry, sampleCount, sampleRate) {
  const base = entry.hopSize || 1024;
  const fft = entry.fftSize || 4096;
  const sr = sampleRate || entry.sampleRate || 48000;
  const durSec = sampleCount / sr;
  const mobile = isConstrainedDevice();
  let hop = base;
  // Prefer larger hops on long files for speed; clamp to ≤ fft/2 below.
  // Multipliers retained for speed tiers (tests assert base*N presence) but
  // colaSafeHop snaps to {fft/4, fft/2} so reconstruction stays continuous.
  if (mobile) {
    if (durSec > 10 * 60) hop = base * 16;
    else if (durSec > 4 * 60) hop = base * 8;
    else if (durSec > 90) hop = base * 4;
    else if (durSec > 45) hop = base * 2;
    else hop = base * 2;
  } else {
    if (durSec > 20 * 60) hop = base * 8;
    else if (durSec > 8 * 60) hop = base * 4;
    else if (durSec > 3 * 60) hop = base * 2;
    else if (durSec > 90) hop = Math.round(base * 1.5);
  }
  return colaSafeHop(fft, base, hop);
}

/**
 * COLA-safe hop for periodic Hann OLA: never exceed 50% hop (fft/2).
 * @param {number} fftSize
 * @param {number} baseHop
 * @param {number} desiredHop
 * @returns {number}
 */
function colaSafeHop(fftSize, baseHop, desiredHop) {
  const fft = Math.max(64, fftSize | 0);
  const half = fft >> 1;
  const quarter = Math.max(1, fft >> 2);
  const base = Math.max(1, baseHop | 0);
  let hop = Math.max(base, desiredHop | 0);
  hop = 2 ** Math.round(Math.log2(Math.max(1, hop)));
  // Only two geometries: 75% (fft/4) for quality, 50% (fft/2) for speed.
  if (hop <= quarter) return quarter;
  return half;
}

// ─── Integrity ───────────────────────────────────────────────────────────────

async function sha256Hex(arrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Reject payloads that cannot be an ONNX model before they reach ORT.
 *
 * False-200 guard (2026-12-23): unshipped model URLs (demucs, ecapa_tdnn,
 * bsrnn_complex) answer HTTP 200 with the SPA index.html on the deployed
 * site. A 200 is not evidence of a model. Textual signatures (HTML/XML,
 * Git LFS pointer) and an exact size mismatch against a pinned sizeBytes
 * are refused here with a named reason; the SHA-256 check in
 * verifyIntegrity remains the load-bearing proof for pinned entries.
 */
function assertModelPayload(entry, bytes, contentType) {
  const fallback = entry.fallback ? ` Fallback: ${entry.fallback}.` : '';
  if (typeof contentType === 'string' && /text\/html|application\/xhtml/i.test(contentType)) {
    throw new Error(
      `[VIP][MLWorker] Model '${entry.id}' returned ${contentType} — SPA HTML fallback, `
      + `not an ONNX model (false 200). Refusing to load.${fallback}`
    );
  }
  const view = bytes instanceof ArrayBuffer
    ? new Uint8Array(bytes)
    : new Uint8Array(bytes?.buffer || bytes || [], bytes?.byteOffset || 0, bytes?.byteLength || 0);
  if (view.byteLength === 0) {
    throw new Error(`[VIP][MLWorker] Model '${entry.id}' payload is empty. Refusing to load.${fallback}`);
  }
  if (Number.isSafeInteger(entry.sizeBytes) && entry.sizeBytes > 0
      && view.byteLength !== entry.sizeBytes) {
    throw new Error(
      `[VIP][MLWorker] Model '${entry.id}' size mismatch: expected ${entry.sizeBytes} bytes, `
      + `got ${view.byteLength} (SPA HTML fallback or truncated download). Refusing to load.${fallback}`
    );
  }
  // Sniff the first non-whitespace bytes: ONNX is protobuf binary and never
  // starts with markup or an LFS pointer.
  let i = 0;
  while (i < view.length && i < 64 && (view[i] === 0x20 || view[i] === 0x09 || view[i] === 0x0a || view[i] === 0x0d)) i++;
  const head = String.fromCharCode(...view.subarray(i, Math.min(view.length, i + 32))).toLowerCase();
  if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<?xml')
      || head.startsWith('<head') || head.startsWith('version https://git-lfs')) {
    throw new Error(
      `[VIP][MLWorker] Model '${entry.id}' payload is HTML/text, not an ONNX model `
      + `(SPA fallback false 200). Refusing to load.${fallback}`
    );
  }
}

/**
 * Verify model bytes against the manifest. Fail closed (2026-12-23):
 * EVERY entry needs a pinned SHA-256 to load, shipped or not. Unpinned
 * entries (bsrnn_complex, sam_audio, universal_separator) are placeholders
 * with no verified weights — they refuse here so callers take their named
 * fallback (BSRNN / USM classical) instead of feeding unverified bytes
 * (in production: SPA HTML) to ORT. Do not invent hashes for them; pin a
 * real export first. This matches the legacy ml-worker, which already
 * rejected unpinned models before fetch.
 */
async function verifyIntegrity(entry, bytes, contentType) {
  assertModelPayload(entry, bytes, contentType);
  if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
    throw new Error(
      `[VIP][MLWorker] Model '${entry.id}' has no pinned SHA-256 — refusing to load `
      + `unverified weights.${entry.fallback ? ` Fallback: ${entry.fallback}.` : ''}`
    );
  }
  const actual = await sha256Hex(bytes);
  if (actual !== entry.sha256) {
    throw new Error(
      `[VIP][MLWorker] Integrity failure for '${entry.id}': ` +
      `expected ${entry.sha256}, got ${actual}. Refusing to load.`
    );
  }
}

// ─── Model loading ───────────────────────────────────────────────────────────

const CACHE_REQUEST_TIMEOUT_MS = 30000;

function cacheRequest(op, key, buffer) {
  return new Promise((resolve, reject) => {
    const requestId = ++_cacheReqId;
    // Guard: if the main-thread ModelCacheBridge handler stalls or crashes (e.g.
    // Electron IPC pipe closed, worker re-created), the cache-response may never
    // arrive. Without this timeout the 'process' request would freeze indefinitely.
    const timer = setTimeout(() => {
      if (!_cachePending.has(requestId)) return;
      _cachePending.delete(requestId);
      reject(new Error(`[VIP][MLWorker] cache-request '${op}' timed out after ${CACHE_REQUEST_TIMEOUT_MS / 1000}s`));
    }, CACHE_REQUEST_TIMEOUT_MS);
    _cachePending.set(requestId, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    const msg = { type: 'cache-request', requestId, op, key };
    if (buffer) {
      // NEVER transfer the caller's ArrayBuffer — ORT session compile and
      // subsequent retries need the bytes intact. Copy for the put payload.
      msg.buffer = buffer.slice(0);
      self.postMessage(msg, [msg.buffer]);
    } else {
      self.postMessage(msg);
    }
  });
}

async function bridgedCacheGet(cacheKey) {
  const resp = await cacheRequest('get', cacheKey);
  return resp || null;
}

async function bridgedCachePut(cacheKey, bytes) {
  await cacheRequest('put', cacheKey, bytes);
}

async function localCacheGet(cacheKey) {
  return idbGet(cacheKey).catch(() => null);
}

async function localCachePut(cacheKey, bytes) {
  await idbPut(cacheKey, bytes).catch((err) => {
    console.warn('[VIP][MLWorker] IndexedDB cache write failed (non-fatal):', err);
  });
}

/**
 * In-flight byte fetches, keyed like the IDB cache (`id:sha256`). A mobile
 * byte-prefetch racing the first Process (or a warmup racing either) must
 * share one download + one SHA-256 verification, never fetch the same model
 * twice. Entries are dropped on settle, so a later session compile re-reads
 * (and re-verifies) the IDB copy exactly as before.
 */
const _fetchInflight = Object.create(null);
/** Cache writes started by fetchModelBytes, for prefetch to await. */
const _cachePutInflight = Object.create(null);

async function fetchModelBytes(entry) {
  // Fail closed before any cache/network work: an unpinned entry has no
  // verified weights to load (bsrnn_complex / sam_audio / universal_separator
  // placeholders). Callers take the entry's named fallback instead.
  if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
    throw new Error(
      `[VIP][MLWorker] Model '${entry.id}' has no pinned SHA-256 — refusing to load `
      + `unverified weights.${entry.fallback ? ` Fallback: ${entry.fallback}.` : ''}`
    );
  }
  const cacheKey = `${entry.id}:${entry.sha256}`;
  if (_fetchInflight[cacheKey]) return _fetchInflight[cacheKey];
  const pending = (async () => {
    const cacheGet = USE_DESKTOP_CACHE ? bridgedCacheGet : localCacheGet;
    const cachePut = USE_DESKTOP_CACHE ? bridgedCachePut : localCachePut;

    const cached = await cacheGet(cacheKey);
    if (cached) {
      // The key identifies the expected hash; it is not evidence of byte integrity.
      // Verify cached bytes before creating a new session, just like fetched bytes.
      try {
        await verifyIntegrity(entry, cached);
        return cached;
      } catch (err) {
        console.warn(`[VIP][MLWorker] Cached bytes for '${entry.id}' failed verification; refetching.`, err);
      }
    }

    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    const fetchInit = ac ? { signal: ac.signal } : undefined;
    let res;
    let bytes;
    try {
      res = await withTimeout(
        fetch(entry.url, fetchInit),
        MODEL_FETCH_TIMEOUT_MS,
        `Fetch ${entry.id}`,
      );
      if (!res.ok) {
        throw new Error(`[VIP][MLWorker] Fetch failed for ${entry.url}: HTTP ${res.status}`);
      }
      bytes = await withTimeout(
        res.arrayBuffer(),
        MODEL_FETCH_TIMEOUT_MS,
        `Read body ${entry.id}`,
      );
    } catch (err) {
      if (err?.code === 'VIP_TIMEOUT' && ac) {
        try { ac.abort(); } catch { /* ignore */ }
      }
      throw err;
    }
    await verifyIntegrity(entry, bytes, res.headers?.get?.('content-type'));
    // Fire-and-forget cache write — do not block compile/process on IDB put.
    // Tracked so a byte-prefetch can await durability before reporting done.
    const put = Promise.resolve()
      .then(() => cachePut(cacheKey, bytes))
      .catch((err) => {
        console.warn(`[VIP][MLWorker] Model cache write failed for '${entry.id}' (non-fatal):`, err);
      })
      .finally(() => {
        if (_cachePutInflight[cacheKey] === put) delete _cachePutInflight[cacheKey];
      });
    _cachePutInflight[cacheKey] = put;
    return bytes;
  })().finally(() => {
    if (_fetchInflight[cacheKey] === pending) delete _fetchInflight[cacheKey];
  });
  _fetchInflight[cacheKey] = pending;
  return pending;
}

/**
 * Byte-prefetch only: download + SHA-256 verify + persist to the model
 * cache, WITHOUT compiling an ONNX session. This is the phone-browser
 * intent path — session compile on mobile stays deferred until Process
 * (freeze/memory), but the network fetch no longer sits on the Process
 * critical path. Never prefetches HTD (opt-in, 32 MB) or unknown ids.
 * Sequential so at most one model's bytes are resident at a time.
 */
async function prefetchModelBytes(modelIds) {
  const ids = (Array.isArray(modelIds) ? modelIds : [])
    .filter((id) => typeof id === 'string' && MANIFEST[id] && MANIFEST[id].strategy !== 'htd11k');
  const done = [];
  for (const id of ids) {
    const entry = MANIFEST[id];
    try {
      const parts = entry.parts ? Object.values(entry.parts).map((p) => MANIFEST[p]) : [entry];
      for (const part of parts) {
        if (!part || part.strategy === 'htd11k') continue;
        await fetchModelBytes(part);
        const put = _cachePutInflight[`${part.id}:${part.sha256}`];
        if (put) await put;
      }
      done.push(id);
    } catch (err) {
      console.warn(`[VIP][MLWorker] Prefetch failed for '${id}':`, err?.message || err);
    }
  }
  self.postMessage({ type: 'prefetched', modelIds: done });
}

async function resolveBackend() {
  if (BACKEND) return BACKEND;
  // WebGPU preferred; WASM (SIMD/threaded) fallback. Probe via adapter request
  // because ort silently falls back in ways that hide misconfiguration.
  let webgpuOk = false;
  try {
    // Bounded: a wedged adapter request must not hang session creation
    // (and every queued job behind it) with heartbeats masking the stall.
    webgpuOk = Boolean(self.navigator?.gpu
      && await withTimeout(self.navigator.gpu.requestAdapter(), 5000, 'WebGPU adapter request'));
  } catch { webgpuOk = false; }
  BACKEND = webgpuOk ? 'webgpu' : 'wasm';
  return BACKEND;
}

async function createSessionFromBytes(entry, bytes, sessionKey) {
  const preferred = await resolveBackend();
  const key = sessionKey || entry.id;
  const webgpuBlocked = preferred !== 'webgpu'
    || Boolean(_webgpuDisabledReason)
    || Boolean(_wasmSessionKeys[key]);
  const opts = {
    graphOptimizationLevel: 'all',
    enableCpuMemArena: true,
    enableMemPattern: true,
  };
  const create = async (providers, buf) => {
    // ML-01 (TOCTOU rule): verify the EXACT bytes handed to the loader —
    // not the bytes verified at fetch time. A mutation between fetch and
    // create, or a stale cache entry, must never reach a session.
    // Only entries with a valid pin can be re-verified here: the fetch
    // boundary (fetchModelBytes → verifyIntegrity) already refuses every
    // unpinned entry before cache/network work, so production bytes always
    // arrive pinned and ARE re-verified here. The conditional only lets
    // direct test doubles exercise session creation without a manifest.
    if (typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256)) {
      await verifyIntegrity(entry, buf);
    }
    // Bounded per attempt: the old bound wrapped the whole
    // createSessionFromBytes call, so a hung WebGPU compile burned the
    // full 90 s and then threw — the WASM retry below never ran, while
    // load heartbeats masked the host stall watchdog meanwhile. A
    // per-attempt timeout is fallback-eligible (catch below); a session
    // that materialises after its timeout is released, never published.
    const attempt = ort.InferenceSession.create(buf, {
      ...opts,
      executionProviders: providers,
    });
    try {
      return await withTimeout(
        attempt,
        SESSION_COMPILE_TIMEOUT_MS,
        `Compile ${entry.id} (${providers[0]})`,
      );
    } catch (err) {
      if (err?.code === 'VIP_TIMEOUT') {
        Promise.resolve(attempt).then((late) => {
          try { late?.release?.(); } catch { /* ignore */ }
        }).catch(() => {});
      }
      throw err;
    }
  };
  // Slice: InferenceSession.create may detach/neuter the input ArrayBuffer.
  // Callers (and IDB cache entries) must keep a usable copy for retries.
  const safeBytes = bytes.byteLength > 0 ? bytes.slice(0) : bytes;

  if (webgpuBlocked) {
    const session = await create(['wasm'], safeBytes);
    SESSION_BACKENDS[key] = 'wasm';
    announceVerifiedProvider('wasm', key);
    return session;
  }

  try {
    const session = await create(['webgpu'], safeBytes);
    if (_webgpuDisabledReason) {
      _wasmSessionKeys[key] = true;
      try {
        if (session && typeof session.release === 'function') await session.release();
      } catch { /* ignore */ }
      const wasmBytes = bytes.byteLength > 0 ? bytes.slice(0) : bytes;
      const wasmSession = await create(['wasm'], wasmBytes);
      SESSION_BACKENDS[key] = 'wasm';
      announceVerifiedProvider('wasm', key);
      return wasmSession;
    }
    SESSION_BACKENDS[key] = 'webgpu';
    announceVerifiedProvider('webgpu', key);
    return session;
  } catch (err) {
    const kind = classifyOrtFailure(err);
    // A hung WebGPU compile (per-attempt timeout above) is a device hang,
    // not a model error: fall back to WASM like a compile failure instead
    // of throwing past the retry.
    if (kind === 'other' && err?.code !== 'VIP_TIMEOUT') throw err;
    const msg = String(err?.message || err || '');
    // Normalise to the reason strings the branch tests and ort-fallback messages use.
    const reason = kind === 'device-loss' ? 'device-loss'
      : err?.code === 'VIP_TIMEOUT' ? 'session-compile-timeout' : 'session-compile';
    if (kind === 'device-loss') {
      disableWebGpu(msg);
    } else {
      _wasmSessionKeys[key] = true;
    }
    console.warn(
      '[VIP][MLWorker] WebGPU session failed; one local WASM retry for',
      key,
      reason,
      msg,
    );
    self.postMessage({
      type: 'stage',
      requestId: ACTIVE_REQUEST_ID,
      stage: 'ort-fallback',
      percent: 0,
      label: kind === 'device-loss'
        ? 'WebGPU device lost — worker-wide WASM'
        : 'WebGPU failed — local WASM retry',
      backend: 'wasm',
      modelId: entry.id,
      sessionKey: key,
      reason,
      detail: msg.slice(0, 240),
    });
    const wasmBytes = bytes.byteLength > 0 ? bytes.slice(0) : bytes;
    const session = await create(['wasm'], wasmBytes);
    SESSION_BACKENDS[key] = 'wasm';
    announceVerifiedProvider('wasm', key);
    return session;
  }
}

/**
 * Self-test a freshly created session under SELF_TEST_TIMEOUT_MS.
 * Returns the session to publish: normally `session` itself; on a WebGPU
 * self-test timeout, a WASM retry session (WebGPU disabled worker-wide —
 * a first inference that never settles is a device/driver hang, and the
 * hung run may still hold the GPU, so no later WebGPU session is trusted).
 * A WASM timeout, or any non-timeout verdict failure, throws visibly.
 * The hung promise is abandoned, never awaited again, and its inference
 * queue is reset (abandonHungInferenceRuns) so the retry — and every
 * later run sharing the WASM queue — can proceed.
 */
async function selfTestSessionOrFallback(entry, session, bytes, sessionKey) {
  let verdict;
  try {
    verdict = await withTimeout(
      runWorkerSelfTest(entry, session),
      SELF_TEST_TIMEOUT_MS,
      `Self-test ${entry.id}`,
    );
  } catch (err) {
    if (err?.code === 'VIP_TIMEOUT') abandonHungInferenceRuns(sessionKey);
    if (err?.code !== 'VIP_TIMEOUT' || SESSION_BACKENDS[sessionKey] !== 'webgpu') throw err;
    console.warn(
      '[VIP][MLWorker] WebGPU self-test timed out; worker-wide WASM retry for',
      sessionKey,
      err.message,
    );
    disableWebGpu(`self-test timeout: ${err.message}`);
    _wasmSessionKeys[sessionKey] = true;
    self.postMessage({
      type: 'stage',
      // Hosts drop stage messages without the active requestId as stale
      // (landing) / unmatched (Engineer) — carry it so the fallback is
      // logged and credited instead of silently lost.
      requestId: ACTIVE_REQUEST_ID,
      stage: 'ort-fallback',
      percent: 0,
      label: 'WebGPU inference stalled — local WASM retry',
      backend: 'wasm',
      modelId: entry.id,
      sessionKey,
      reason: 'self-test-timeout',
      detail: err.message.slice(0, 240),
    });
    const wasmSession = await withTimeout(
      createSessionFromBytes(entry, bytes, sessionKey),
      SESSION_CREATE_TOTAL_TIMEOUT_MS,
      `Compile ${entry.id} (WASM after self-test timeout)`,
    );
    const wasmVerdict = await withTimeout(
      runWorkerSelfTest(entry, wasmSession),
      SELF_TEST_TIMEOUT_MS,
      `Self-test ${entry.id} (WASM)`,
    ).catch(abandonOnSelfTestTimeout(sessionKey));
    if (!recordSelfTestVerdict(entry, wasmVerdict)) {
      throw new Error(`[VIP][MLWorker] Self-test failed for '${entry.id}': ${wasmVerdict.reason}`);
    }
    return wasmSession;
  }
  if (!recordSelfTestVerdict(entry, verdict)) {
    throw new Error(`[VIP][MLWorker] Self-test failed for '${entry.id}': ${verdict.reason}`);
  }
  return session;
}

async function getSession(entry, sessionKey = entry.id, { quiet = false } = {}) {
  if (SESSIONS[sessionKey]) {
    if (_webgpuDisabledReason && SESSION_BACKENDS[sessionKey] !== 'wasm') {
      delete SESSIONS[sessionKey];
    } else {
      return SESSIONS[sessionKey];
    }
  }
  if (_sessionInflight[sessionKey]) return _sessionInflight[sessionKey];
  _sessionInflight[sessionKey] = (async () => {
    // Re-check after awaiting the lock — concurrent warmup/process share one compile.
    if (SESSIONS[sessionKey]) return SESSIONS[sessionKey];
    if (!quiet) postStage('load', 0, { modelId: entry.id, label: `Loading ${entry.name || entry.id}…` });
    const bytes = await fetchModelBytes(entry);
    if (!quiet) postStage('load', 40, { modelId: entry.id, label: `Verifying ${entry.name || entry.id}…` });
    if (!quiet) postStage('load', 55, { modelId: entry.id, label: `Compiling ${entry.name || entry.id}…` });
    const session = await withTimeout(
      createSessionFromBytes(entry, bytes, sessionKey),
      SESSION_CREATE_TOTAL_TIMEOUT_MS,
      `Compile ${entry.id}`,
    );
    if (_webgpuDisabledReason && SESSION_BACKENDS[sessionKey] !== 'wasm') {
      delete SESSIONS[sessionKey];
      _wasmSessionKeys[sessionKey] = true;
      const wasmSession = await withTimeout(
        createSessionFromBytes(entry, bytes, sessionKey),
        SESSION_CREATE_TOTAL_TIMEOUT_MS,
        `Compile ${entry.id} (WASM after device loss)`,
      );
      // ML-02: self-test the WASM retry session too (same rules as below) —
      // publish it only after the test passes, as below.
      const testedWasmSession = entry.strategy !== 'deepfilternet-part'
        ? await selfTestSessionOrFallback(entry, wasmSession, bytes, sessionKey)
        : wasmSession;
      SESSIONS[sessionKey] = testedWasmSession;
      if (!quiet) postStage('load', 100, { modelId: entry.id, label: `${entry.name || entry.id} ready` });
      return testedWasmSession;
    }
    // ML-02: in-worker startup self-test, lazily on first session creation
    // (warmup or first process). Composite parts are skipped here — they
    // cannot run standalone; getCompositeSessions tests the assembled
    // composite. The session is published to SESSIONS only AFTER the test
    // passes: a concurrent caller must never observe a session whose
    // self-test has not finished (the cache-hit branch above runs before
    // the in-flight check). A hard failure refuses the session via the
    // throw here — nothing is published.
    const testedSession = entry.strategy !== 'deepfilternet-part'
      ? await selfTestSessionOrFallback(entry, session, bytes, sessionKey)
      : session;
    SESSIONS[sessionKey] = testedSession;
    if (!quiet) postStage('load', 100, { modelId: entry.id, label: `${entry.name || entry.id} ready` });
    return testedSession;
  })().finally(() => { delete _sessionInflight[sessionKey]; });
  return _sessionInflight[sessionKey];
}

/**
 * Hosts fail a job after 45 s without a request-scoped message, but a first
 * fetch + compile may legitimately run for up to SESSION_COMPILE_TIMEOUT_MS
 * (and emits nothing at all when a quiet warmup already owns the compile).
 * Heartbeats keep the watchdog fed without moving any progress bar.
 */
const LOAD_HEARTBEAT_MS = 10000;

async function getSessionForRequest(entry, requestId) {
  const pending = getSession(entry, entry.id);
  if (requestId == null || typeof setTimeout !== 'function') return pending;
  let timer = null;
  const beat = () => {
    timer = setTimeout(() => {
      if (!_cancelledRequests.has(requestId)) {
        self.postMessage({ type: 'heartbeat', requestId, stage: 'load', modelId: entry.id });
      }
      beat();
    }, LOAD_HEARTBEAT_MS);
  };
  beat();
  try {
    return await pending;
  } finally {
    clearTimeout(timer);
  }
}

/** Cache bytes + compile ONNX sessions off the hot path (boot / during decode). */
async function warmupModels(modelIds) {
  const ids = (Array.isArray(modelIds) ? modelIds : [])
    .filter((id) => typeof id === 'string' && MANIFEST[id] && MANIFEST[id].strategy !== 'htd11k');
  await Promise.all(ids.map(async (id) => {
    const entry = MANIFEST[id];
    try {
      const parts = entry.parts ? Object.values(entry.parts).map((p) => MANIFEST[p]) : [entry];
      for (const part of parts) await getSession(part, part.id, { quiet: true });
      // ML-02: a composite entry's startup self-test runs on the assembled
      // sessions (parts alone cannot run). Best-effort at warmup: a failure
      // is recorded in the capability table and surfaced on first use.
      if (entry.composite) {
        try { await getCompositeSessions(entry, null); }
        catch (err) { console.warn(`[VIP][MLWorker] Composite self-test failed for '${id}':`, err?.message || err); }
      }
    } catch (err) {
      console.warn(`[VIP][MLWorker] Warmup failed for '${id}':`, err);
    }
  }));
  self.postMessage({ type: 'warmed', modelIds: ids });
}

// ─── DSP helpers (STFT / mask / iSTFT reconstruction) ────────────────────────

/** Hann window of length n (cached per length). */
const _hannCache = Object.create(null);
function hann(n) {
  if (_hannCache[n]) return _hannCache[n];
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (n - 1)));
  _hannCache[n] = w;
  return w;
}

/** Precomputed FFT tables (bit-reversal permutation + twiddles) per size. */
const _fftCache = Object.create(null);
function fftTables(n) {
  if (_fftCache[n]) return _fftCache[n];
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
    rev[i] = r;
  }
  const cos = new Float32Array(n / 2);
  const sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((-2 * Math.PI * i) / n);
    sin[i] = Math.sin((-2 * Math.PI * i) / n);
  }
  _fftCache[n] = { rev, cos, sin };
  return _fftCache[n];
}

/**
 * In-place iterative radix-2 complex FFT (power-of-two n).
 * Forward uses e^{-i2πk/n}; inverse conjugates twiddles and scales by 1/n.
 */
function fftInPlace(re, im, inverse) {
  const n = re.length;
  const { rev, cos, sin } = fftTables(n);
  for (let i = 0; i < n; i++) {
    const r = rev[i];
    if (r > i) {
      let t = re[i]; re[i] = re[r]; re[r] = t;
      t = im[i]; im[i] = im[r]; im[r] = t;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = cos[k];
        const wi = inverse ? -sin[k] : sin[k];
        const a = i + j;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

/**
 * Forward FFT of a **real** frame, via a half-length complex FFT.
 *
 * A real signal of length n has a conjugate-symmetric spectrum, so running a
 * full n-point complex transform on it does twice the work needed and throws
 * half the result away. Packing the even samples into the real part and the
 * odd samples into the imaginary part of an n/2-point transform, then
 * untangling, produces the same bins 0..n/2 for roughly half the cost — and
 * the STFT is about half of this worker's wall time on a long file.
 *
 * @param {Float32Array} x       windowed real frame, length n
 * @param {number} n             FFT size (power of two)
 * @param {Float32Array} outRe   destination for bins 0..n/2
 * @param {Float32Array} outIm   destination for bins 0..n/2
 * @param {number} off           destination offset
 * @param {Float32Array} hr      scratch, length n/2
 * @param {Float32Array} hi      scratch, length n/2
 */
function realFftForward(x, n, outRe, outIm, off, hr, hi) {
  const m = n >> 1;
  for (let j = 0; j < m; j++) {
    hr[j] = x[2 * j];
    hi[j] = x[2 * j + 1];
  }
  fftInPlace(hr, hi, false);
  const { cos, sin } = fftTables(n);
  // DC and Nyquist are both real and come from the same packed bin.
  const z0r = hr[0];
  const z0i = hi[0];
  outRe[off] = z0r + z0i;
  outIm[off] = 0;
  outRe[off + m] = z0r - z0i;
  outIm[off + m] = 0;
  for (let k = 1; k < m; k++) {
    const ar = hr[k];
    const ai = hi[k];
    const br = hr[m - k];
    const bi = -hi[m - k];
    // Even/odd sub-spectra: Fe = (Z_k + conj(Z_{m-k}))/2, Fo = (Z_k − conj(Z_{m-k}))/2i
    const fer = 0.5 * (ar + br);
    const fei = 0.5 * (ai + bi);
    const dr = 0.5 * (ar - br);
    const di = 0.5 * (ai - bi);
    const for_ = di;
    const foi = -dr;
    const wr = cos[k];
    const wi = sin[k];
    outRe[off + k] = fer + (wr * for_ - wi * foi);
    outIm[off + k] = fei + (wr * foi + wi * for_);
  }
}

/**
 * Inverse of {@link realFftForward}: bins 0..n/2 → a real frame of length n.
 *
 * The caller never has to materialise the mirrored negative-frequency half.
 * Bin n/2 is taken as real, which is what the forward transform of a real
 * frame produces and what per-bin gain masks preserve.
 *
 * @param {Float32Array} specRe  masked bins 0..n/2
 * @param {Float32Array} specIm  masked bins 0..n/2
 * @param {number} n             FFT size (power of two)
 * @param {Float32Array} out     destination real frame, length n
 * @param {Float32Array} hr      scratch, length n/2
 * @param {Float32Array} hi      scratch, length n/2
 */
function realFftInverse(specRe, specIm, n, out, hr, hi) {
  const m = n >> 1;
  const { cos, sin } = fftTables(n);
  hr[0] = 0.5 * (specRe[0] + specRe[m]);
  hi[0] = 0.5 * (specRe[0] - specRe[m]);
  for (let k = 1; k < m; k++) {
    const ar = specRe[k];
    const ai = specIm[k];
    const br = specRe[m - k];
    const bi = -specIm[m - k];
    const fer = 0.5 * (ar + br);
    const fei = 0.5 * (ai + bi);
    const dr = 0.5 * (ar - br);
    const di = 0.5 * (ai - bi);
    // Undo the forward twiddle: Fo = ((X_k − conj(X_{m−k}))/2) · e^{+2πik/n}
    const wr = cos[k];
    const wi = sin[k];
    const for_ = dr * wr + di * wi;
    const foi = di * wr - dr * wi;
    hr[k] = fer - foi;
    hi[k] = fei + for_;
  }
  fftInPlace(hr, hi, true);
  for (let j = 0; j < m; j++) {
    out[2 * j] = hr[j];
    out[2 * j + 1] = hi[j];
  }
}

/**
 * Spectral-mask inference: the contract shared by both shipped models
 * (BiGRU noise suppressor, BSRNN vocal extractor).
 *
 *   1. STFT the channel (fftSize, hopSize, Hann)
 *   2. Batch magnitude frames into [batch, bins] tensors
 *   3. session.run → sigmoid mask per frame
 *   4. Multiply mask into the complex spectrum, inverse STFT, overlap-add
 *
 * @param {object} entry     manifest entry (fftSize, hopSize, bins, io)
 * @param {object} session   ort.InferenceSession
 * @param {Float32Array} samples  one channel at 48 kHz
 * @param {(p: number) => void} onProgress  0..1
 * @returns {Promise<Float32Array>} masked (clean) channel
 */
function makeStftBatchBuf(batchMax, bins) {
  return {
    batchMags: new Float32Array(batchMax * bins),
    // Model input when a head declares inputNormalization 'frame-max'. The raw
    // magnitudes stay in batchMags for the Engineer controls' noise tracking.
    batchNorm: new Float32Array(batchMax * bins),
    batchRe: new Float32Array(batchMax * bins),
    batchIm: new Float32Array(batchMax * bins),
  };
}

/** Per-process STFT/iSTFT counters (compatible spectral-mask production path). */
let _stftForwardCount = 0;
let _stftInverseCount = 0;

function resetStftCounters() {
  _stftForwardCount = 0;
  _stftInverseCount = 0;
}

function getStftCounters() {
  return { forward: _stftForwardCount, inverse: _stftInverseCount };
}

/**
 * Spectral-mask inference: shared contract for BSRNN / RNNoise-class models.
 *
 * Compatible multi-head chains (same fft/hop/bins) use
 * {@link runFusedSpectralMaskChain}: **one forward STFT**, product of masks,
 * **one inverse STFT**. Waveform-only models never enter this function.
 */
/**
 * Fuse one or more spectral-mask heads on a single complex STFT.
 * @param {Array<{entry: object, session: object}>} heads
 * @param {Float32Array} samples
 * @param {(p: number) => void} onProgress
 * @returns {Promise<Float32Array>}
 */
// Kept as the single-head contract used by DSP behavioral tests and diagnostics.
// eslint-disable-next-line no-unused-vars
async function runSpectralMask(entry, session, samples, onProgress, processingConfig = null, sampleRate = 48000, requestId = ACTIVE_REQUEST_ID) {
  return runFusedSpectralMaskChain(
    [{ entry, session }], samples, onProgress, processingConfig, sampleRate, requestId,
  );
}

/** Spectral heads already warned about missing calibration (once per id). */
const _uncalibratedWarned = new Set();

/**
 * Whisper path, Removed-stem leak (round 13). Removed = input − clean, so any
 * bin whose final gain is not 1 puts voice into Removed: a mask below 1 leaves
 * whisper there, and Whisper Lift above 1 leaves an inverted copy. On Randy's
 * whisper-only file Removed scored STOI 0.86 against the whisper (Processed
 * 0.94). After the frame's full chain (mask, HF filter, Engineer controls),
 * a bin whose output is mostly voice by the chain's own estimate
 * (|out|² / (|out|² + |in − out|²) > WHISPER_REROUTE_P) passes the input bin
 * unchanged, so its residual goes to Processed instead of Removed. Bins below
 * WHISPER_REROUTE_MIN_HZ (sub-bass, mains hum) and uncertain bins keep their
 * gain. A few multiply-adds per bin in the existing STFT pass: no extra
 * transform, no added latency.
 */
const WHISPER_REROUTE_P = 0.7;
const WHISPER_REROUTE_MIN_HZ = 150;
function whisperRerouteEnabled(processingConfig) {
  // spectral.whisperReroute === false is the numerics-golden escape hatch
  // (tests/perf-bundle-identity pins the rest of the chain bit-for-bit).
  if (processingConfig?.spectral?.whisperReroute === false) return false;
  const mode = Number(processingConfig?.spectral?.whisperMode);
  return Number.isFinite(mode) && Math.round(mode) >= 1;
}

/**
 * In place: re/im (processed bins) take the input bin where the processed
 * share of the bin exceeds pThresh. Exported on self for tests.
 */
function rerouteConfidentResidual(re, im, inRe, inIm, off, k0, bins, pThresh) {
  const q = pThresh / (1 - pThresh);
  for (let k = k0; k < bins; k++) {
    const xr = inRe[off + k];
    const xi = inIm[off + k];
    const yr = re[k];
    const yi = im[k];
    const dr = xr - yr;
    const di = xi - yi;
    // |y|² / (|y|² + |x − y|²) > p  ⇔  |y|² > q·|x − y|²
    if (yr * yr + yi * yi > q * (dr * dr + di * di)) {
      re[k] = xr;
      im[k] = xi;
    }
  }
}
self.rerouteConfidentResidual = rerouteConfidentResidual;

async function runFusedSpectralMaskChain(
  heads,
  samples,
  onProgress,
  processingConfig = null,
  sampleRate = 48000,
  requestId = ACTIVE_REQUEST_ID,
) {
  checkCancelled(requestId);
  if (!heads?.length) throw new Error('[VIP][MLWorker] empty spectral head list');
  const entry0 = heads[0].entry;
  const N = entry0.fftSize;
  const hop = adaptiveHopSize(entry0, samples.length, entry0.sampleRate || 48000);
  const bins = entry0.bins || (N / 2 + 1);
  const batchMax = Math.min(
    ...heads.map((h) => effectiveBatchFrames(h.entry, h.entry.id)),
  );
  const win = hann(N);
  // Frames run over the input reflection-padded by N − hop on both sides, so
  // every input sample — including the first and last — is covered by the
  // full set of overlapping windows and divided by a steady-state window² sum.
  // Frames that started at sample 0 left the edges under a window ramp: a
  // unity mask dropped ~60 ms of signal (impulses at the boundaries vanished)
  // and the noise residual received the voice there. Odd reflection rather
  // than zero (or even) padding avoids an artificial step (or kink) at the
  // edge, so this single STFT does not smear a padding discontinuity into
  // the first and last samples.
  const pad = N - hop;
  const totalFrames = Math.max(1, Math.floor((samples.length - 1 + pad) / hop) + 1);

  // Geometry must match for fusion (caller guarantees for multi-head).
  for (const h of heads) {
    if (h.entry.fftSize !== N || (h.entry.bins || (N / 2 + 1)) !== bins) {
      throw new Error('[VIP][MLWorker] incompatible spectral geometry for fusion');
    }
  }

  // Training-contract input scaling and per-model mask calibration
  // (ModelManifest inputNormalization / maskExponent).
  for (const h of heads) {
    const id = h.entry.id;
    if (_uncalibratedWarned.has(id)) continue;
    if (h.entry.inputNormalization !== 'frame-max' || !(Number(h.entry.maskExponent) > 0)) {
      _uncalibratedWarned.add(id);
      console.warn(`[VIP][MLWorker] '${id}' has no inputNormalization/maskExponent calibration; running raw magnitudes and mask^1.`);
    }
  }
  const normalizeInput = heads.some((h) => h.entry.inputNormalization === 'frame-max');
  // A head that follows another in a fused chain may carry its own chain
  // calibration (ModelManifest chainMaskExponent): masks multiply, so the
  // single-model exponent over-attenuates when stacked.
  const maskExponents = heads.map((h, i) => {
    const chained = Number(h.entry.chainMaskExponent);
    if (i > 0 && Number.isFinite(chained) && chained > 0) return chained;
    const p = Number(h.entry.maskExponent);
    return Number.isFinite(p) && p > 0 ? p : 1;
  });

  const out = new Float32Array(samples.length);
  const norm = new Float32Array(samples.length);
  // Mask-aware HF noise reduction (replaces the fixed 8.4 kHz shelf PR #895
  // removed): only bins whose mask is unsure AND whose tracked SNR is low.
  const hfPostFilter = typeof self.createHfPostFilter === 'function'
    ? self.createHfPostFilter({ fftSize: N, hop, bins, sampleRate })
    : null;
  // Masked positive-frequency bins (0..N/2); the mirrored half is never built.
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  // Real-FFT scratch: one windowed/reconstructed frame plus the half-length
  // complex working pair shared by the forward and inverse transforms.
  const frame = new Float32Array(N);
  const halfRe = new Float32Array(N >> 1);
  const halfIm = new Float32Array(N >> 1);
  // Three rotating batch buffers: one being reconstructed (apply/iSTFT),
  // one in inference, one receiving the next forward STFT. The extra buffer
  // vs the old cur/nxt pair is batchMax*bins*4 arrays (phone batch cap keeps
  // this ~5 MB; desktop ~13 MB) and lets JS DSP overlap ORT compute instead
  // of serializing after it. No extra worker/session/model copy is spawned:
  // a second MLWorker would duplicate ORT + sessions per channel, which is
  // exactly the phone memory/thermal cost this pipeline avoids.
  const bufs = [makeStftBatchBuf(batchMax, bins), makeStftBatchBuf(batchMax, bins),
    makeStftBatchBuf(batchMax, bins)];
  // One stateful processor per channel/job. It mutates the already-masked
  // bins before the one existing iSTFT; no extra analysis/reconstruction pass.
  const engineerProcessor = typeof self.createEngineerFrameProcessor === 'function'
    ? self.createEngineerFrameProcessor(processingConfig, {
      fftSize: N,
      hop,
      bins,
      sampleRate,
    })
    : null;

  // One analysis + one reconstruction cycle per channel (batches are chunking only).
  _stftForwardCount += 1;
  _stftInverseCount += 1;

  const forwardStftBatch = (buf, f0, count) => {
    for (let b = 0; b < count; b++) {
      const start = (f0 + b) * hop - pad;
      const lo = Math.max(0, -start);
      const hi = Math.max(lo, Math.min(N, samples.length - start));
      for (let i = 0; i < lo; i++) frame[i] = edgeExtension(samples, start + i) * win[i];
      for (let i = lo; i < hi; i++) frame[i] = samples[start + i] * win[i];
      for (let i = hi; i < N; i++) frame[i] = edgeExtension(samples, start + i) * win[i];
      const off = b * bins;
      realFftForward(frame, N, buf.batchRe, buf.batchIm, off, halfRe, halfIm);
      let peak = 0;
      for (let k = 0; k < bins; k++) {
        const rr = buf.batchRe[off + k];
        const ii = buf.batchIm[off + k];
        const m = Math.sqrt(rr * rr + ii * ii);
        buf.batchMags[off + k] = m;
        if (m > peak) peak = m;
      }
      if (normalizeInput) {
        const g = 1 / (peak + 1e-6);
        for (let k = 0; k < bins; k++) buf.batchNorm[off + k] = buf.batchMags[off + k] * g;
      }
    }
  };

  // Temporal mask smoothing across frames suppresses zipper/musical-noise
  // clicks when adjacent frames disagree after aggressive ML masks.
  // First frame is applied as-is (no seed of 1.0) so a true all-zero mask
  // still fully silences output.
  const prevMask = new Float32Array(bins);
  let hasPrevMask = false;
  const maskSmooth = 0.55;
  // Optional per-preset mask strength s in [0, 1] — the fused mask is
  // raised to s (mask^s) before temporal smoothing. Absent/invalid → 1;
  // s === 1 skips the pow so the default path is bit-identical.
  const _maskStrengthRaw = Number(processingConfig?.spectral?.maskStrength);
  const maskStrength = Number.isFinite(_maskStrengthRaw)
    ? Math.min(1, Math.max(0, _maskStrengthRaw))
    : 1;
  const reroute = whisperRerouteEnabled(processingConfig);
  const rerouteK0 = Math.ceil(WHISPER_REROUTE_MIN_HZ / ((entry0.sampleRate || sampleRate) / N));
  // Two fused-mask buffers rotate with the pipeline (inferring / applying).
  const fusedMasks = [new Float32Array(batchMax * bins), new Float32Array(batchMax * bins)];
  // Cap concurrent head inference: WebGPU sessions queue per sessionKey, so
  // distinct heads truly run in parallel there; WASM keeps its documented
  // single global run queue (JSEP) and simply serializes inside
  // queuedSessionRun. Constrained (phone) devices cap at 2 to bound GPU/host
  // allocations and thermals; desktop at 4.
  // Default stays that formula. processingConfig.phoneHeadCapSwitch === true
  // is the only way to override, pending Randy's S24 verdict.
  const headConcurrency = resolveHeadConcurrency(processingConfig);

  const inferBatch = async (buf, count, fusedMask) => {
    const magSlice = buf.batchMags.subarray(0, count * bins);
    const normSlice = buf.batchNorm.subarray(0, count * bins);
    // Launch heads concurrently (capped), collect, then fuse in head order
    // so the product is bit-identical to the old serial loop regardless of
    // completion order.
    const masks = new Array(heads.length);
    const outputBags = [];
    let nextHead = 0;
    const runHead = async () => {
      while (nextHead < heads.length) {
        const h = nextHead++;
        const head = heads[h];
        const feed = head.entry.inputNormalization === 'frame-max' ? normSlice : magSlice;
        const input = new ort.Tensor('float32', feed, [count, bins]);
        let results;
        try {
          results = await queuedSessionRun(
            head.entry.id, head.session, { [head.entry.io.input]: input }, requestId,
          );
        } finally {
          disposeTensors(input);
        }
        outputBags.push(results);
        checkCancelled(requestId);
        const mask = results[head.entry.io.output]?.data;
        if (!mask || mask.length < count * bins) {
          throw new Error(`[VIP][MLWorker] '${head.entry.id}' returned a malformed output tensor.`);
        }
        masks[h] = mask;
      }
    };
    try {
      await Promise.all(Array.from(
        { length: Math.min(headConcurrency, heads.length) }, () => runHead(),
      ));
      fusedMask.fill(1, 0, count * bins);
      for (let h = 0; h < heads.length; h++) {
        const mask = masks[h];
        // In-domain fusion: product of independent sigmoid masks, each raised
        // to its calibrated exponent.
        const p = maskExponents[h];
        if (p === 1) {
          for (let i = 0; i < count * bins; i++) fusedMask[i] *= finiteUnitMask(mask[i]);
        } else if (p === 0.5) {
          for (let i = 0; i < count * bins; i++) fusedMask[i] *= Math.sqrt(finiteUnitMask(mask[i]));
        } else {
          for (let i = 0; i < count * bins; i++) fusedMask[i] *= Math.pow(finiteUnitMask(mask[i]), p);
        }
      }
    } finally {
      for (const bag of outputBags) disposeTensors(bag);
    }
  };

  // Apply one inferred batch: temporal smoothing (frame order preserved —
  // batches are applied strictly in f0 order), Engineer/HF/reroute hooks,
  // inverse STFT and overlap-add. Identical math to the serial loop.
  const applyBatch = (pending, nextMags) => {
    const { buf, f0, count, fusedMask } = pending;
    for (let b = 0; b < count; b++) {
      const off = b * bins;
      for (let k = 0; k < bins; k++) {
        let m = fusedMask[off + k];
        if (maskStrength !== 1) m = Math.pow(m, maskStrength);
        if (hasPrevMask) {
          m = maskSmooth * prevMask[k] + (1 - maskSmooth) * m;
        }
        prevMask[k] = m;
        re[k] = buf.batchRe[off + k] * m;
        im[k] = buf.batchIm[off + k] * m;
      }
      if (hfPostFilter) hfPostFilter.applyFrame(re, im, buf.batchMags, off, prevMask);
      if (engineerProcessor) {
        engineerProcessor.applyFrame(re, im, buf.batchMags, off, (f0 + b) * hop < pad, count - b,
          nextMags);
      }
      if (reroute) {
        rerouteConfidentResidual(re, im, buf.batchRe, buf.batchIm, off, rerouteK0, bins, WHISPER_REROUTE_P);
      }
      hasPrevMask = true;
      realFftInverse(re, im, N, frame, halfRe, halfIm);
      const start = (f0 + b) * hop - pad;
      const lo = Math.max(0, -start);
      const hi = Math.min(N, samples.length - start);
      for (let i = lo; i < hi; i++) {
        out[start + i] += frame[i] * win[i];
        norm[start + i] += win[i] * win[i];
      }
    }
    onProgress(Math.min(1, (f0 + count) / totalFrames));
  };

  // Pipelined batch loop: launch inference for batch k, then (while ORT
  // computes on GPU/WASM threads) run the forward STFT for k+1 and the
  // apply/iSTFT for k-1 on this JS thread. Previously apply/iSTFT ran only
  // after inference resolved, leaving ORT idle for that whole JS pass, and
  // fused heads ran serially. Chunk size, hop, overlap and mask math are
  // unchanged; reassembly is deterministic (apply in f0 order).
  let pending = null; // inferred batch awaiting apply
  let bufIdx = 0;
  forwardStftBatch(bufs[0], 0, Math.min(batchMax, totalFrames));
  for (let f0 = 0, batchNo = 0; f0 < totalFrames; f0 += batchMax, batchNo++) {
    checkCancelled(requestId);
    const count = Math.min(batchMax, totalFrames - f0);
    const buf = bufs[bufIdx];
    const fusedMask = fusedMasks[batchNo % 2];
    // Settle-wrap so a rejection landing during the synchronous apply below
    // is never an unhandled rejection; it is rethrown after apply.
    const settled = inferBatch(buf, count, fusedMask)
      .then(() => null, (error) => error);
    const nextF0 = f0 + batchMax;
    const nextCount = nextF0 < totalFrames ? Math.min(batchMax, totalFrames - nextF0) : 0;
    const nextBuf = bufs[(bufIdx + 1) % bufs.length];
    if (nextCount > 0) forwardStftBatch(nextBuf, nextF0, nextCount);
    if (pending) {
      // Yield a macrotask if due so a cancel message is dispatched between
      // the STFT and apply sync blocks, not after both.
      await cancellationPoint(requestId);
      // Engineer guard lookahead: the following batch's magnitudes (the one
      // now in inference), as a view — same values the serial loop passed.
      applyBatch(pending, buf.batchMags.subarray(0, count * bins));
    }
    const inferError = await settled;
    if (inferError) throw inferError;
    checkCancelled(requestId);
    pending = { buf, f0, count, fusedMask };
    bufIdx = (bufIdx + 1) % bufs.length;
  }
  if (pending) {
    checkCancelled(requestId);
    applyBatch(pending, null);
  }

  // With the padded framing every sample carries the steady-state window²
  // sum (≥ 0.5 for the COLA-safe hops N/4 and N/2), so this divides exactly.
  // The old floor at half the peak sum, and the unconditional 8 ms edge fades,
  // only existed to hide the uncovered edges; a unity mask now reconstructs
  // the whole input and the clean stem starts and ends where the input does.
  overlapAddNormalize(out, norm, samples);
  checkCancelled(requestId);
  onProgress(1);
  return out;
}

/**
 * Index into a signal of length `len` extended by even (whole-sample)
 * reflection about its first and last samples, repeated as needed.
 * @param {number} idx
 * @param {number} len
 */
function mirrorIndex(idx, len) {
  if (len <= 1) return 0;
  const period = 2 * (len - 1);
  let m = idx % period;
  if (m < 0) m += period;
  return m < len ? m : period - m;
}

/**
 * Sample of `x` outside [0, len) by odd (point) reflection about the nearest
 * edge sample: x(−k) = 2·x(0) − x(k). Value and slope stay continuous, so the
 * padding adds no step or kink for the STFT to smear across the boundary.
 * @param {Float32Array} x
 * @param {number} idx
 */
function edgeExtension(x, idx) {
  const len = x.length;
  if (idx < 0) return 2 * x[0] - x[mirrorIndex(idx, len)];
  return 2 * x[len - 1] - x[mirrorIndex(idx, len)];
}

/** True when all entries share spectral-mask geometry (compatible fusion). */
function canFuseSpectralChain(entries) {
  if (!entries.length) return false;
  if (!entries.every((e) => e.strategy === 'spectral-mask')) return false;
  const N = entries[0].fftSize;
  const hop = entries[0].hopSize;
  const bins = entries[0].bins || (N / 2 + 1);
  return entries.every(
    (e) => e.fftSize === N && e.hopSize === hop && (e.bins || (N / 2 + 1)) === bins,
  );
}

/** Bandlimited resample of mono PCM. Zero-phase Kaiser sinc, not a linear interpolator. */
function resampleBandlimited(samples, fromSr, toSr) {
  if (fromSr === toSr) return new Float32Array(samples);
  if (typeof self.vipResampleMono !== 'function') {
    throw new Error('[VIP][MLWorker] Bandlimited resampler was not loaded.');
  }
  return self.vipResampleMono(samples, fromSr, toSr);
}

/** Load (or reuse) every part session of a composite entry, keyed by part id. */
async function getCompositeSessions(entry, requestId) {
  const sessions = Object.create(null);
  for (const [part, partId] of Object.entries(entry.parts)) {
    const partEntry = MANIFEST[partId];
    if (!partEntry) throw new Error(`[VIP][MLWorker] '${entry.id}' part '${partId}' missing from manifest.`);
    sessions[part] = await getSessionForRequest(partEntry, requestId);
    checkCancelled(requestId);
  }
  // ML-02: self-test the ASSEMBLED composite (parts cannot run standalone),
  // once per worker lifetime for a usable verdict — the recorded verdict
  // stands until the worker restarts (a model change needs a restart
  // anyway). A re-run is available via the 'self-test' message. A hard
  // failure refuses the composite; a hash mismatch degrades it.
  // A recorded HARD failure (state 'unavailable') must NOT stand: the
  // first call threw, so a retry that skipped the test would silently use
  // an unverified composite. Re-run the test instead.
  const recorded = MODEL_CAPABILITIES[entry.id];
  if (!recorded?.selfTest || recorded.state === 'unavailable') {
    const verdict = await withTimeout(runWorkerSelfTest(entry, sessions), SELF_TEST_TIMEOUT_MS, `Self-test ${entry.id}`)
      .catch(abandonOnSelfTestTimeout(Object.values(entry.parts || {})));
    if (!recordSelfTestVerdict(entry, verdict)) {
      throw new Error(`[VIP][MLWorker] Self-test failed for '${entry.id}': ${verdict.reason}`);
    }
  }
  return sessions;
}

/**
 * DeepFilterNet3 strategy — speech enhancement with its own 960-point
 * STFT/iSTFT (src/workers/DeepFilterNet.js). Runs once per Process, in
 * chunks, yielding to the cancellation point between chunks.
 */
/** Harmonic-tracker options from a processing config: only an explicit
 *  boolean true enables it (default OFF until measured). */
function harmonicTrackerOptions(processingConfig) {
  const h = processingConfig && processingConfig.harmonicTracker;
  if (!h || h.enabled !== true) return null;
  const out = { enabled: true };
  if (Number.isFinite(h.protectDb) || h.protectDb === -Infinity) out.protectDb = h.protectDb;
  if (Number.isFinite(h.attenDb)) out.attenDb = Math.max(0, Math.min(6, h.attenDb));
  return out;
}

async function runDeepFilterNetEntry(entry, sessions, samples, onProgress, requestId, processingConfig = null) {
  if (typeof self.runDeepFilterNet !== 'function') {
    throw new Error('[VIP][MLWorker] DeepFilterNet helper not loaded.');
  }
  const run = async (part, feeds) => {
    const tensors = {};
    for (const [name, f] of Object.entries(feeds)) tensors[name] = new ort.Tensor('float32', f.data, f.dims);
    const result = await queuedSessionRun(entry.parts[part], sessions[part], tensors, requestId);
    const out = {};
    for (const [name, t] of Object.entries(result)) {
      out[name] = t.data;
      out[`${name}__dims`] = t.dims;
    }
    return out;
  };
  const harmonicTracker = harmonicTrackerOptions(processingConfig);
  return self.runDeepFilterNet(samples, run, {
    onProgress,
    yieldFn: () => cancellationPoint(requestId),
    ...(harmonicTracker ? { harmonicTracker } : {}),
  });
}

/**
 * Waveform strategy — Demucs vocal-ratio mask [1,1,T] applied to input PCM.
 * Processes fixed-length segments (default 344520 @ 44.1 kHz ≈ 7.8 s).
 */
async function runWaveformMask(entry, session, samples, sampleRate, onProgress, requestId) {
  checkCancelled(requestId);
  const modelSr = entry.sampleRate || 44100;
  let pcm = sampleRate === modelSr ? samples : resampleBandlimited(samples, sampleRate, modelSr);
  const segmentLen = entry.segmentSamples || 344520;
  const inName = entry.io?.input || 'input';
  const outName = entry.io?.output || 'output';
  const out = new Float32Array(pcm.length);
  const totalSegs = Math.ceil(pcm.length / segmentLen) || 1;
  const chunk = new Float32Array(segmentLen);

  for (let seg = 0; seg < totalSegs; seg++) {
    // Macrotask cancel poll (queuedSessionRun fast path no longer yields).
    await cancellationPoint(requestId);
    const offset = seg * segmentLen;
    const len = Math.min(segmentLen, pcm.length - offset);
    chunk.fill(0);
    chunk.set(pcm.subarray(offset, offset + len));
    const input = new ort.Tensor('float32', chunk, [1, 1, segmentLen]);
    const result = await queuedSessionRun(entry.id, session, { [inName]: input }, requestId);
    checkCancelled(requestId);
    const maskTensor = result[outName] || result.output;
    if (!maskTensor?.data) {
      throw new Error(`[VIP][MLWorker] '${entry.id}' returned no mask tensor.`);
    }
    const mask = maskTensor.data;
    for (let i = 0; i < len; i++) {
      const m = Math.max(0, Math.min(1, mask[i]));
      out[offset + i] = chunk[i] * m;
    }
    checkCancelled(requestId);
    onProgress((seg + 1) / totalSegs);
  }

  if (sampleRate !== modelSr) {
    const back = resampleBandlimited(out, modelSr, sampleRate);
    const fixed = new Float32Array(samples.length);
    fixed.set(back.subarray(0, Math.min(back.length, samples.length)));
    return fixed;
  }
  return out;
}

// ─── Stem assembly ───────────────────────────────────────────────────────────

/**
 * Sigmoid masks are in [0, 1]. A non-finite sample is not a separation
 * decision: treat it as 1 so that bin keeps the model input instead of
 * becoming NaN (which the overlap-add then writes through the stem).
 * Values outside [0, 1] are clamped. Negatives are not a phase invert.
 * @param {number} sample
 * @returns {number}
 */
function finiteUnitMask(sample) {
  const n = +sample;
  // n*0 !== 0 is true for NaN and ±Inf, and is a single multiply+compare
  // instead of a Number.isFinite call in the per-bin mask loop.
  if (n * 0 !== 0) return 1;
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}


/**
 * Overlap-add normalize. Happy path writes the divide; a non-finite result
 * is a numeric failure, not a mute, so the repair keeps the input sample.
 */
function overlapAddNormalize(out, norm, samples) {
  let badNorm = 0;
  for (let i = 0; i < out.length; i++) {
    const y = out[i] / Math.max(norm[i], 1e-12);
    out[i] = y;
    if (y * 0 !== 0) badNorm = 1;
  }
  if (badNorm) {
    for (let i = 0; i < out.length; i++) {
      const y = out[i];
      if (!Number.isFinite(y)) out[i] = Number.isFinite(samples[i]) ? samples[i] : 0;
    }
  }
  return out;
}

/**
 * noise = input − clean, per channel. A short clean buffer does not write
 * NaN into the tail: those samples stay in the residual (clean contributed
 * nothing). A non-finite clean sample contributes 0, so the input is kept
 * in the residual instead of poisoning playback.
 */
function residual(channelData, cleanChannels) {
  if (!channelData || !cleanChannels || cleanChannels.length !== channelData.length) {
    throw new Error('[VIP][MLWorker] clean stem channel count does not match the input.');
  }
  return channelData.map((input, ch) => {
    const clean = cleanChannels[ch];
    if (!clean || typeof clean.length !== 'number') {
      throw new Error('[VIP][MLWorker] clean stem is missing a channel.');
    }
    const noise = new Float32Array(input.length);
    const n = Math.min(input.length, clean.length);
    let bad = 0;
    for (let i = 0; i < n; i++) {
      const d = input[i] - clean[i];
      noise[i] = d;
      if (d * 0 !== 0) bad = 1;
    }
    for (let i = n; i < input.length; i++) {
      const s = input[i];
      noise[i] = s;
      if (s * 0 !== 0) bad = 1;
    }
    // Repair uses the same per-sample sanitize as before, only if a NaN/Inf
    // appeared. The happy path is bit-identical for all-finite audio.
    if (bad) {
      for (let i = 0; i < n; i++) {
        const s = Number.isFinite(input[i]) ? input[i] : 0;
        const c = Number.isFinite(clean[i]) ? clean[i] : 0;
        noise[i] = s - c;
      }
      for (let i = n; i < input.length; i++) {
        noise[i] = Number.isFinite(input[i]) ? input[i] : 0;
      }
    }
    return noise;
  });
}

// ─── Silero VAD (analysis soft-scores) ───────────────────────────────────────

const SILERO_SR = 16000;
const SILERO_CHUNK = 512;
const SILERO_CONTEXT = 64;
let _vadState = null;
let _vadContext = new Float32Array(SILERO_CONTEXT);

/**
 * Run Silero VAD over mono PCM and return per-chunk soft scores.
 * Ported from public/app/ml-worker.js runSileroVAD (local only).
 */
async function runVadRequest({ requestId, samples, sampleRate }) {
  checkCancelled(requestId);
  const entry = MANIFEST.vad || MANIFEST.vad_int8;
  if (!entry) {
    postRequestProgress(requestId, {
      type: 'vad-result',
      scores: new Float32Array(0),
      times: new Float32Array(0),
      hopSec: SILERO_CHUNK / SILERO_SR,
      source: 'unavailable',
    });
    return;
  }
  const session = await getSession(entry, entry.id);
  checkCancelled(requestId);
  const pcm = samples instanceof Float32Array ? samples : new Float32Array(samples || []);
  const sr = sampleRate || 48000;
  const step = Math.max(1, Math.round(sr / SILERO_SR));
  const hopSrc = SILERO_CHUNK * step;
  const nChunks = Math.max(0, Math.floor(pcm.length / hopSrc));
  const scores = new Float32Array(nChunks);
  const times = new Float32Array(nChunks);
  _vadState = new Float32Array(2 * 1 * 128);
  _vadContext = new Float32Array(SILERO_CONTEXT);

  for (let c = 0; c < nChunks; c++) {
    await cancellationPoint(requestId);
    const off = c * hopSrc;
    const chunk = new Float32Array(SILERO_CHUNK);
    for (let i = 0; i < SILERO_CHUNK; i++) {
      const j = off + i * step;
      if (j >= pcm.length) break;
      if (step > 1) {
        const prev = j > 0 ? pcm[j - 1] : pcm[j];
        const next = j < pcm.length - 1 ? pcm[j + 1] : pcm[j];
        chunk[i] = 0.25 * prev + 0.5 * pcm[j] + 0.25 * next;
      } else {
        chunk[i] = pcm[j];
      }
    }
    const framed = new Float32Array(SILERO_CONTEXT + SILERO_CHUNK);
    framed.set(_vadContext, 0); framed.set(chunk, SILERO_CONTEXT);
    _vadContext = chunk.slice(SILERO_CHUNK - SILERO_CONTEXT);
    const inputTensor = new ort.Tensor('float32', framed, [1, SILERO_CONTEXT + SILERO_CHUNK]);
    const stateTensor = new ort.Tensor('float32', _vadState, [2, 1, 128]);
    const srData = typeof BigInt64Array !== 'undefined'
      ? BigInt64Array.from([BigInt(SILERO_SR)])
      : new Int32Array([SILERO_SR]);
    const srTensor = new ort.Tensor(typeof BigInt64Array !== 'undefined' ? 'int64' : 'int32', srData, []);
    const result = await queuedSessionRun(entry.id, session, {
      input: inputTensor,
      state: stateTensor,
      sr: srTensor,
    }, requestId);
    checkCancelled(requestId);
    if (result.stateN?.data) _vadState = new Float32Array(result.stateN.data);
    const out = result.output?.data;
    scores[c] = out && out.length ? Number(out[0]) : 0;
    times[c] = (off + hopSrc * 0.5) / sr;
    if (c % 32 === 0) {
      postRequestProgress(requestId, {
        type: 'progress',
        percent: Math.round((c / Math.max(1, nChunks)) * 100),
      });
    }
  }

  postRequestProgress(requestId, {
    type: 'vad-result',
    scores,
    times,
    hopSec: hopSrc / sr,
    source: 'silero',
  }, [scores.buffer, times.buffer]);
}

/**
 * Optional AudioSep-class ONNX path for Universal Source Matrix.
 * When weights are absent or strategy unsupported, posts an error so the
 * pipeline USMNode falls back to classical NMF + query priors (core).
 */
async function runUniversalSeparate(msg) {
  const {
    requestId,
    waveform,
    sampleRate,
    mode = 'auto',
    numSources = 6,
    queries = [],
  } = msg;
  checkCancelled(requestId);
  const entry = MANIFEST.universal_separator;
  if (!entry) {
    throw new Error(
      '[VIP][MLWorker] universal_separator not in manifest — use classical USM'
    );
  }
  // Refuse unverified weights — null sha is development-only and must not ship
  if (!entry.sha256 || !/^[0-9a-f]{64}$/.test(entry.sha256)) {
    throw new Error(
      '[VIP][MLWorker] universal_separator has no pinned SHA-256 — use classical USM'
    );
  }

  ACTIVE_REQUEST_ID = requestId;
  try {
    postStage('universal-separate', 5, { modelId: entry.id });
    let session;
    try {
      session = await getSession(entry, entry.id);
    } catch (err) {
      throw new Error(
        `[VIP][MLWorker] universal-separator.onnx unavailable (${err?.message || err}). ` +
        'USMNode will use classical separation.'
      );
    }

    const pcm = waveform instanceof Float32Array ? waveform : new Float32Array(waveform || []);
    if (pcm.length < 1 || !(typeof sampleRate === 'number') || !Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error('[VIP][MLWorker] Refusing to separate a waveform with no frames or no sample rate.');
    }
    const sr = sampleRate;

    // Contract for future AudioSep-class exports:
    //   input  'input'  float32 [1, T]  waveform
    //   output 'output' float32 [K, T]  time-domain stems
    if (entry.strategy !== 'universal-query' && entry.strategy !== 'waveform') {
      throw new Error(`[VIP][MLWorker] Unsupported universal strategy '${entry.strategy}'`);
    }

    // Text query requires a graph-owned encoder; without it, force classical path
    if (mode === 'query' && queries?.length && !entry.io?.query) {
      throw new Error(
        '[VIP][MLWorker] Text query I/O not wired on universal model — use classical query'
      );
    }

    postStage('universal-separate', 20, { modelId: entry.id });
    const inName = entry.io?.input || 'input';
    const outName = entry.io?.output || 'output';

    // Single-window only until full OLA is implemented — longer files fall back
    const winSec = 4;
    const winSamples = Math.max(1, Math.round(sr * winSec));
    const K = Math.max(2, Math.min(12, numSources || 6));
    if (pcm.length > winSamples) {
      throw new Error(
        `[VIP][MLWorker] universal ONNX path supports ≤${winSec}s until multi-window OLA lands`
      );
    }

    const padded = new Float32Array(winSamples);
    padded.set(pcm.subarray(0, Math.min(pcm.length, winSamples)));

    let feeds;
    try {
      feeds = { [inName]: new ort.Tensor('float32', padded, [1, 1, winSamples]) };
    } catch {
      feeds = { [inName]: new ort.Tensor('float32', padded, [1, winSamples]) };
    }

    checkCancelled(requestId);
    const result = await queuedSessionRun(entry.id, session, feeds, requestId);
    checkCancelled(requestId);
    const outTensor = result[outName] || result.output;
    if (!outTensor?.data) {
      throw new Error('[VIP][MLWorker] universal model returned no output tensor');
    }

    postStage('universal-separate', 80, { modelId: entry.id });

    // Interpret [K, T] or [1, K, T] only — never treat frequency bins as stem count
    const data = outTensor.data;
    const dims = outTensor.dims || [];
    let stemsK = K;
    let stemLen = padded.length;
    if (dims.length === 3) {
      // Prefer [1, K, T] layout
      stemsK = dims[0] === 1 ? dims[1] : dims[0];
      stemLen = dims[2] || stemLen;
    } else if (dims.length === 2) {
      stemsK = dims[0];
      stemLen = dims[1];
    } else {
      stemsK = K;
      stemLen = Math.floor(data.length / K) || pcm.length;
    }
    stemsK = Math.max(1, Math.min(12, stemsK | 0));
    stemLen = Math.max(1, Math.min(stemLen | 0, data.length));

    const sources = [];
    const transfers = [];
    for (let k = 0; k < stemsK; k++) {
      const stem = new Float32Array(pcm.length);
      const off = k * stemLen;
      if (off >= data.length) break;
      const n = Math.min(stemLen, pcm.length, data.length - off);
      for (let i = 0; i < n; i++) stem[i] = data[off + i];
      sources.push({
        id: `usm_onnx_${k + 1}`,
        label: (queries && queries[k]) || `ONNX source ${k + 1}`,
        pcm: stem,
        confidence: 0.75,
        quality: 'high',
      });
      transfers.push(stem.buffer);
    }
    if (!sources.length) {
      throw new Error('[VIP][MLWorker] universal model produced zero stems');
    }

    checkCancelled(requestId);
    self.postMessage({
      type: 'universal_separate_result',
      requestId,
      sources,
      shape: { frames: 0, bins: 0 },
      method: 'onnx-universal',
    }, transfers);
  } finally {
    ACTIVE_REQUEST_ID = null;
  }
}

function assertInboundPcm(channelData, sampleRate) {
  if (!Array.isArray(channelData) || channelData.length < 1) {
    throw new Error('[VIP][MLWorker] Refusing to separate audio with no channels.');
  }
  const frames = channelData[0]?.length;
  // Length 0 is a present empty channel. The worker returns empty stems.
  // A missing length is not that case.
  if (!Number.isInteger(frames) || frames < 0) {
    throw new Error('[VIP][MLWorker] Refusing to separate audio with no frames.');
  }
  for (let i = 0; i < channelData.length; i++) {
    const channel = channelData[i];
    if (!channel || channel.length !== frames) {
      throw new Error(`[VIP][MLWorker] Channel ${i} length ${channel?.length ?? 0} does not match ${frames} frames. Nothing was separated.`);
    }
  }
  if (!(typeof sampleRate === 'number') || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new Error('[VIP][MLWorker] Refusing to separate audio without a sample rate.');
  }
}

/**
 * DSP-01 worker-side enforcement of a processing config's `standard` block.
 * Throws (fail closed) on a disabled profile or a canonical claim that does
 * not match the init-provided Standard config. Non-canonical claims only
 * get the disabled-profile check.
 * @param {object} standard the config's `standard` block
 * @param {object} processingConfig the full processing config
 */
function validateStandardBlock(standard, processingConfig) {
  const profile = standard.profile;
  if (typeof profile === 'string' && _disabledPresets.has(profile)) {
    throw new Error(`[VIP][MLWorker] Refusing process: profile '${profile}' is disabled.`);
  }
  if (standard.status !== 'canonical') return;
  if (!_standardConfig) {
    throw new Error('[VIP][MLWorker] Refusing process: canonical Standard claim received but no standard config was provided at init.');
  }
  if (standard.configVersion !== _standardConfig.version) {
    throw new Error(
      `[VIP][MLWorker] Refusing process: canonical Standard config version ${standard.configVersion} != worker version ${_standardConfig.version}.`,
    );
  }
  const values = _standardConfig.values || {};
  for (const [id, expected] of Object.entries(values)) {
    const actual = processingConfig?.spectral?.[id];
    if (actual !== expected) {
      throw new Error(
        `[VIP][MLWorker] Refusing process: canonical Standard ${id}=${actual}, expected ${expected}.`,
      );
    }
  }
}


// ─── Best-workers phase 2: ina gate, HTD attempted lane, GTCRN, VAD trim ───
async function runInaGate(channelData, sampleRate, requestId) {
  const entry = MANIFEST.ina_smn;
  if (!entry || !self.vipIna) return { htdGate: 'abstain', reason: 'ina unavailable', fractions: null };
  _wasmSessionKeys.ina_smn = true;
  const session = await getSessionForRequest(entry, requestId);
  const seg = new self.vipIna.InaSegmenter({
    createSession: async () => ({ run: (f) => queuedSessionRun('ina_smn', session, f, requestId), outputNames: ['output'] }),
    Tensor: ort.Tensor, model: entry.url });
  const r = await seg.analyze(channelData, sampleRate, { maxWindows: 3, windowSec: 4 });
  // Gate only: fractions/verdict logged in route; segments never delete audio.
  return { htdGate: r.htdGate, reason: r.reason, fractions: r.fractions,
    meanPosterior: r.meanPosterior, analyzedSec: r.analyzedSec, windows: r.windows };
}
async function runHtdAttempt(modelInput, sampleRate, requestId, onProgress) {
  const entry = MANIFEST.htd_11k;
  if (!entry) throw new Error('HTD manifest entry missing');
  if (!self.vipHtd11k) throw new Error('HTD worker core not loaded');
  // WASM HTD segment inference exceeds the 45 s no-progress watchdog
  // (verified prod Dec 22: killed ~256-271 s, no fallback). Only attempt
  // HTD on WebGPU; WASM devices get the loud BSRNN fallback instead.
  if (BACKEND !== 'webgpu') throw new Error('HTD needs WebGPU (WASM too slow), BSRNN fallback');
  const session = await getSessionForRequest(entry, requestId);
  const runChunk = async (packed) => {
    const r = await queuedSessionRun('htd_11k', session,
      { input: new ort.Tensor('float32', packed, [1, 4, 1024, 336]) }, requestId);
    return r.output.data;
  };
  const r = await self.vipHtd11k.separateHtd11k({ channelData: modelInput, sampleRate, runChunk,
    resample: (s, f, t) => resampleBandlimited(s, f, t),
    checkCancelled: () => checkCancelled(requestId),
    onProgress: (p) => onProgress(p * 0.9) });
  return r.vocals;
}
async function runGtcrnCascade(clean, sampleRate, requestId, onProgress) {
  const entry = MANIFEST.gtcrn;
  if (!entry || !self.vipGtcrn) throw new Error('GTCRN unavailable');
  _wasmSessionKeys.gtcrn = true;
  const session = await getSessionForRequest(entry, requestId);
  // Do NOT inject resampleBandlimited (110 dB Kaiser) here: whole-stem
  // synchronous 48k->16k on the 327.8 s S24 log blocked the worker with
  // zero progress past the host's 45 s stall watchdog, which killed the
  // job and the finished BSRNN stem with it. The GtcrnEnhancer default
  // is a fast speech resampler (>=96 dB alias rejection) that chunks,
  // reports progress and yields to cancellationPoint between chunks.
  // fallback:'throw' + the caller's catch = optional-cascade contract:
  // any GTCRN failure returns the BSRNN stem unchanged, user keeps output.
  // Sound-truth defaults: mix <= 0.65 (dry anchor) + targetRms level
  // normalization, never full-wet on an unnormalized quiet stem.
  const cascadeDefaults = self.vipGtcrn.GTCRN_CASCADE_DEFAULTS
    || { mix: 0.65, targetRms: 0.1, retentionThresholdPct: 70, retentionFloorPct: 55, retentionFullPct: 85, attenLimDb: 15 };
  const enh = new self.vipGtcrn.GtcrnEnhancer({ ort,
    session: { run: (f) => queuedSessionRun('gtcrn', session, f, requestId) },
    mix: cascadeDefaults.mix,
    targetRms: cascadeDefaults.targetRms,
    attenLimDb: cascadeDefaults.attenLimDb,
    fallback: 'throw',
    yieldFn: () => cancellationPoint(requestId) });
  const out = [];
  const guard = { mix: cascadeDefaults.mix, targetRms: cascadeDefaults.targetRms,
    attenLimDb: cascadeDefaults.attenLimDb ?? 0,
    retentionThresholdPct: cascadeDefaults.retentionThresholdPct,
    retentionFloorPct: cascadeDefaults.retentionFloorPct ?? 55,
    retentionFullPct: cascadeDefaults.retentionFullPct ?? 85,
    channels: [], passthroughChannels: 0, blendedChannels: 0 };
  for (let ch = 0; ch < clean.length; ch++) {
    // Duplicate-channel skip: dual-mono stems (identical L/R, common from
    // mono sources and duplicated-channel separation) would otherwise pay
    // the full per-frame cascade twice for bit-identical output. Exact
    // sample equality only — near-duplicates still run per channel.
    let dupOf = -1;
    for (let prev = 0; prev < ch; prev++) {
      const a = clean[prev]; const b = clean[ch];
      if (a.length !== b.length) continue;
      let same = true;
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
      if (same) { dupOf = prev; break; }
    }
    if (dupOf >= 0) {
      out.push(Float32Array.from(out[dupOf]));
      const prevGuard = guard.channels.find((g) => g.channel === dupOf);
      if (prevGuard?.action === 'bsrnn-passthrough') guard.passthroughChannels++;
      guard.channels.push({ channel: ch, retentionPct: prevGuard?.retentionPct ?? null,
        action: prevGuard?.action || 'cascade-applied' });
      onProgress((ch + 1) / clean.length);
      continue;
    }
    const r = await enh.enhanceWithReport(clean[ch], { sampleRate,
      onProgress: (p, phase) => onProgress((ch + p) / clean.length, phase) });
    if (!r.applied) throw new Error(r.reason || 'GTCRN not applied');
    // Retention guard: speech frames are defined from the pre-cascade
    // (BSRNN) stem. If the cascade destroyed them (faint frames removed
    // while loud frames survived), keep the BSRNN stem for this channel
    // and log why — default-on is only defensible with this guard.
    const retentionPct = typeof self.vipGtcrn.cascadeRetentionPct === 'function'
      ? self.vipGtcrn.cascadeRetentionPct(clean[ch], r.samples, sampleRate)
      : null;
    // Null retention (guard could not judge — faint speech buried in
    // continuous noise) blends at unknownRetentionBlendWeight (0.5), never
    // fails open to full cascade (Dec 28 audit).
    const blendWeight = typeof self.vipGtcrn.computeCascadeBlendWeight === 'function'
      ? self.vipGtcrn.computeCascadeBlendWeight(retentionPct, {
        floorPct: cascadeDefaults.retentionFloorPct,
        fullPct: cascadeDefaults.retentionFullPct,
        unknownBlendWeight: cascadeDefaults.unknownRetentionBlendWeight,
      })
      : (retentionPct == null
        ? (cascadeDefaults.unknownRetentionBlendWeight ?? 0.5)
        : (retentionPct < cascadeDefaults.retentionThresholdPct ? 0 : 1));
    if (blendWeight <= 0) {
      guard.passthroughChannels++;
      guard.channels.push({ channel: ch, retentionPct, blendWeight: 0, action: 'bsrnn-passthrough' });
      console.warn(`[VIP][MLWorker] GTCRN cascade retention guard: channel ${ch} `
        + `retention ${retentionPct == null ? 'unknown' : retentionPct.toFixed(1) + '%'} <= ${guard.retentionFloorPct}% `
        + '— keeping BSRNN stem unchanged for this channel.');
      out.push(Float32Array.from(clean[ch]));
    } else if (blendWeight < 1) {
      guard.blendedChannels++;
      const dry = clean[ch];
      const wet = r.samples;
      const blended = new Float32Array(dry.length);
      const dryW = 1 - blendWeight;
      for (let i = 0; i < dry.length; i++) blended[i] = dry[i] * dryW + wet[i] * blendWeight;
      guard.channels.push({ channel: ch, retentionPct, blendWeight, action: 'cascade-blended' });
      console.warn(`[VIP][MLWorker] GTCRN cascade retention guard: channel ${ch} `
        + `retention ${retentionPct == null ? 'unknown (gentler default)' : retentionPct.toFixed(1) + '%'} — smooth wet/dry blend (${(blendWeight * 100).toFixed(0)}% cascade).`);
      out.push(blended);
    } else {
      guard.channels.push({ channel: ch, retentionPct, blendWeight: 1, action: 'cascade-applied' });
      out.push(r.samples);
    }
  }
  return { channels: out, guard };
}
async function runVadTrimReport(clean, sampleRate, requestId) {
  // Safe placement: post-separation, metadata only — stems untouched.
  try {
    const entry = MANIFEST.vad || MANIFEST.vad_int8;
    if (!entry || !self.vipSileroVad) return { applied: false, reason: 'VAD unavailable', segments: [] };
    const session = await getSessionForRequest(entry, requestId);
    const wrapped = { run: (f) => queuedSessionRun(entry.id, session, f, requestId) };
    const det = await self.vipSileroVad.detectSpeechSegments(
      { ort, session: wrapped, pcm: clean[0], sampleRate,
        isCancelled: () => _cancelledRequests.has(requestId) });
    if (_cancelledRequests.has(requestId)) {
      return { applied: false, reason: 'VAD report cancelled (superseded)', segments: [] };
    }
    if (det.source !== 'silero') return { applied: false, reason: `VAD source ${det.source}; trim refused`, segments: [] };
    return { applied: true, source: det.source,
      segments: det.segments.map((s) => ({ startSec: s.startSec, endSec: s.endSec })) };
  } catch (err) {
    if (err instanceof CancellationError) throw err;
    return { applied: false, reason: err.message, segments: [] };
  }
}

/**
 * Deferred VAD trim report (speed lane 7, Dec 23 2026).
 *
 * The Silero report is post-separation metadata only — stems are never
 * trimmed or gated by it — yet awaiting it inside processRequest held
 * finished stems hostage for its full runtime (~7.6 s of a 61.9 s 30 s
 * mono Process in the Dec 23 browser profile, and the whole long-file
 * tail at 31.25 session runs per audio second). processRequest now
 * posts 'stems' first (vadTrim: deferred placeholder) and this runs
 * after, posting { type: 'vad-trim', requestId, vadTrim } with the
 * exact report shape the stems message used to carry.
 *
 * The job is appended to _processChain, so worker serialization is
 * unchanged: no ONNX job overlaps another, and a Process queued behind
 * it waits exactly as long as it did when VAD ran inside the previous
 * request — only stem delivery moves earlier. `pcm` must be a copy:
 * the stems postMessage transfers (detaches) the clean buffers.
 * A cancel for requestId after stems aborts the report at its next
 * cancellation point and still posts a terminal vad-trim message.
 * A new queued job (process / vad / universal_separate) also preempts
 * it: stems are already delivered, so the metadata report must never
 * make the next Process wait silently behind it (host stall watchdogs
 * would recycle the worker on a long-file VAD tail).
 */
let _deferredVadRequestId = null;
function scheduleDeferredVadTrim(pcm, sampleRate, requestId) {
  _deferredVadRequestId = requestId;
  const job = _processChain.then(async () => {
    let report;
    try {
      report = await runVadTrimReport([pcm], sampleRate, requestId);
    } catch (err) {
      // runVadTrimReport rethrows CancellationError; every other failure
      // already returns an applied:false report.
      report = { applied: false, reason: err.message, segments: [] };
    } finally {
      if (_deferredVadRequestId === requestId) _deferredVadRequestId = null;
      _cancelledRequests.delete(requestId);
    }
    self.postMessage({ type: 'vad-trim', requestId, vadTrim: report });
  });
  _processChain = job.catch(() => {});
  return job;
}

/** Preempt a pending deferred VAD report so a new job never queues behind it. */
function preemptDeferredVadTrim() {
  if (_deferredVadRequestId != null) _cancelledRequests.add(_deferredVadRequestId);
}

async function processRequest({ requestId, modelId, modelIds, channelData, sampleRate, processingConfig = null, route = null }) {
  // Hybrid lane: HTD_11k model is lazy/opt-in and not bundled. Until the
  // exact file is vendored same-origin + hash-pinned, the music lane falls
  // back to BSRNN loudly (progress + route in result), never silently.
  let inaReport = null;
  if (route?.effectiveLane === 'htd11k' && route.htdOptIn !== true) {
    route = { ...route, effectiveLane: 'bsrnn', reason: `${route.reason}; HTD opt-in missing in route, BSRNN fallback` };
  }
  checkCancelled(requestId);
  assertInboundPcm(channelData, sampleRate);
  // Production spectral path: compatible spectral-mask heads (same geometry)
  // fuse on **one STFT → product of masks → one iSTFT** per channel.
  // Waveform-only models (e.g. demucs) are a separate branch and never claim
  // the single-STFT invariant.
  const chain = (Array.isArray(modelIds) && modelIds.length ? modelIds : [modelId])
    .filter((id) => typeof id === 'string' && id);
  if (chain.length === 0) {
    throw new Error("[VIP][MLWorker] No model specified. Did 'init' run?");
  }
  for (const id of chain) {
    if (!MANIFEST[id]) {
      throw new Error(`[VIP][MLWorker] Unknown model '${id}'. Did 'init' run?`);
    }
    if (MANIFEST[id].strategy === 'deepfilternet-part') {
      throw new Error(`[VIP][MLWorker] '${id}' is part of a composite model; select its composite entry instead.`);
    }
  }
  if (channelData[0].length === 0) {
    const clean = channelData.map(() => new Float32Array(0));
    const noise = channelData.map(() => new Float32Array(0));
    self.postMessage({
      type: 'stems',
      requestId,
      clean,
      noise,
      sampleRate,
      numberOfChannels: clean.length,
      numberOfFrames: 0,
      passthrough: true,
      pipelineMode: 'empty',
      modelChain: chain,
    }, [...clean, ...noise].map((channel) => channel.buffer));
    return;
  }

  // Spectral masks are trained on fixed bin frequencies; another rate would
  // shift every bin and mask the wrong band without any error. Hosts resample
  // to 48 kHz first (FileIngestion.resampleToCanonical).
  for (const entry of chain.map((id) => MANIFEST[id])) {
    const fixedRate = entry.strategy === 'spectral-mask' || entry.strategy === 'deepfilternet';
    if (fixedRate && entry.sampleRate && sampleRate !== entry.sampleRate) {
      throw new Error(`[VIP][MLWorker] '${entry.id}' expects ${entry.sampleRate} Hz input, got ${sampleRate} Hz. Resample before Process.`);
    }
  }
  ACTIVE_REQUEST_ID = requestId;
  resetStftCounters();
  let lastProgressSent = -1;
  const onProgress = (p) => {
    checkCancelled(requestId);
    const pct = Math.round(p * 100);
    if (pct === lastProgressSent) return;
    if (pct < 100 && lastProgressSent >= 0 && pct - lastProgressSent < 1) return;
    lastProgressSent = pct;
    postRequestProgress(requestId, { type: 'progress', percent: pct });
  };

  const entries = chain.map((id) => MANIFEST[id]);
  // Stationary 50/60 Hz hum passes through the mask networks almost intact,
  // so notch it out before inference. The noise stem below stays the residual
  // against the untouched input, so the removed hum is audible there.
  let humRemoved = null;
  let modelInput = channelData;
  // Hum gate: explicit humRemoval 0/false opts out entirely (bit-identical
  // model input, no hum stage). Undefined (legacy/null config) keeps the
  // historical detection-gated behavior; the schema default is 85.
  const humAmt = Number(processingConfig?.spectral?.humRemoval);
  const humEnabled = processingConfig?.humRemoval !== false
    && processingConfig?.spectral?.humRemoval !== false
    && (!Number.isFinite(humAmt) || humAmt > 0);
  if (humEnabled && typeof self.removeMainsHum === 'function') {
    modelInput = [];
    // A buzzy source can carry 200+ detected harmonics, each a zero-phase
    // notch over the whole file: tens of seconds on a 3-minute stereo file,
    // during which the worker used to post nothing. The page's no-progress
    // watchdog (45 s) then terminated the worker mid-filter and Process
    // failed. Report the filter's own progress as a request-scoped stage.
    // Its percent stays 0 (inference has not started, so hosts that map stage
    // percent onto their bar do not jump ahead and fall back); the filter's
    // own share rides in humPercent and the label.
    let lastHumPct = -1;
    const humProgress = (ch) => (fraction) => {
      const pct = Math.round(((ch + fraction) / channelData.length) * 100);
      if (pct === lastHumPct) return;
      lastHumPct = pct;
      postStage('hum', 0, { humPercent: pct, label: 'Removing mains hum… ' + pct + '%' });
    };
    for (let ch = 0; ch < channelData.length; ch++) {
      const samples = channelData[ch];
      // Detection and filtering run per channel; the filter yields to the
      // cancellation point between chunks so a long file stays cancellable.
      const r = await self.removeMainsHum(samples, sampleRate, () => cancellationPoint(requestId), humProgress(ch));
      if (r.hum) humRemoved = r.hum;
      modelInput.push(r.samples);
    }
    checkCancelled(requestId);
  }
  const engineerConfigAccepted = typeof self.sanitizeEngineerProcessingConfig === 'function'
    && Boolean(self.sanitizeEngineerProcessingConfig(processingConfig));
  // DSP-01 (LOCAL 2026-11-25): validate the plan's `standard` block when
  // present. The worker enforces what the plan claims: a disabled profile
  // is refused outright; a 'canonical' claim must match the init-provided
  // Standard config (version + all four values) exactly — a mismatch means
  // host and worker disagree about what "Standard" is, and the process
  // must fail closed rather than run an unmeasured configuration. Plain
  // configs (no standard block, or status 'diverged'/'preset') keep the
  // existing silent-clamp behavior for maskStrength (the plain builder
  // already range-checked them; the clamp is defense-in-depth).
  if (processingConfig?.standard) {
    validateStandardBlock(processingConfig.standard, processingConfig);
  }
  const requestedProcessingRevision = engineerConfigAccepted && typeof processingConfig?.revision === 'string'
    ? processingConfig.revision
    : null;
  let pipelineMode = 'serial';
  let clean;
  let gtcrnReport = route?.gtcrnEnabled
    ? { requested: true, applied: false, reason: 'pending' }
    : { requested: false, applied: false, reason: route?.gtcrnReason || 'not requested' };
  let vadTrimReport;
  let actualChain = [...chain];

  try {
    // ina gate (candidate-only, gate only — never deletes music) then HTD attempt.
    if (route?.effectiveLane === 'htd11k') {
      try {
        postStage('ina-gate', 3, { modelId: 'ina_smn', label: 'ina router gate…' });
        inaReport = await runInaGate(modelInput, sampleRate, requestId);
        route = { ...route, ina: inaReport };
        if (inaReport.htdGate !== 'allow' && route.mode !== 'music') {
          route = { ...route, effectiveLane: 'bsrnn',
            reason: `${route.reason}; ina gate ${inaReport.htdGate} (${inaReport.reason}), BSRNN lane` };
          postStage('route', 4, { label: `ina gate ${inaReport.htdGate} — Speech/Noise lane (BSRNN)` });
        }
      } catch (err) {
        if (err instanceof CancellationError) throw err;
        inaReport = { htdGate: 'abstain', reason: err.message, fractions: null };
        if (route.mode !== 'music') route = { ...route, effectiveLane: 'bsrnn', ina: inaReport,
          reason: `${route.reason}; ina gate abstain (${err.message}), BSRNN lane` };
      }
    }
    let htdClean = null;
    if (route?.effectiveLane === 'htd11k' && chain.includes('bsrnn_vocals') && channelData.length === 2) {
      try {
        postStage('separate', 5, { modelId: 'htd_11k', label: 'Music lane: HTD_11k…' });
        htdClean = await runHtdAttempt(modelInput, sampleRate, requestId, onProgress);
        pipelineMode = 'htd11k-stereo';
        actualChain = chain.map((id) => (id === 'bsrnn_vocals' ? 'htd_11k' : id));
      } catch (err) {
        if (err instanceof CancellationError) throw err;
        route = { ...route, effectiveLane: 'bsrnn', fallbackReason: err.message,
          reason: `${route.reason}; HTD unavailable (${err.message}), BSRNN fallback` };
        postStage('route', 5, { label: `Music lane unavailable — BSRNN fallback: ${err.message}` });
        htdClean = null;
      }
    } else if (route?.effectiveLane === 'htd11k') {
      route = { ...route, effectiveLane: 'bsrnn', fallbackReason: 'HTD needs stereo + bsrnn chain slot',
        reason: `${route.reason}; HTD not applicable, BSRNN fallback` };
    }
    if (htdClean) {
      clean = htdClean;
      // Remaining non-bsrnn stages run serially on HTD clean.
      const rest = chain.filter((id) => id !== 'bsrnn_vocals');
      for (const id of rest) {
        const entry = MANIFEST[id];
        const session = entry.strategy === 'deepfilternet'
          ? await getCompositeSessions(entry, requestId) : await getSessionForRequest(entry, requestId);
        clean = await Promise.all(clean.map(async (samples) => {
          if (entry.strategy === 'spectral-mask') return runFusedSpectralMaskChain([{ entry, session }], samples, onProgress, processingConfig, sampleRate, requestId);
          if (entry.strategy === 'waveform') return runWaveformMask(entry, session, samples, sampleRate, onProgress, requestId);
          if (entry.strategy === 'deepfilternet') return runDeepFilterNetEntry(entry, session, samples, onProgress, requestId, processingConfig);
          throw new Error(`[VIP][MLWorker] Unsupported strategy '${entry.strategy}' for '${entry.id}'.`);
        }));
      }
    } else if (canFuseSpectralChain(entries)) {
      checkCancelled(requestId);
      // ── Production shipping path: fused spectral-mask chain ───────────
      pipelineMode = 'fused-spectral-single-stft';
      postStage('separate-fused', 5, { modelId: chain.join('+') });
      // Compile/load head sessions concurrently (in-flight dedup inside
      // getSession); order preserved for deterministic mask fusion.
      checkCancelled(requestId);
      const heads = await Promise.all(entries.map(async (entry) => ({
        entry, session: await getSessionForRequest(entry, requestId),
      })));
      checkCancelled(requestId);
      // Channels run concurrently; report their mean so the last channel's
      // offset (e.g. 50%+ on stereo) is not shown before any real work.
      const channelProgress = new Float32Array(channelData.length);
      clean = await Promise.all(modelInput.map((samples, ch) => {
        const progress = (p) => {
          channelProgress[ch] = p;
          let sum = 0;
          for (let i = 0; i < channelProgress.length; i++) sum += channelProgress[i];
          onProgress(sum / channelProgress.length);
        };
        return runFusedSpectralMaskChain(heads, samples, progress, processingConfig, sampleRate, requestId);
      }));
    } else {
      // ── Mixed / waveform-only branch (not single-STFT invariant) ──────
      pipelineMode = 'serial-mixed';
      const totalSteps = chain.length * channelData.length;
      let stepBase = 0;
      let current = modelInput;
      for (let ci = 0; ci < chain.length; ci++) {
        checkCancelled(requestId);
        const id = chain[ci];
        const entry = MANIFEST[id];
        postStage('separate', Math.round((stepBase / totalSteps) * 100), {
          modelId: id,
          branch: entry.strategy === 'waveform' ? 'waveform-only' : entry.strategy,
        });
        const session = entry.strategy === 'deepfilternet'
          ? await getCompositeSessions(entry, requestId)
          : await getSessionForRequest(entry, requestId);
        checkCancelled(requestId);
        const channelProgress = new Float32Array(current.length);
        const next = await Promise.all(current.map(async (samples, ch) => {
          const progress = (p) => {
            channelProgress[ch] = p;
            let sum = 0;
            for (let i = 0; i < channelProgress.length; i++) sum += channelProgress[i];
            onProgress((stepBase + sum) / totalSteps);
          };
          if (entry.strategy === 'spectral-mask') {
            return runFusedSpectralMaskChain([{ entry, session }], samples, progress, processingConfig, sampleRate, requestId);
          }
          if (entry.strategy === 'waveform') {
            return runWaveformMask(entry, session, samples, sampleRate, progress, requestId);
          }
          if (entry.strategy === 'deepfilternet') {
            return runDeepFilterNetEntry(entry, session, samples, progress, requestId, processingConfig);
          }
          throw new Error(`[VIP][MLWorker] Unsupported strategy '${entry.strategy}' for '${entry.id}'.`);
        }));
        current = next;
        stepBase += channelData.length;
      }
      clean = current;
    }
    // GTCRN cascade post-pass (speech/noise lane only; skip double-denoise).
    if (route?.gtcrnEnabled && route.effectiveLane !== 'htd11k'
        && !chain.some((id) => ['deepfilternet3', 'rnnoise', 'gtcrn'].includes(id))) {
      try {
        postStage('gtcrn', 92, { modelId: 'gtcrn', label: 'GTCRN cascade…' });
        const gtcrnLabels = {
          'resample-down': 'GTCRN cascade — resampling to 16 kHz…',
          enhance: 'GTCRN cascade — enhancing…',
          'resample-up': 'GTCRN cascade — resampling back…',
        };
        const cascade = await runGtcrnCascade(clean, sampleRate, requestId,
          (p, phase) => {
            // Cascade-local percent in the label + field: the global bar
            // only has integer 92–99 for the whole cascade, which read as
            // "stuck, no percent" on long files. Hosts render the label.
            const cascadePercent = Math.round(Math.min(1, Math.max(0, p)) * 100);
            postStage('gtcrn', 92 + Math.round(p * 7), {
              modelId: 'gtcrn',
              cascadePercent,
              label: `${gtcrnLabels[phase] || 'GTCRN cascade…'} (${cascadePercent}%)`,
            });
          });
        clean = cascade.channels;
        const guard = cascade.guard;
        const allPassthrough = guard.passthroughChannels >= clean.length;
        gtcrnReport = { requested: true, applied: !allPassthrough,
          reason: allPassthrough
            ? 'retention guard: cascade destroyed pre-cascade speech frames — BSRNN stem unchanged'
            : (guard.passthroughChannels
              ? `applied with retention-guard passthrough on ${guard.passthroughChannels} channel(s)`
              : 'applied'),
          backend: sessionBackend('gtcrn'), guard };
        if (guard.passthroughChannels) {
          postStage('gtcrn', 99, { modelId: 'gtcrn',
            label: `GTCRN retention guard: ${gtcrnReport.reason}` });
        }
        if (!allPassthrough && !actualChain.includes('gtcrn')) actualChain = [...actualChain, 'gtcrn'];
      } catch (err) {
        if (err instanceof CancellationError) throw err;
        gtcrnReport = { requested: true, applied: false, reason: err.message };
        postStage('gtcrn', 99, { modelId: 'gtcrn', label: `GTCRN cascade unavailable — BSRNN stem unchanged: ${err.message}` });
      }
    } else if (route?.gtcrnEnabled) {
      gtcrnReport = { requested: true, applied: false, reason: 'skipped: denoise already in chain or music lane' };
    }
    // Silero VAD trim report is deferred until after stems post (see
    // scheduleDeferredVadTrim) — metadata only, never on the critical path.
  } finally {
    ACTIVE_REQUEST_ID = null;
  }
  checkCancelled(requestId);
  onProgress(1);
  checkCancelled(requestId);
  const noise = residual(channelData, clean);
  if (!clean?.length || !clean[0]?.length) {
    throw new Error('[VIP][MLWorker] Separation produced no PCM frames. Nothing was returned.');
  }
  for (let i = 0; i < clean.length; i++) {
    if (clean[i]?.length !== clean[0].length || noise[i]?.length !== clean[0].length) {
      throw new Error(`[VIP][MLWorker] Separated channel ${i} does not match ${clean[0].length} frames. Nothing was returned.`);
    }
  }
  const stft = getStftCounters();

  // Deferred VAD: copy clean channel 0 before the stems transfer detaches
  // it. When VAD is unavailable there is nothing to defer — the stems
  // message carries the same applied:false report it always did.
  const vadEntry = MANIFEST.vad || MANIFEST.vad_int8;
  const vadDeferredPcm = vadEntry && self.vipSileroVad ? clean[0].slice() : null;
  vadTrimReport = vadDeferredPcm
    ? { applied: false, deferred: true,
      reason: 'deferred: Silero VAD report follows in a vad-trim message', segments: [] }
    : { applied: false, reason: 'VAD unavailable', segments: [] };

  const transfers = [...clean, ...noise].map((a) => a.buffer);
  checkCancelled(requestId);
  self.postMessage(
    {
      type: 'stems',
      requestId,
      clean,
      noise,
      sampleRate,
      numberOfChannels: clean.length,
      numberOfFrames: clean[0].length,
      passthrough: false,
      pipelineMode,
      route,
      gtcrn: gtcrnReport,
      ina: inaReport,
      vadTrim: vadTrimReport,
      modelChain: actualChain,
      humRemoved,
      stftCounts: stft,
      appliedProcessingConfigRevision: entries.some((entry) => entry.strategy === 'spectral-mask')
        ? requestedProcessingRevision
        : null,
      ...actualBackendsFor(actualChain),
    },
    transfers,
  );
  if (vadDeferredPcm) scheduleDeferredVadTrim(vadDeferredPcm, sampleRate, requestId);
}

// ─── Message loop ────────────────────────────────────────────────────────────

/**
 * Requests this worker still holds (queued or running), by requestId.
 * @type {Map<unknown, { started: boolean, ackPending: boolean, promise: Promise<void> }>}
 */
const _requests = new Map();
/** Cap on remembered cancels for requests this worker does not hold. */
const MAX_ORPHAN_CANCELS = 64;

/** Run one request after every earlier one; a request cancelled while queued never starts. */
function enqueueRequest(msg, handler) {
  // A deferred VAD report is metadata only; it never delays a real job.
  preemptDeferredVadTrim();
  const id = msg.requestId;
  const entry = { started: false, ackPending: false, promise: null };
  const run = _processChain.then(() => {
    entry.started = true;
    checkCancelled(id);
    return handler(msg);
  }).finally(() => {
    // A deferred VAD report for this id may still be pending (or preempted);
    // its own finally owns clearing the cancel flag.
    if (_deferredVadRequestId !== id) _cancelledRequests.delete(id);
    if (_requests.get(id) === entry) _requests.delete(id);
  });
  entry.promise = run;
  if (id != null) _requests.set(id, entry);
  _processChain = run.catch(() => {});
  return run;
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  try {
    // Request-scoped cooperative cancellation. The active ONNX call cannot be
    // interrupted, but its next boundary exits without starting another batch.
    //
    // 'cancelled' means the request has stopped and the worker is free: hosts
    // treat it as the end of their recycle window. It is posted when a queued
    // request is dropped, when a running request reaches its next cancellation
    // point and unwinds, or at once for a request this worker no longer holds.
    // An inference call that never returns produces no ack, so the host's
    // grace timer terminates the worker instead of queuing behind it.
    if (msg.type === 'cancel') {
      const targetId = msg.requestId ?? ACTIVE_REQUEST_ID;
      if (targetId == null) return;
      const run = _requests.get(targetId);
      _cancelledRequests.add(targetId);
      if (!run) {
        // Finished, never received, or run outside the queue: remember a
        // bounded number of such ids so a direct run still stops.
        if (_cancelledRequests.size > MAX_ORPHAN_CANCELS) {
          for (const id of _cancelledRequests) {
            if (_cancelledRequests.size <= MAX_ORPHAN_CANCELS) break;
            if (!_requests.has(id)) _cancelledRequests.delete(id);
          }
        }
        self.postMessage({ type: 'cancelled', requestId: targetId });
        return;
      }
      if (!run.started) {
        self.postMessage({ type: 'cancelled', requestId: targetId });
        return;
      }
      if (!run.ackPending) {
        run.ackPending = true;
        run.promise.then(
          () => self.postMessage({ type: 'cancelled', requestId: targetId }),
          () => self.postMessage({ type: 'cancelled', requestId: targetId }),
        );
      }
      return;
    }

    if (msg.type === 'cache-response') {
      const pending = _cachePending.get(msg.requestId);
      if (!pending) return;
      _cachePending.delete(msg.requestId);
      if (!msg.ok) {
        pending.reject(new Error(msg.error || '[VIP][MLWorker] cache-response failed'));
        return;
      }
      pending.resolve(msg.buffer ?? null);
      return;
    }

    switch (msg.type) {
      case 'init': {
        MANIFEST = Object.create(null);
        for (const entry of msg.manifest || []) MANIFEST[entry.id] = entry;
        USE_DESKTOP_CACHE = Boolean(msg.useDesktopCache);
        // ML-01/ML-02 (LOCAL 2026-11-25): the host forwards the
        // authoritative disabled-preset list and canonical Standard config
        // (both derived from PresetCalibration — never hardcoded here).
        // The worker enforces them at the process boundary
        // (validateStandardBlock) and reports model state via attestation.
        _disabledPresets.clear();
        for (const name of msg.disabledPresets || []) {
          if (typeof name === 'string' && name) _disabledPresets.add(name);
        }
        _standardConfig = msg.standardConfig && typeof msg.standardConfig.version === 'number'
          ? { version: msg.standardConfig.version, values: { ...(msg.standardConfig.values || {}) } }
          : null;
        // Capability table: shipped models start 'pending' (not yet loaded);
        // explicitly unshipped entries are 'unavailable' with the reason.
        for (const [id, entry] of Object.entries(MANIFEST)) {
          if (entry.shipped === false) {
            MODEL_CAPABILITIES[id] = { id, state: 'unavailable', reason: 'NOT_SHIPPED: model is not shipped', sha256: entry.sha256 || null, provider: null, selfTest: null };
          } else {
            MODEL_CAPABILITIES[id] = { id, state: 'pending', reason: null, sha256: entry.sha256 || null, provider: null, selfTest: null };
          }
        }
        if (typeof ort !== 'undefined' && ort.env?.wasm) {
          // Absolute /lib/ works for browser + Capacitor https origin + Electron vip://.
          ort.env.wasm.wasmPaths = '/lib/';
          const cores = self.navigator?.hardwareConcurrency || 4;
          const mobile = isConstrainedDevice();
          // Threaded WASM needs SharedArrayBuffer + crossOriginIsolated.
          // Android WebView often lacks SAB even when MainActivity injects COOP/COEP —
          // force single-thread so ORT does not crash on worker boot.
          const sabOk = typeof SharedArrayBuffer !== 'undefined'
            && typeof Atomics !== 'undefined'
            && self.crossOriginIsolated !== false;
          if (!sabOk) {
            ort.env.wasm.numThreads = 1;
          } else if (mobile) {
            ort.env.wasm.numThreads = Math.min(2, Math.max(1, cores));
          } else {
            ort.env.wasm.numThreads = Math.min(8, Math.max(1, cores - 1));
          }
        }
        const runtimePresent = typeof ort !== 'undefined' && typeof ort.InferenceSession?.create === 'function';
        if (!runtimePresent) {
          self.postMessage({
            type: 'error',
            code: 'PROVIDER_INIT_FAILED',
            runtimePresent: false,
            providerVerified: false,
            backend: null,
            gpuCandidate: false,
            message: 'ONNX Runtime did not initialize in the worker. /lib/ort.min.js did not provide InferenceSession. Stem separation cannot run until the local WASM runtime loads.',
          });
          break;
        }
        await resolveBackend();
        // Adapter success is not a compiled provider. Report WASM as the
        // unverified runtime until InferenceSession.create records one.
        self.postMessage({
          type: 'ready',
          backend: 'wasm',
          gpuCandidate: BACKEND === 'webgpu',
          providerVerified: false,
          sessionCreated: false,
          reason: 'session-not-created',
          detail: 'Execution provider is not verified. A GPU adapter is only a candidate until InferenceSession.create succeeds.',
        });
        // ML-02: initial attestation — all shipped models 'pending', so
        // the browser must not treat any model as ready before its
        // self-test verdict arrives.
        emitAttestation();
        break;
      }
      case 'self-test': {
        const entry = MANIFEST[msg.modelId];
        if (!entry) {
          self.postMessage({ type: 'self-test-result', requestId: msg.requestId, modelId: msg.modelId, passed: false, reason: `Unknown model '${msg.modelId}'. Did 'init' run?` });
          break;
        }
        try {
          const verdict = await runSelfTestForModel(entry, { force: msg.force === true });
          self.postMessage({
            type: 'self-test-result',
            requestId: msg.requestId,
            modelId: msg.modelId,
            state: MODEL_CAPABILITIES[msg.modelId]?.state || null,
            ...verdict,
          });
        } catch (err) {
          self.postMessage({ type: 'self-test-result', requestId: msg.requestId, modelId: msg.modelId, passed: false, reason: String(err?.message || err) });
        }
        break;
      }
      case 'counters': {
        self.postMessage({ type: 'counters', requestId: msg.requestId, ...getInferenceCounters() });
        break;
      }
      case 'reset-counters': {
        resetInferenceCounters();
        self.postMessage({ type: 'counters', requestId: msg.requestId, ...getInferenceCounters(), reset: true });
        break;
      }
      case 'attestation': {
        emitAttestation();
        break;
      }
      case 'process': {
        await enqueueRequest(msg, processRequest);
        break;
      }
      case 'warmup':
        // Non-blocking — process messages must not queue behind a long compile.
        void warmupModels(msg.modelIds).catch((err) => {
          console.warn('[VIP][MLWorker] Warmup failed:', err?.message || err);
        });
        break;
      case 'prefetch':
        // Bytes only (no session compile) — phone intent path. Non-blocking.
        void prefetchModelBytes(msg.modelIds).catch((err) => {
          console.warn('[VIP][MLWorker] Prefetch failed:', err?.message || err);
        });
        break;
      case 'vad': {
        await enqueueRequest(msg, runVadRequest);
        break;
      }
      case 'universal_separate': {
        await enqueueRequest(msg, runUniversalSeparate);
        break;
      }
      default:
        self.postMessage({ type: 'error', message: `Unknown message type '${msg.type}'` });
    }
  } catch (err) {
    if (err?.code === 'VIP_CANCELLED' || err?.name === 'AbortError') return;
    self.postMessage({
      type: 'error',
      requestId: msg.requestId,
      // Carry the code (e.g. VIP_TIMEOUT) so hosts can recycle a worker
      // whose hung run was abandoned instead of retrying into it.
      code: err?.code || null,
      message: err?.message || String(err),
    });
  }
};
