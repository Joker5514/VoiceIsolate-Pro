'use strict';
/**
 * Htd11kModelLoader.js — lazy same-origin HTD_11k model loading with
 * SHA-256 pin verification (WebCrypto), download progress, verified-byte
 * cache, WebGPU->WASM session creation, and honest BSRNN fallback.
 *
 * Policy (docs/guides/MODEL_DELIVERY.md + CSP in vercel.json):
 * - Same-origin ONLY: url must be a path under /app/models/. No Hugging Face,
 *   no GitHub, no blob host at runtime — CSP connect-src is 'self' + blob
 *   hosts, and the delivery doc forbids browser fallback URLs and Blob
 *   rewrites for /app/models/*. How the bytes get to that same-origin path
 *   (vendored file vs release-asset rewrite) is a deploy decision; see
 *   DELIVERY_DECISION.md. This loader does not care and must not be taught to.
 * - Fail closed: exact size + SHA-256 verified on cached AND fetched bytes,
 *   and again on the exact buffer handed to InferenceSession.create
 *   (MLWorker ML-01 TOCTOU rule). Unpinned/mismatched bytes never run.
 * - Lazy: nothing here runs at import/boot. First explicit Music-lane
 *   Process (opt-in already checked by HybridRoute + rechecked by caller)
 *   triggers the 26.0 MB download; progress is reported per chunk read.
 * - Honest fallback: every failure path returns/throws with a named reason;
 *   runHtd11kOrFallback() hands that reason to the BSRNN fallback and the
 *   result is labelled lane:'bsrnn' — never a silent substitution.
 */
import { HTD11K_CORE, separateHtd11k } from './Htd11kWorkerCore.js';

export function assertSameOriginModelUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('/app/models/')
      || url.includes('://') || url.includes('..') || url.includes('\\')) {
    throw new Error(`[HTD11K] refusing non-same-origin model URL: ${String(url).slice(0, 80)}`);
  }
  return url;
}

export async function sha256Hex(bytes, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.subtle?.digest) {
    throw new Error('[HTD11K] WebCrypto unavailable; refusing unverified model bytes');
  }
  const digest = await cryptoImpl.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Verify exact size + pin. Throws (fail closed) on any mismatch. */
export async function verifyHtd11kBytes(bytes, opts = {}) {
  const sizeBytes = 'sizeBytes' in opts ? opts.sizeBytes : HTD11K_CORE.sizeBytes;
  const sha256 = 'sha256' in opts ? opts.sha256 : HTD11K_CORE.sha256; // explicit null = unpinned = refuse
  if (!/^[0-9a-f]{64}$/.test(sha256 || '')) {
    throw new Error('[HTD11K] no valid SHA-256 pin; refusing to load unpinned model');
  }
  const buf = bytes instanceof ArrayBuffer ? bytes : bytes?.buffer?.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (!buf || buf.byteLength !== sizeBytes) {
    throw new Error(`[HTD11K] size mismatch: expected ${sizeBytes}, got ${buf?.byteLength ?? 0}`);
  }
  const actual = await sha256Hex(buf, opts.cryptoImpl);
  if (actual !== sha256) {
    throw new Error(`[HTD11K] SHA-256 mismatch: expected ${sha256}, got ${actual}. Refusing to load.`);
  }
  return buf;
}

/**
 * Load verified model bytes: cache first (re-verified), else streamed
 * same-origin fetch with progress, verified, then cached (verified only).
 * @param {object} [opts]
 * @param {{get(key):Promise<any>, put(key,bytes):Promise<any>}} [opts.cache]
 *        IndexedDB adapter in worker (vip-model-cache, key below); optional.
 * @param {(info:{loaded:number,total:number,fraction:number,source:string})=>void} [opts.onProgress]
 * @param {typeof fetch} [opts.fetchImpl]
 * @returns {Promise<{bytes:ArrayBuffer, source:'cache'|'network'}>}
 */
