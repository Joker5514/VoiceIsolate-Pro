/**
 * VoiceIsolate Pro — Shared offline stem separation (Layer 3)
 *
 * Single MLWorker lifecycle used by Landing and Engineer Mode so both surfaces
 * run the same model chains (Demucs → denoise, etc.).
 */
'use strict';

import { describeTransferredChannels } from '../core/DecodedAudio.js';
import { traceIngest } from '../core/ingestion-debug.js';
import { DEFAULT_ML_MODEL_IDS } from '../core/ml-defaults.js';
import { MODEL_MANIFEST } from '../core/ModelManifest.js';
import { resolveStemDefaultConfig } from '../core/PresetCalibration.js';
import { applyPhoneHeadCapSwitch, phoneHeadCacheSuffix } from './PhoneHeadCapSwitch.js';
import { analyzeHybridRoute } from '../core/HybridRoute.js';
import { createMLWorker, initMLWorker } from './MLWorkerHost.js';
import { clearStemCache, getCachedStems, setCachedStemsAsync, stemCacheKeyAsync } from './MLStemCache.js';
import { copyChannelsToAudioBuffer, copyFloat32Channel, createYieldBudget } from './ui-yield.js';

let _worker = null;
let _ready = null;
let _rejectReady = null;
let _seq = 0;
let _activeRequestId = null;
let _activeCancel = null;
let _activeReject = null;
/** @type {Set<string>} */
const _warmedModels = new Set();
/** Models whose bytes were requested via prefetchModels (dedup, per worker). */
const _prefetchedModels = new Set();
/** @type {Array<{ resolve: Function, reject: Function, timer: *, ids: string[] }>} */
let _warmupWaiters = [];
let _warmupHookedWorker = null;
let _warmupListeners = null;
/** Cleanup for the one deferred vad-trim watcher (see watchDeferredVadTrim). */
let _pendingVadTrimCleanup = null;

const WARMUP_TIMEOUT_MS = 120000;
/**
 * Base cap for a single separation job. It is NOT a fixed kill timer:
 * real progress (stage/progress events) extends the deadline, and the
 * hard cap scales with audio duration — a healthy long file on a slow
 * phone used to be killed at exactly 180 s mid-progress. Heartbeats
 * alone never extend the cap (see heartbeat credit below).
 */
export const PROCESS_TIMEOUT_MS = 180000;
/** Hard cap ceiling, however long the file / however steady progress is. */
export const PROCESS_TIMEOUT_MAX_MS = 45 * 60 * 1000;
/** If the worker stops posting progress for this long, treat as stall and fail fast. */
const PROGRESS_STALL_MS = 45000;
/**
 * Load heartbeats prove liveness, not progress: credit them against the
 * stall watchdog only within this window of the last real progress
 * (landing parity, MODEL_LOAD_MAX_MS). Unlimited credit let a hung
 * first inference mask the 45 s watchdog indefinitely.
 */
export const HEARTBEAT_CREDIT_MS = 180000;

/**
 * Hard process cap for `durationSec` of audio: at least the base cap,
 * scaled at 3 s of wall time per audio second (slow WASM + GTCRN
 * cascade on a phone), ceiling PROCESS_TIMEOUT_MAX_MS.
 * @param {number} durationSec
 * @returns {number} ms
 */
export function processTimeoutMs(durationSec) {
  const scaled = Number.isFinite(durationSec) && durationSec > 0
    ? Math.ceil(durationSec * 3000)
    : 0;
  return Math.min(PROCESS_TIMEOUT_MAX_MS, Math.max(PROCESS_TIMEOUT_MS, scaled));
}

function createAbortError() {
  return typeof DOMException !== 'undefined'
    ? new DOMException('Processing cancelled', 'AbortError')
    : Object.assign(new Error('Processing cancelled'), { name: 'AbortError' });
}

function rejectWarmupWaiters(error) {
  const pending = _warmupWaiters.splice(0);
  for (const waiter of pending) {
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }
}

/**
 * Deferred Silero VAD report (speed lane 7): the worker posts stems first
 * with vadTrim { deferred: true } and the real report afterwards as
 * { type: 'vad-trim', requestId, vadTrim }. Watch for it without holding
 * the separation promise open: on arrival, `out.vadTrim` is replaced with
 * the report and options.onVadTrim(report, out) fires. A newer separation
 * or a worker recycle supersedes the watcher (the placeholder stays, and
 * onVadTrim never fires for a stale request). The timeout only bounds the
 * listener's lifetime if the worker dies without recycling through here;
 * VAD runs 31.25 session calls per audio second, so even a 15-minute file
 * reports well inside it.
 */
/**
 * Jobs at or above this audio duration trigger a post-job worker recycle
 * once idle (and after any deferred VAD trim settles) so grown WASM linear
 * memory is returned to the browser.
 */
export const LONG_JOB_RECYCLE_SEC = 120;

const VAD_TRIM_WATCH_TIMEOUT_MS = 15 * 60 * 1000;
function watchDeferredVadTrim(worker, requestId, out, onVadTrim, onSettled) {
  if (_pendingVadTrimCleanup) _pendingVadTrimCleanup();
  let timer = null;
  const cleanup = () => {
    if (timer != null) clearTimeout(timer);
    worker.removeEventListener('message', onMsg);
    if (_pendingVadTrimCleanup === cleanup) _pendingVadTrimCleanup = null;
  };
  const onMsg = (ev) => {
    const m = ev?.data;
    if (!m || m.type !== 'vad-trim' || m.requestId !== requestId) return;
    cleanup();
    out.vadTrim = m.vadTrim || null;
    try { onVadTrim?.(out.vadTrim, out); } catch { /* consumer callbacks must not break the host */ }
    try { onSettled?.(); } catch { /* ignore */ }
  };
  timer = setTimeout(() => {
    cleanup();
    try { onSettled?.(); } catch { /* ignore */ }
  }, VAD_TRIM_WATCH_TIMEOUT_MS);
  if (typeof timer?.unref === 'function') timer.unref();
  _pendingVadTrimCleanup = cleanup;
  worker.addEventListener('message', onMsg);
}

function recycleIdleWorker(worker, reason) {
  if (!worker || _worker !== worker || _activeRequestId != null) return;
  recycleWorker(worker, new Error(reason));
}

function recycleWorker(worker, error) {
  if (worker && _worker !== worker) return;
  if (_pendingVadTrimCleanup) _pendingVadTrimCleanup();
  const resetError = error || new Error('[VIP][StemSeparation] MLWorker reset');
  const rejectActive = _activeReject;
  _activeReject = null;
  const rejectReady = _rejectReady;
  _rejectReady = null;
  if (typeof rejectReady === 'function') {
    try { rejectReady(resetError); } catch { /* init already settled */ }
  }
  if (typeof rejectActive === 'function') {
    try { rejectActive(resetError); } catch { /* active request already settled */ }
  }
  if (_worker) {
    if (_warmupHookedWorker === _worker && _warmupListeners) {
      _worker.removeEventListener('message', _warmupListeners.message);
      _worker.removeEventListener('error', _warmupListeners.error);
      _worker.removeEventListener('messageerror', _warmupListeners.messageerror);
    }
    try { _worker.terminate(); } catch { /* worker already stopped */ }
    _worker = null;
  }
  _ready = null;
  _activeRequestId = null;
  _activeCancel = null;
  _warmupHookedWorker = null;
  _warmupListeners = null;
  _warmedModels.clear();
  _prefetchedModels.clear();
  rejectWarmupWaiters(resetError);
}

function getWorker() {
  if (_worker) return _worker;
  _worker = createMLWorker();
  return _worker;
}

function hookWarmupListener(w) {
  if (_warmupHookedWorker === w) return;
  const onMessage = (ev) => {
    const msg = ev.data || {};
    if (msg.type !== 'warmed') return;
    for (const id of msg.modelIds || []) _warmedModels.add(id);
    const pending = _warmupWaiters.splice(0);
    for (const waiter of pending) {
      const stillMissing = waiter.ids.filter((id) => !_warmedModels.has(id));
      if (stillMissing.length === 0) {
        clearTimeout(waiter.timer);
        waiter.resolve({ ...msg, modelIds: waiter.ids });
      }
      else _warmupWaiters.push(waiter);
    }
  };
  const onError = (ev) => {
    recycleWorker(w, new Error(ev?.message || '[VIP][StemSeparation] MLWorker error'));
  };
  const onMessageError = () => {
    recycleWorker(w, new Error('[VIP][StemSeparation] worker message deserialize failed'));
  };
  _warmupHookedWorker = w;
  _warmupListeners = { message: onMessage, error: onError, messageerror: onMessageError };
  w.addEventListener('message', onMessage);
  w.addEventListener('error', onError);
  w.addEventListener('messageerror', onMessageError);
}