export async function loadHtd11kBytes(opts = {}) {
  const url = assertSameOriginModelUrl(opts.url ?? HTD11K_CORE.url);
  const total = 'sizeBytes' in opts ? opts.sizeBytes : HTD11K_CORE.sizeBytes;
  const cacheKey = `${HTD11K_CORE.id}:${'sha256' in opts ? opts.sha256 : HTD11K_CORE.sha256}`;
  if (opts.cache?.get) {
    try {
      const cached = await opts.cache.get(cacheKey);
      if (cached) {
        const bytes = await verifyHtd11kBytes(cached, opts);
        opts.onProgress?.({ loaded: total, total, fraction: 1, source: 'cache' });
        return { bytes, source: 'cache' };
      }
    } catch (err) {
      // Corrupt/stale cache is not fatal: refetch. It is reported, not hidden.
      opts.onProgress?.({ loaded: 0, total, fraction: 0, source: 'cache-invalid', reason: String(err?.message || err) });
    }
  }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('[HTD11K] fetch unavailable');
  const res = await fetchImpl(url);
  if (!res?.ok) throw new Error(`[HTD11K] model fetch failed: HTTP ${res?.status ?? '?' } for ${url}`);
  let bytes;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const parts = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.byteLength;
      if (loaded > total) throw new Error(`[HTD11K] download exceeds pinned size ${total}; aborting`);
      opts.onProgress?.({ loaded, total, fraction: Math.min(1, loaded / total), source: 'network' });
    }
    bytes = new Uint8Array(loaded);
    let off = 0;
    for (const p of parts) { bytes.set(p, off); off += p.byteLength; }
    bytes = bytes.buffer;
  } else {
    bytes = await res.arrayBuffer();
    opts.onProgress?.({ loaded: bytes.byteLength, total, fraction: 1, source: 'network' });
  }
  bytes = await verifyHtd11kBytes(bytes, opts);
  if (opts.cache?.put) {
    // Fire-and-forget like MLWorker.fetchModelBytes; a cache write failure
    // must not fail a verified download, but it is surfaced via onProgress.
    Promise.resolve(opts.cache.put(cacheKey, bytes.slice(0))).catch((err) => {
      opts.onProgress?.({ loaded: total, total, fraction: 1, source: 'cache-write-failed', reason: String(err?.message || err) });
    });
  }
  return { bytes, source: 'network' };
}

/**
 * Create an ORT session: WebGPU first, one WASM retry on compile/device
 * failure, mirroring MLWorker.createSessionFromBytes. Bytes re-verified on
 * the exact buffer handed to the loader (TOCTOU). `ort` is injected
 * (global ort in the classic worker).
 * @returns {Promise<{session:object, backend:'webgpu'|'wasm', fallbackReason:string|null}>}
 */
export async function createHtd11kSession(ort, bytes, opts = {}) {
  if (!ort?.InferenceSession?.create) throw new Error('[HTD11K] ORT unavailable');
  const create = async (providers) => {
    const buf = bytes.slice(0); // create() may detach its input
    await verifyHtd11kBytes(buf, opts);
    // Bounded per attempt: a hung WebGPU compile falls into the WASM
    // retry below instead of pending forever; late sessions released.
    const timeoutMs = Number.isFinite(opts.createTimeoutMs) ? opts.createTimeoutMs : 90000;
    const attempt = ort.InferenceSession.create(buf, {
      graphOptimizationLevel: 'all',
      enableCpuMemArena: true,
      enableMemPattern: true,
      executionProviders: providers,
    });
    let timer = null;
    try {
      return await Promise.race([
        attempt,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`[HTD11K] InferenceSession.create (${providers[0]}) timed out after ${timeoutMs}ms`);
            err.code = 'VIP_TIMEOUT';
            reject(err);
          }, timeoutMs);
        }),
      ]);
    } catch (err) {
      if (err?.code === 'VIP_TIMEOUT') {
        Promise.resolve(attempt).then((late) => { try { late?.release?.(); } catch { /* ignore */ } }).catch(() => {});
      }
      throw err;
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  };
  const wantWebGpu = opts.preferWebGpu !== false
    && Boolean(globalThis.navigator?.gpu)
    && await Promise.race([
      globalThis.navigator.gpu.requestAdapter().catch(() => null),
      new Promise((resolve) => { setTimeout(() => resolve(null), 5000); }),
    ]);
  if (!wantWebGpu) {
    return { session: await create(['wasm']), backend: 'wasm',
      fallbackReason: opts.preferWebGpu === false ? 'webgpu disabled by caller' : 'webgpu unavailable' };
  }
  try {
    return { session: await create(['webgpu']), backend: 'webgpu', fallbackReason: null };
  } catch (err) {
    const reason = `webgpu session failed (${String(err?.message || err).slice(0, 160)}); wasm retry`;
    opts.onProgress?.({ stage: 'ort-fallback', backend: 'wasm', reason });
    return { session: await create(['wasm']), backend: 'wasm', fallbackReason: reason };
  }
}