function ensureReady() {
  if (_ready) return _ready;
  const w = getWorker();
  hookWarmupListener(w);
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  _ready = readyPromise;

  let settled = false;
  let timer = null;
  // Reset/recycle during init must reject waiters, not abandon them until
  // the 30 s init timeout. fail() sets `settled` before recycling, so this
  // only fires for an external reset.
  _rejectReady = (error) => {
    if (settled) return;
    settled = true;
    cleanup();
    rejectReady(error);
  };
  const cleanup = () => {
    clearTimeout(timer);
    w.removeEventListener('message', onMsg);
    w.removeEventListener('error', onErr);
    w.removeEventListener('messageerror', onMessageError);
  };
  const succeed = (backend) => {
    if (settled) return;
    settled = true;
    _rejectReady = null;
    cleanup();
    resolveReady(backend);
  };
  const fail = (error) => {
    if (settled) return;
    settled = true;
    _rejectReady = null;
    cleanup();
    recycleWorker(w, error);
    rejectReady(error);
  };
  const onMsg = (ev) => {
    const msg = ev?.data;
    if (!msg || typeof msg !== 'object') {
      fail(new Error('[VIP][StemSeparation] Malformed MLWorker init message'));
      return;
    }
    if (msg.type === 'ready') {
      // Lazy by default: worker init alone must not download/compile any
      // model. Callers that know the needed chain ask explicitly —
      // warmupModels (compile, desktop/intent) or prefetchModels (bytes
      // only, phone intent) — and separateStems compiles on demand.
      // The old auto-warmup here also defeated the mobile no-compile rule:
      // any ensureReady() (even a byte-prefetch) compiled the default chain.
      succeed(msg.backend || 'wasm');
    } else if (msg.type === 'error') {
      fail(new Error(msg.message || 'MLWorker init failed'));
    }
  };
  const onErr = (e) => fail(new Error(e?.message || 'MLWorker error'));
  const onMessageError = () => fail(new Error(
    '[VIP][StemSeparation] worker init message could not be deserialized',
  ));

  timer = setTimeout(() => {
    fail(new Error('[VIP][StemSeparation] MLWorker init timeout'));
  }, 30000);
  w.addEventListener('message', onMsg);
  w.addEventListener('error', onErr);
  w.addEventListener('messageerror', onMessageError);
  try {
    initMLWorker(w);
  } catch (error) {
    fail(error);
  }
  return readyPromise;
}

/** UI progress callbacks must never strand or abort a separation job. */
function safeOnProgress(options, event) {
  try { options?.onProgress?.(event); } catch { /* render callback failed */ }
}

/**
 * Only chains a caller explicitly selected may be warmed/prefetched.
 * HTD (strategy 'htd11k', opt-in) and ASR are deliberately absent: they
 * load only on their own explicit opt-in path, never on intent preload.
 */
function validateWarmableIds(modelIds) {
  const ids = (Array.isArray(modelIds) ? modelIds : []).filter((id) => typeof id === 'string' && id);
  const invalid = ids.filter((id) => !MODEL_MANIFEST[id]
    || !['spectral-mask', 'waveform', 'vad', 'universal-query', 'deepfilternet', 'gtcrn', 'ina-segmenter'].includes(MODEL_MANIFEST[id].strategy));
  if (invalid.length) {
    throw new Error(`[VIP][StemSeparation] Unknown or unsupported model ID(s): ${invalid.join(', ')}`);
  }
  return ids;
}

/**
 * Byte-prefetch only (download + SHA-256 verify + model-cache persist, no
 * ONNX session compile). Phone-browser intent path: file accepted, so the
 * default chain's bytes leave the Process critical path while compile —
 * the freeze/memory risk on mobile — still waits for Process.
 * Fire-and-forget after the post; deduped per worker lifetime. A failed
 * prefetch is non-fatal: Process fetches/verifies exactly as before.
 */
export async function prefetchModels(modelIds = DEFAULT_ML_MODEL_IDS) {
  const ids = validateWarmableIds(modelIds);
  const missing = ids.filter((id) => !_prefetchedModels.has(id) && !_warmedModels.has(id));
  if (missing.length === 0) return { modelIds: ids, prefetched: [] };
  await ensureReady();
  // Re-check after init: a concurrent warmup may have covered these.
  const stillMissing = missing.filter((id) => !_prefetchedModels.has(id) && !_warmedModels.has(id));
  if (stillMissing.length === 0) return { modelIds: ids, prefetched: [] };
  for (const id of stillMissing) _prefetchedModels.add(id);
  const w = getWorker();
  try {
    w.postMessage({ type: 'prefetch', modelIds: stillMissing });
  } catch (error) {
    recycleWorker(w, error);
    throw error;
  }
  return { modelIds: ids, prefetched: stillMissing };
}

/** Prefetch + compile ONNX sessions while the user decodes a file. */
export async function warmupModels(modelIds = DEFAULT_ML_MODEL_IDS) {
  const ids = validateWarmableIds(modelIds);
  await ensureReady();
  const missing = ids.filter((id) => !_warmedModels.has(id));
  if (missing.length === 0) return { modelIds: ids };

  const w = getWorker();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = _warmupWaiters.findIndex((x) => x.resolve === resolve);
      if (idx >= 0) _warmupWaiters.splice(idx, 1);
      reject(new Error('[VIP][StemSeparation] ML warmup timeout'));
    }, WARMUP_TIMEOUT_MS);
    _warmupWaiters.push({ resolve, reject, timer, ids: missing });
    try {
      w.postMessage({ type: 'warmup', modelIds: missing });
    } catch (error) {
      recycleWorker(w, error);
    }
  });
}

/** Channel copier that yields on a time budget for long stems. */
function budgetedChannelCopy(signal = null) {
  const budget = createYieldBudget();
  const yieldBudget = async () => {
    await budget();
    if (signal?.aborted) throw createAbortError();
  };
  return (src) => copyFloat32Channel(src, { yieldBudget });
}