/** Adapt an ORT session to separateHtd11k's runChunk callback. */
export function htd11kRunChunk(ort, session, queuedRun = null) {
  return async (packed) => {
    const input = new ort.Tensor('float32', packed, [...HTD11K_CORE.tensorShape]);
    const feeds = { [HTD11K_CORE.io.input]: input };
    const result = queuedRun ? await queuedRun(session, feeds) : await session.run(feeds);
    const out = result?.[HTD11K_CORE.io.output];
    if (!out?.data) throw new Error('[HTD11K] session returned no output tensor');
    return out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
  };
}

/**
 * Full Music-lane attempt with honest fallback. Caller has already routed
 * (HybridRoute: stereo music + opt-in); this rechecks stereo defense-in-depth.
 * @param {object} opts separateHtd11k opts + {ort, cache, fetchImpl, onStage,
 *   fallback: (reason:string)=>Promise<any>} fallback runs the BSRNN chain.
 * @returns lane:'htd11k' with stems, or lane:'bsrnn' with fallback result +
 *   fallbackReason. Cancellation (err.code==='CANCELLED' / AbortError) is
 *   rethrown, never converted into a fallback run the user just cancelled.
 */
export async function runHtd11kOrFallback(opts) {
  const fallback = async (reason) => {
    if (typeof opts.fallback !== 'function') throw new Error(`[HTD11K] ${reason} (no fallback provided)`);
    opts.onStage?.({ stage: 'route', lane: 'bsrnn', label: `Music lane unavailable — BSRNN fallback: ${reason}` });
    return { lane: 'bsrnn', fallbackReason: reason, result: await opts.fallback(reason) };
  };
  try {
    if (!Array.isArray(opts.channelData) || opts.channelData.length < 2) {
      return fallback('mono source: HTD_11k never runs on mono');
    }
    opts.onStage?.({ stage: 'load', lane: 'htd11k', label: 'Downloading HTD_11k model (26.0 MB, one time)…' });
    const { bytes, source } = await loadHtd11kBytes({
      ...opts,
      onProgress: (p) => opts.onStage?.({ stage: 'load', lane: 'htd11k',
        percent: Math.round(p.fraction * 100),
        label: p.source === 'cache' ? 'HTD_11k model (cached, verified)'
          : `Downloading HTD_11k model… ${Math.round(p.fraction * 100)}%` }),
    });
    const { session, backend, fallbackReason } = await createHtd11kSession(opts.ort, bytes, opts);
    if (fallbackReason) opts.onStage?.({ stage: 'ort-fallback', lane: 'htd11k', backend, label: fallbackReason });
    const stems = await separateHtd11k({
      ...opts,
      runChunk: htd11kRunChunk(opts.ort, session, opts.queuedRun),
      onProgress: (fraction, info) => opts.onStage?.({ stage: 'separate', lane: 'htd11k',
        percent: Math.round(fraction * 100), ...info,
        label: `Music lane (HTD_11k ${backend}) chunk ${info.chunk}/${info.chunks}` }),
    });
    return { lane: 'htd11k', backend, modelSource: source, ...stems };
  } catch (err) {
    if (err?.code === 'CANCELLED' || err?.name === 'AbortError') throw err;
    return fallback(String(err?.message || err).slice(0, 240));
  }
}