export async function separateStems(channelData, sampleRate, options = {}) {
  const modelIds = options.modelIds?.length
    ? options.modelIds
    : options.modelId
      ? [options.modelId]
      : [...DEFAULT_ML_MODEL_IDS];
  // DSP-01 (LOCAL 2026-11-25): the default-config rule lives in
  // PresetCalibration.resolveStemDefaultConfig (same code the tests prove).
  const processingConfig = applyPhoneHeadCapSwitch(
    resolveStemDefaultConfig(modelIds, options.processingConfig),
  );
  const processingRevision = typeof processingConfig?.revision === 'string'
    ? processingConfig.revision
    : '';
  // Hybrid routing: analyze the file, choose HTD (stereo music, opt-in) vs
  // safe BSRNN/DSP (mono/camera/noisy speech). Route joins the cache key so
  // lanes never serve each other's stems.
  const route = analyzeHybridRoute(channelData, sampleRate,
    { mode: options.routeMode, gtcrnOptIn: options.gtcrnOptIn, gtcrn: options.gtcrn, htdOptIn: options.htdOptIn });
  const routeRevision = `${processingRevision}|route:${route.effectiveLane}:${route.mode}`
    + `|gtcrn:${route.gtcrnEnabled ? 'v1:b4718df6228e:mix1:hf-residual' : 'off'}`
    + `|htd:${route.effectiveLane === 'htd11k' ? '9e679e5b752f111c:overlap0' : 'off'}`
    + phoneHeadCacheSuffix();
  safeOnProgress(options, { type: 'stage', stage: 'route', percent: 2,
    label: route.effectiveLane === 'htd11k' ? 'Music lane (HTD_11k if available)…'
      : `Speech/Noise lane (BSRNN${route.gtcrnEnabled ? ' + GTCRN cascade' : ''}) — ${route.reason}` });
  // Engineer spectral controls alter the reconstructed stems, so the result
  // cache must be keyed by their Process-time snapshot. Slider drags do not
  // reach this path; the key changes only when the user presses Process.
  // Chunk windows must not be hashed or retained: each one is a slice of a
  // recording that may not fit in memory, and the cache holds full stems.
  let cacheKey = null;
  let cached = null;
  if (!options.skipCache) {
    cacheKey = await stemCacheKeyAsync(
      channelData,
      sampleRate,
      modelIds,
      options.sourceName,
      routeRevision,
      { signal: options.signal || null },
    );
    cached = getCachedStems(cacheKey);
  }
  if (cached) {
    safeOnProgress(options, { type: 'stage', stage: 'separate', percent: 100, label: 'Using cached stems…' });
    const copyChannel = budgetedChannelCopy(options.signal || null);
    const clean = [];
    for (const c of cached.clean) clean.push(await copyChannel(c));
    const noise = [];
    for (const c of cached.noise) noise.push(await copyChannel(c));
    if (options.signal?.aborted) throw createAbortError();
    return {
      clean,
      noise,
      sampleRate: cached.sampleRate,
      numberOfChannels: clean.length,
      numberOfFrames: clean[0]?.length || 0,
      passthrough: cached.passthrough,
      fromCache: true,
      appliedProcessingConfigRevision: processingRevision || null,
      route,
    };
  }

  const signal = options.signal || null;
  if (signal?.aborted) {
    throw createAbortError();
  }

  await ensureReady();
  if (signal?.aborted) throw createAbortError();
  const w = getWorker();
  const requestId = ++_seq;
  const { onProgress } = options;
  // transferOwned: channel buffers are exclusive copies the worker may detach.
  // Engineer mid-channel plan always allocates owned arrays — skip a second memcpy.
  let copies;
  if (options.transferOwned) {
    copies = channelData.map((ch) => (ch instanceof Float32Array ? ch : new Float32Array(ch)));
  } else {
    const yieldBudget = createYieldBudget();
    copies = [];
    for (let ch = 0; ch < channelData.length; ch++) {
      copies.push(await copyFloat32Channel(channelData[ch], { yieldBudget }));
      if (signal?.aborted) throw createAbortError();
    }
  }
  const transferred = describeTransferredChannels(copies, sampleRate);
  traceIngest('ingest.worker.transfer', {
    sampleRate: transferred.sampleRate,
    channels: transferred.numberOfChannels,
    frames: transferred.numberOfFrames,
    decodedPcmBytes: transferred.numberOfChannels * transferred.numberOfFrames * 4,
    strategy: 'full',
  });
  const msg = {
    type: 'process',
    requestId,
    channelData: copies,
    sampleRate: transferred.sampleRate,
    numberOfChannels: transferred.numberOfChannels,
    numberOfFrames: transferred.numberOfFrames,
    modelIds,
    // DSP-01: the resolved config (explicit, or the Standard default for
    // the single-bsrnn chain) — never the raw option, which may be absent.
    processingConfig: processingConfig || null,
    route,
  };

  return new Promise((resolve, reject) => {
    _activeRequestId = requestId;
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    let lastRealProgressAt = startedAt;
    let settled = false;
    let cancelPosted = false;
    let cancelGraceTimer = null;
    // Progress-extended, duration-scaled cap: the deadline is
    // lastRealProgress + PROCESS_TIMEOUT_MS, bounded by the hard cap for
    // this file's duration. Healthy progress keeps a long job alive;
    // heartbeats alone do not move lastRealProgressAt, so they cannot
    // extend the cap. The 45 s stall watchdog below remains the
    // fail-fast for a silent worker.
    const hardCapMs = processTimeoutMs(
      transferred.numberOfFrames / Math.max(1, transferred.sampleRate),
    );
    let timer = null;
    const armDeadline = () => {
      if (timer != null) clearTimeout(timer);
      const deadline = Math.min(
        startedAt + hardCapMs,
        lastRealProgressAt + PROCESS_TIMEOUT_MS,
      );
      timer = setTimeout(() => {
        finish(() => {
          resetStemSeparation();
          reject(new Error('[VIP][StemSeparation] processing timeout'));
        });
      }, Math.max(0, deadline - Date.now()));
    };
    armDeadline();
    // Fail fast when the worker goes silent mid-job (common "stuck at ~55%" UX).
    const stallWatch = setInterval(() => {
      if (Date.now() - lastProgressAt < PROGRESS_STALL_MS) return;
      finish(() => {
        resetStemSeparation();
        reject(new Error('[VIP][StemSeparation] processing stalled (no progress)'));
      });
    }, 5000);
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const abortError = createAbortError;
    const postCancel = () => {
      if (cancelPosted || settled) return;
      cancelPosted = true;
      try {
        w.postMessage({ type: 'cancel', requestId });
      } catch { /* worker may already be gone */ }
    };
    const onAbort = () => {
      postCancel();
      // Do not wait forever for a cancelled ack — settle cleanly if silent.
      if (cancelGraceTimer != null) return;
      cancelGraceTimer = setTimeout(() => {
        cancelGraceTimer = null;
        if (settled) return;
        finish(() => {
          resetStemSeparation();
          reject(abortError());
        });
      }, 1500);
    };
    const onMsg = (ev) => {
      const m = ev?.data;
      // Ignore stale messages from a prior/cancelled requestId.
      if (!m || typeof m !== 'object' || m.requestId !== requestId) return;
      if (m.type === 'progress' || m.type === 'stage') {
        lastProgressAt = lastRealProgressAt = Date.now();
        armDeadline();
        try { onProgress?.(m); } catch { /* UI callbacks must not strand worker settlement */ }
      } else if (m.type === 'heartbeat') {
        // Long model fetch/compile: alive, but no progress to report.
        // Credit only within HEARTBEAT_CREDIT_MS of real progress, so a
        // hung inference emitting load heartbeats cannot mask the 45 s
        // stall watchdog forever (landing parity).
        if (Date.now() - lastRealProgressAt < HEARTBEAT_CREDIT_MS) {
          lastProgressAt = Date.now();
        }
      } else if (m.type === 'stems') {
        // Late stems after user cancel must not become a false "complete" output.
        if (signal?.aborted || cancelPosted) {
          finish(() => reject(abortError()));
          return;
        }
        finish(() => {
          let described;
          try {
            described = describeTransferredChannels(m.clean, m.sampleRate, {
              numberOfChannels: m.numberOfChannels,
              numberOfFrames: m.numberOfFrames,
            });
            if (m.noise) {
              describeTransferredChannels(m.noise, m.sampleRate, {
                numberOfChannels: described.numberOfChannels,
                numberOfFrames: described.numberOfFrames,
              });
            }
          } catch (error) {
            reject(error);
            return;
          }
          const out = {
            clean: m.clean,
            noise: m.noise,
            sampleRate: described.sampleRate,
            numberOfChannels: described.numberOfChannels,
            numberOfFrames: described.numberOfFrames,
            passthrough: Boolean(m.passthrough),
            pipelineMode: m.pipelineMode || null,
            backend: m.backend || null,
            preferredBackend: m.preferredBackend || null,
            sessionBackends: m.sessionBackends || null,
            appliedProcessingConfigRevision: m.appliedProcessingConfigRevision || null,
            route: m.route || route,
            gtcrn: m.gtcrn || null, ina: m.ina || null, vadTrim: m.vadTrim || null,
            modelChain: m.modelChain || modelIds,
          };
          const durationSec = described.numberOfFrames / Math.max(1, described.sampleRate);
          const shouldRecycleLongJob = durationSec >= LONG_JOB_RECYCLE_SEC;
          const maybeRecycleAfterLongJob = () => {
            if (shouldRecycleLongJob) {
              recycleIdleWorker(w, '[VIP][StemSeparation] post-long-job worker recycle');
            }
          };
          // Deferred VAD report arrives after stems; deliver it via
          // out.vadTrim + options.onVadTrim without delaying resolve.
          if (m.vadTrim?.deferred) {
            watchDeferredVadTrim(w, requestId, out, options.onVadTrim, maybeRecycleAfterLongJob);
          }
          // Fallback stems must never be cached under the attempted-lane key.
          const fallbackNoCache = (route.gtcrnEnabled && m.gtcrn && !m.gtcrn.applied)
            || (route.effectiveLane === 'htd11k' && out.route.effectiveLane !== 'htd11k');
          const finishResolve = () => {
            resolve(out);
            if (!m.vadTrim?.deferred) maybeRecycleAfterLongJob();
          };
          if (out.passthrough || options.skipCache || fallbackNoCache) {
            finishResolve();
            return;
          }
          // Cache an independent copy before handing the arrays to the caller
          // (who may mutate or transfer them). Copied cooperatively: a 15-min
          // stem pair is ~350 MB and one synchronous copy froze the tab.
          // Cancel during the copy settles at the next slice, as AbortError.
          setCachedStemsAsync(cacheKey, out, budgetedChannelCopy(signal))
            .then(() => (signal?.aborted ? reject(abortError()) : finishResolve()), (err) => {
              if (signal?.aborted || err?.name === 'AbortError') {
                reject(abortError());
                return;
              }
              console.warn('[VIP][StemSeparation] stem cache store failed:', err?.message || err);
              finishResolve();
            });
        });
      } else if (m.type === 'cancelled') {
        finish(() => {
          // Reclaim grown WASM linear memory and guarantee no abandoned
          // in-flight inference can overlap a subsequent retry.
          const err = abortError();
          recycleWorker(w, err);
          reject(err);
        });
      } else if (m.type === 'error') {
        const error = new Error(m.message || 'Separation failed');
        if (m.code) error.code = m.code;
        finish(() => {
          // A worker timeout means a hung run was abandoned inside that
          // worker; recycle it so a retry starts clean instead of
          // queueing behind — or running concurrently with — the hung
          // run on the same WASM session (ProcessingOrchestrator parity).
          if (m.code === 'VIP_TIMEOUT') recycleWorker(w, error);
          reject(error);
        });
      }
    };
    const onErr = (e) => {
      const error = new Error(e?.message || 'MLWorker error');
      finish(() => {
        recycleWorker(w, error);
        reject(error);
      });
    };
    const onMessageError = (e) => {
      const error = new Error(
        e?.message || '[VIP][StemSeparation] worker messageerror (deserialize failed)',
      );
      finish(() => {
        recycleWorker(w, error);
        reject(error);
      });
    };
    const cleanup = () => {
      clearTimeout(timer);
      clearInterval(stallWatch);
      if (cancelGraceTimer != null) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = null;
      }
      w.removeEventListener('message', onMsg);
      w.removeEventListener('error', onErr);
      w.removeEventListener('messageerror', onMessageError);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      if (_activeRequestId === requestId) {
        _activeRequestId = null;
        _activeCancel = null;
        _activeReject = null;
      }
    };
    _activeCancel = onAbort;
    _activeReject = (error) => finish(() => reject(error));
    w.addEventListener('message', onMsg);
    w.addEventListener('error', onErr);
    w.addEventListener('messageerror', onMessageError);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      w.postMessage(msg, copies.map((c) => c.buffer));
    } catch (error) {
      finish(() => {
        recycleWorker(w, error);
        reject(error);
      });
    }
  });
}

/** Ask the active ML job to cancel (terminal `cancelled` or host AbortError). */
export function cancelStemSeparation(requestId = _activeRequestId) {
  if (typeof _activeCancel === 'function'
    && (requestId == null || requestId === _activeRequestId)) {
    _activeCancel();
    return true;
  }
  if (!_worker || requestId == null) return false;
  try {
    _worker.postMessage({ type: 'cancel', requestId });
    return true;
  } catch {
    return false;
  }
}

/** Build an AudioBuffer from separated mono/stereo clean stem. */
export function stemsToAudioBuffer(ctx, clean, sampleRate) {
  const nCh = clean.length;
  const len = clean[0].length;
  const buf = ctx.createBuffer(nCh, len, sampleRate);
  for (let ch = 0; ch < nCh; ch++) buf.copyToChannel(clean[ch], ch);
  return buf;
}

/**
 * {@link stemsToAudioBuffer} with budgeted yields, for main-thread callers
 * holding long stems. Same bytes; the copy never runs as one blocking task.
 * @param {BaseAudioContext} ctx
 * @param {Float32Array[]} clean
 * @param {number} sampleRate
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<AudioBuffer>}
 */
export async function stemsToAudioBufferAsync(ctx, clean, sampleRate, opts = {}) {
  const buf = ctx.createBuffer(clean.length, clean[0].length, sampleRate);
  return copyChannelsToAudioBuffer(buf, clean, opts);
}

/**
 * Recycle the ML worker after stall/timeout.
 * Does NOT clear MLStemCache — successful stem results must survive worker death
 * so reprocess can hit cache instead of re-burning ONNX.
 */
export function resetStemSeparation() {
  recycleWorker(_worker, new Error('[VIP][StemSeparation] MLWorker reset'));
  // Intentionally keep in-memory stem cache across worker recycle (audit P-03).
}

export { clearStemCache };

export default {
  ensureReady,
  warmupModels,
  prefetchModels,
  separateStems,
  stemsToAudioBuffer,
  stemsToAudioBufferAsync,
  resetStemSeparation,
  cancelStemSeparation,
  clearStemCache,
  processTimeoutMs,
};
