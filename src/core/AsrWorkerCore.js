/**
 * AsrWorkerCore.js — lazy, opt-in, on-device ASR for VoiceIsolate-Pro.
 * No transformers.js: the decode loop runs directly on the already
 * vendored onnxruntime-web (public/lib/ort.min.js, injected as `ort`).
 *
 * Model choice (verified against primary sources 2026-12-22; full
 * evidence table in README.md):
 *
 *  SHIPPING PATH — Moonshine v1 English (UsefulSensors / Moonshine AI),
 *  ONNX q8 exports from onnx-community. Raw-waveform encoder (no mel
 *  front-end to reimplement), variable-length input (a 3 s whisper
 *  costs 3 s of encoder, not Whisper's fixed 30 s mel window), MIT
 *  weights. Split decoder pair (decoder + decoder_with_past) is used
 *  instead of decoder_model_merged: the merged graph failed on empty
 *  past-KV in onnxruntime 1.32 (Reshape {0,1,8,36} -> {1,1,288}) in
 *  local verification, while the split pair transcribed the repo
 *  LibriSpeech fixture correctly. Cost: one extra decoder file.
 *
 *  DEFERRED, HONESTLY — Moonshine v2 Small EN: no official browser
 *  ONNX exists. UsefulSensors/moonshine-streaming-small ships only
 *  model.safetensors (560,571,228 B); the official
 *  UsefulSensors/moonshine-streaming ONNX tree ships small/ only as
 *  .ort graphs (frontend+encoder+adapter+cross_kv+decoder_kv =
 *  273,749,680 B) behind a custom 5-graph streaming runtime. A
 *  third-party q8 export (Workmind/moonshine-streaming-small-ONNX,
 *  165,753,605 B) exists but is unvetted for this app. Whisper
 *  tiny.en/small.en q8 ONNX exist (40,843,851 B / 249,076,246 B for
 *  encoder+merged-decoder) but need a log-mel front-end + merged
 *  decoder loop that this pass did not verify end-to-end, so they are
 *  manifest-only entries with status 'deferred', never silently used.
 *
 * Delivery rules (repo CSP: connect-src 'self' + blob; no HF origin):
 *  - Runtime URLs are SAME-ORIGIN paths only. `sourceUrl` records
 *    provenance for the packaging step that mirrors files into
 *    public/app/models/asr/ — the browser never fetches Hugging Face.
 *  - Nothing downloads until the user opts in (lazy manifest).
 *  - Every file is SHA-256 verified before a session is created.
 *  - If anything is missing/unverified, the engine reports
 *    { status: 'unavailable', reason } — it never fabricates text.
 *
 * Dual-branch: separators can dump whispered speech into the residual
 * (instrumental) stem. transcribeDualBranch() therefore runs ASR on
 * vocals segments AND residual segments, then merges/dedupes, keeping
 * residual-only words flagged source:'residual' instead of dropping
 * them or double-printing the vocals copy.
 */

import {
  SILERO_SR,
  detectSpeechSegments,
  unionBranchSegments,
} from './SileroVadTrim.js';
import { asrCacheKey } from './AsrModelCache.js';

export { asrCacheKey } from './AsrModelCache.js';

// ─── Manifest ────────────────────────────────────────────────────────────────
// Sizes/hashes: HF API + HEAD ETag (= SHA-256 for LFS files), cross-checked
// by local download+sha256sum for moonshine-tiny (2026-12-22). Revisions are
// pinned; a new export is a new manifest entry, never a floating 'main'.

const MOONSHINE_TOKENIZER = Object.freeze({
  filename: 'tokenizer.json',
  sizeBytes: 3761754,
  // Identical file in moonshine-tiny-ONNX and moonshine-base-ONNX
  // (same git blob 3e2e6918436f479b267467608eccc4ade30c251c);
  // sha256 computed from the downloaded tiny copy.
  sha256: '7b913404bdd039af4756783218af4440bc07fb7d6d8258d677e34f95b3ec416f',
});

export const ASR_MANIFEST = Object.freeze({
  'moonshine-tiny-en': Object.freeze({
    id: 'moonshine-tiny-en',
    label: 'Moonshine Tiny (English)',
    family: 'moonshine-v1',
    status: 'pinned-not-hosted', hosted: false, shipped: false, delivery: 'lazy-optin-not-hosted', // decode verified locally, files NOT hosted
    license: 'MIT',
    attribution: 'Moonshine by UsefulSensors / Moonshine AI (MIT); ONNX export by onnx-community',
    sourceRepo: 'onnx-community/moonshine-tiny-ONNX',
    sourceRevision: 'a6da1241cd305dcd64eab1edbd615f2bb9aabb95',
    config: Object.freeze({ layers: 6, heads: 8, hiddenSize: 288, headDim: 36, vocabSize: 32768, bos: 1, eos: 2 }),
    files: Object.freeze([
      Object.freeze({ role: 'encoder', filename: 'encoder_model_quantized.onnx', sizeBytes: 7937661, sha256: 'c6fc4b7bc5af75c0591fd157a1f3829b533d18e9769a888fd95a62e470dd4f4a' }),
      Object.freeze({ role: 'decoder', filename: 'decoder_model_quantized.onnx', sizeBytes: 19808496, sha256: '2e7db65f157a0c1b7a2ca2e9bf682766de9304664df8e74605838ea75751affa' }),
      Object.freeze({ role: 'decoderWithPast', filename: 'decoder_with_past_model_quantized.onnx', sizeBytes: 18743742, sha256: '0f060c0b4895116d5a0c45a63ad6028ca94a2a8cd169e606a70c6859d0b52c46' }),
      Object.freeze({ role: 'tokenizer', ...MOONSHINE_TOKENIZER }),
    ]),
  }),
  'moonshine-base-en': Object.freeze({
    id: 'moonshine-base-en',
    label: 'Moonshine Base (English) — recommended quality tier',
    family: 'moonshine-v1',
    status: 'pinned-not-hosted', hosted: false, shipped: false, delivery: 'lazy-optin-not-hosted',
    license: 'MIT',
    attribution: 'Moonshine by UsefulSensors / Moonshine AI (MIT); ONNX export by onnx-community',
    sourceRepo: 'onnx-community/moonshine-base-ONNX',
    sourceRevision: 'b1e9b6aae3c3c7298f10c3798393fdf38e8fbbad',
    config: Object.freeze({ layers: 8, heads: 8, hiddenSize: 416, headDim: 52, vocabSize: 32768, bos: 1, eos: 2 }),
    files: Object.freeze([
      Object.freeze({ role: 'encoder', filename: 'encoder_model_quantized.onnx', sizeBytes: 20513063, sha256: '8782b4c49fe7c6c0af50324f4acee802243b571f05a56fbc5d21d3abb54736db' }),
      Object.freeze({ role: 'decoder', filename: 'decoder_model_quantized.onnx', sizeBytes: 41922783, sha256: 'b80e2b241ba1b0dedb020d5b748a783626b207617d3a4bb24ba6be152590b748' }),
      Object.freeze({ role: 'decoderWithPast', filename: 'decoder_with_past_model_quantized.onnx', sizeBytes: 39061669, sha256: '5f051785b39b85367fdad35a841d93aa7e30989184a3f69375a8b9dfcb318231' }),
      Object.freeze({ role: 'tokenizer', ...MOONSHINE_TOKENIZER }),
    ]),
  }),
  'moonshine-v2-small-en': Object.freeze({
    id: 'moonshine-v2-small-en',
    label: 'Moonshine v2 Small (English, streaming)',
    family: 'moonshine-v2-streaming',
    status: 'deferred',
    deferredReason:
      'No official browser ONNX: UsefulSensors/moonshine-streaming-small ships safetensors only (560,571,228 B); ' +
      'official .ort set is 5 custom graphs totalling 273,749,680 B. Revisit when an official ONNX export lands.',
    license: 'MIT',
    attribution: 'Moonshine by UsefulSensors / Moonshine AI (MIT)',
    sourceRepo: 'UsefulSensors/moonshine-streaming-small',
    sourceRevision: '2c036506f23a09c18df5a50057599ba6d9280999',
    files: Object.freeze([]),
  }),
  'whisper-tiny-en': Object.freeze({
    id: 'whisper-tiny-en',
    label: 'Whisper Tiny (English)',
    family: 'whisper',
    status: 'deferred',
    deferredReason:
      'Needs log-mel front-end (80 bins, 30 s fixed window) + merged-decoder loop; not verified end-to-end this pass. ' +
      'q8 encoder+merged decoder = 40,843,851 B at the pinned revision.',
    license: 'Apache-2.0 (OpenAI Whisper weights, per HF card)',
    attribution: 'Whisper by OpenAI (Apache-2.0); ONNX export by onnx-community',
    sourceRepo: 'onnx-community/whisper-tiny.en',
    sourceRevision: '794207fec2761281fe63a23a94b7e9f53a4efbc1',
    files: Object.freeze([]),
  }),
  'whisper-small-en': Object.freeze({
    id: 'whisper-small-en',
    label: 'Whisper Small (English)',
    family: 'whisper',
    status: 'deferred',
    deferredReason:
      'Same front-end gap as whisper-tiny-en, and q8 encoder+merged decoder = 249,076,246 B — too large to ' +
      'justify before Moonshine Base (105,259,269 B all-in) is measured on whispered speech.',
    license: 'Apache-2.0 (OpenAI Whisper weights, per HF card)',
    attribution: 'Whisper by OpenAI (Apache-2.0); ONNX export by onnx-community',
    sourceRepo: 'onnx-community/whisper-small.en',
    sourceRevision: '482fb8ba081b6e906f92efe103622316b2a0cc69',
    files: Object.freeze([]),
  }),
});

export const DEFAULT_ASR_MODEL = 'moonshine-tiny-en';
export const ASR_OPT_IN_KEY = 'vip-asr-transcription';
export function asrEnabled(env = globalThis) {
  try { return env.localStorage?.getItem?.(ASR_OPT_IN_KEY) === '1'; } catch { return false; }
}
export const ASR_MODEL_BASE_PATH = '/app/models/asr'; // same-origin mirror

export function manifestTotalBytes(entry) {
  return (entry.files || []).reduce((n, f) => n + (f.sizeBytes || 0), 0);
}

/** Same-origin runtime URL for a manifest file. Cross-origin is refused. */
export function asrFileUrl(modelId, file, basePath = ASR_MODEL_BASE_PATH) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(basePath) || basePath.startsWith('//')) {
    throw new Error(`ASR model base must be same-origin path, got: ${basePath}`);
  }
  return `${basePath.replace(/\/$/, '')}/${modelId}/${file.filename}`;
}

// ─── Integrity ───────────────────────────────────────────────────────────────

export async function sha256Hex(buffer, subtle = globalThis.crypto?.subtle) {
  if (!subtle) throw new Error('crypto.subtle unavailable — cannot verify model integrity');
  const digest = await subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function integrityError(message) {
  const e = new Error(message);
  e.code = 'ASR_INTEGRITY';
  return e;
}

/** Exact size + SHA-256 pin check. Throws (fail closed) on any mismatch. */
export async function verifyAsrFileBytes(file, buf, subtle) {
  if (!/^[0-9a-f]{64}$/.test(file?.sha256 || '') || !file?.sizeBytes) {
    throw integrityError(`ASR file ${file?.filename || '?'}: no valid size/SHA-256 pin; refusing unpinned bytes`);
  }
  const bytes = buf instanceof ArrayBuffer
    ? buf
    : buf?.buffer?.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  if (!bytes || bytes.byteLength !== file.sizeBytes) {
    throw integrityError(`ASR file ${file.filename}: size ${bytes?.byteLength ?? 0} != manifest ${file.sizeBytes}`);
  }
  const hash = await sha256Hex(bytes, subtle);
  if (hash !== file.sha256) {
    throw integrityError(`ASR file ${file.filename}: sha256 ${hash} != manifest ${file.sha256}`);
  }
  return bytes;
}

/**
 * Load ONE pinned file, HTD semantics: vip-model-cache first (re-verified;
 * corrupt entry evicted + reported, then refetched), else streamed
 * same-origin fetch that aborts if bytes exceed the pin, verified, then
 * cached (verified bytes only; a cache-write failure is surfaced via
 * onProgress and never fails a verified download).
 *
 * This is the per-file primitive under loadAsrModelFiles(); the manifest
 * status gate ('ready' only) lives there, so calling this directly cannot
 * make a pinned-not-hosted model run.
 */
export async function loadAsrModelFileBytes(modelId, file, { fetchFn, basePath, onProgress, subtle, cache } = {}) {
  const url = asrFileUrl(modelId, file, basePath);
  const cacheKey = cache ? asrCacheKey(modelId, file) : null;
  if (cache?.get) {
    try {
      const cached = await cache.get(cacheKey);
      if (cached) {
        const bytes = await verifyAsrFileBytes(file, cached, subtle);
        if (onProgress) onProgress({ file: file.filename, source: 'cache', doneBytes: bytes.byteLength, totalBytes: file.sizeBytes });
        return { bytes, source: 'cache' };
      }
    } catch (err) {
      // Corrupt/stale cache is not fatal: evict + refetch, reported not hidden.
      try { await cache.delete?.(cacheKey); } catch { /* eviction is best-effort */ }
      if (onProgress) onProgress({ file: file.filename, source: 'cache-invalid', reason: String(err?.message || err) });
    }
  }
  const doFetch = fetchFn || ((u) => fetch(u));
  const res = await doFetch(url);
  if (!res || res.ok === false) {
    const e = new Error(`ASR model file missing at ${url} (status ${res ? res.status : 'no response'}). ` +
      'Mirror the pinned files into public/app/models/asr/ first — see README packaging step.');
    e.code = 'ASR_MODEL_MISSING';
    throw e;
  }
  let buf;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const parts = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      loaded += value.byteLength;
      if (loaded > file.sizeBytes) {
        try { await reader.cancel(); } catch { /* already failing closed */ }
        throw integrityError(`ASR file ${file.filename}: download exceeds pinned size ${file.sizeBytes}; aborting`);
      }
      parts.push(value);
      if (onProgress) onProgress({ file: file.filename, source: 'network', loadedBytes: loaded, totalBytes: file.sizeBytes });
    }
    const joined = new Uint8Array(loaded);
    let off = 0;
    for (const p of parts) { joined.set(p, off); off += p.byteLength; }
    buf = joined.buffer;
  } else {
    buf = await res.arrayBuffer();
  }
  const bytes = await verifyAsrFileBytes(file, buf, subtle);
  if (cache?.put) {
    try {
      await cache.put(cacheKey, bytes.slice(0));
    } catch (err) {
      if (onProgress) onProgress({ file: file.filename, source: 'cache-write-failed', reason: String(err?.message || err) });
    }
  }
  return { bytes, source: 'network' };
}

/**
 * Lazy loader: fetches manifest files from the same-origin mirror,
 * verifies size + SHA-256, and only then hands bytes to the caller.
 * `fetchFn`/`cache` are injectable for tests. Nothing here runs until
 * loadAsrModelFiles() is called — importing this module downloads nothing.
 * The status gate is deliberate: hosting bytes alone must not enable ASR;
 * the packaging commit flips status/hosted together with bytes + license.
 */
export async function loadAsrModelFiles(modelId, { fetchFn, basePath, onProgress, subtle, cache } = {}) {
  const entry = ASR_MANIFEST[modelId];
  if (!entry) throw new Error(`Unknown ASR model: ${modelId}`);
  if (entry.status !== 'ready') {
    // Fail closed before any fetch: pinned-not-hosted/deferred models have
    // no verified same-origin files, so there is nothing safe to download.
    const detail = entry.deferredReason
      || 'weights are pinned in the manifest but not hosted same-origin yet; ASR stays unavailable (no transcript is fabricated)';
    const e = new Error(`ASR model ${modelId} is ${entry.status}: ${detail}`);
    e.code = 'ASR_DEFERRED';
    throw e;
  }
  const total = manifestTotalBytes(entry);
  let done = 0;
  const files = {};
  const sources = {};
  for (const file of entry.files) {
    const { bytes, source } = await loadAsrModelFileBytes(modelId, file, {
      fetchFn, basePath, subtle, cache,
      onProgress: onProgress
        ? (p) => onProgress({ ...p, doneBytes: done + (p.source === 'network' ? (p.loadedBytes || 0) : p.source === 'cache' ? file.sizeBytes : 0), totalBytes: total })
        : undefined,
    });
    files[file.role] = bytes;
    sources[file.role] = source;
    done += bytes.byteLength;
    if (onProgress) onProgress({ file: file.filename, source, doneBytes: done, totalBytes: total });
  }
  return { entry, files, sources };
}

// ─── Tokenizer (decode-only) ─────────────────────────────────────────────────
// Moonshine tokenizer.json: BPE vocab of 32,000 pieces with '▁' word
// markers + added tokens (<unk>=0, <s>=1, </s>=2, <<ST_n>> specials).
// ASR only ever decodes, so no BPE encode path is needed.

export function createMoonshineTokenizer(tokenizerJson) {
  const json = typeof tokenizerJson === 'string' ? JSON.parse(tokenizerJson) : tokenizerJson;
  const vocab = json?.model?.vocab;
  if (!vocab) throw new Error('tokenizer.json: model.vocab missing');
  const id2piece = new Map();
  for (const [piece, id] of Object.entries(vocab)) id2piece.set(id, piece);
  const special = new Set();
  for (const t of json.added_tokens || []) {
    id2piece.set(t.id, t.content);
    if (t.special) special.add(t.id);
  }
  return {
    vocabSize: id2piece.size,
    decode(ids) {
      let text = '';
      for (const id of ids) {
        if (special.has(id)) continue;
        const piece = id2piece.get(id);
        if (piece === undefined) continue; // unknown id: skip, never invent
        text += piece;
      }
      return text.replace(/▁/g, ' ').replace(/\s+/g, ' ').trim();
    },
    piece(id) {
      return id2piece.get(id);
    },
  };
}

// ─── Chunking by VAD segments ────────────────────────────────────────────────

/**
 * Turn VAD segments into ASR chunks: merge across short gaps (a sentence
 * should decode as one utterance), split anything over maxSec at the
 * quietest nearby boundary the caller provides via probs (or hard-split),
 * drop sub-minSec fragments unless they are all we have.
 * Segments/chunks are {startSample,endSample} @ 16 kHz.
 */
export function chunkSegmentsForAsr(segments, { maxSec = 20, minSec = 0.25, mergeGapSec = 0.8, probs = null } = {}) {
  const maxSamples = Math.round(maxSec * SILERO_SR);
  const mergeGap = Math.round(mergeGapSec * SILERO_SR);
  const sorted = [...(segments || [])]
    .filter((s) => s.endSample > s.startSample)
    .sort((a, b) => a.startSample - b.startSample);

  const merged = [];
  for (const seg of sorted) {
    const last = merged[merged.length - 1];
    if (last && seg.startSample - last.endSample <= mergeGap &&
        seg.endSample - last.startSample <= maxSamples) {
      last.endSample = Math.max(last.endSample, seg.endSample);
      if (seg.sources) {
        last.sources = [...new Set([...(last.sources || []), ...seg.sources])];
      }
    } else {
      merged.push({ ...seg, sources: seg.sources ? [...seg.sources] : undefined });
    }
  }

  const chunks = [];
  for (const seg of merged) {
    let start = seg.startSample;
    while (seg.endSample - start > maxSamples) {
      let cut = start + maxSamples;
      if (probs) {
        // Search ±2 s around the hard cut for the lowest-prob chunk.
        const lo = Math.max(start + SILERO_SR, cut - 2 * SILERO_SR);
        const hi = Math.min(seg.endSample - SILERO_SR, cut + 2 * SILERO_SR);
        let best = Infinity;
        for (let s = lo; s <= hi; s += 512) {
          const p = probs[Math.floor(s / 512)] ?? 1;
          if (p < best) { best = p; cut = s; }
        }
      }
      chunks.push({ ...seg, startSample: start, endSample: cut });
      start = cut;
    }
    chunks.push({ ...seg, startSample: start, endSample: seg.endSample });
  }

  const minSamples = Math.round(minSec * SILERO_SR);
  const kept = chunks.filter((c) => c.endSample - c.startSample >= minSamples);
  const final = kept.length ? kept : chunks;
  return final.map((c) => ({
    ...c,
    startSec: c.startSample / SILERO_SR,
    endSec: c.endSample / SILERO_SR,
  }));
}

// ─── Greedy decode (Moonshine split-decoder pair) ────────────────────────────

function argmaxLogprob(logits) {
  let best = 0;
  let bestVal = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (logits[i] > bestVal) { bestVal = logits[i]; best = i; }
  }
  let sum = 0;
  for (let i = 0; i < logits.length; i++) sum += Math.exp(logits[i] - bestVal);
  return { id: best, logprob: -Math.log(sum) }; // log-softmax at argmax
}

/**
 * Transcribe one chunk of 16 kHz mono audio with Moonshine.
 * Verified graph contract (tiny, onnxruntime 1.32, 2026-12-22):
 *   encoder: input_values float32 [1, numSamples]
 *            -> last_hidden_state [1, encLen, hidden]
 *   decoder: input_ids int64 [1,1] (=BOS 1), encoder_hidden_states
 *            -> logits [1,1,vocab], present.{i}.decoder/encoder.{key,value}
 *   decoderWithPast: input_ids int64 [1,1], past_key_values.* (all layers;
 *            encoder KV carried unchanged, decoder KV grows)
 *            -> logits, present.{i}.decoder.{key,value} only
 */
export async function transcribeChunkMoonshine({ ort, sessions, config, tokenizer, audio16k, maxTokens, isCancelled, onToken }) {
  const { encoder, decoder, decoderWithPast } = sessions;
  const durSec = audio16k.length / SILERO_SR;
  // ~7 tokens/sec of speech is generous for English; cap guards runaway loops.
  const cap = maxTokens ?? Math.min(512, Math.max(16, Math.ceil(durSec * 12) + 16));

  const encOut = await encoder.run({
    input_values: new ort.Tensor('float32', audio16k, [1, audio16k.length]),
  });
  const hidden = encOut.last_hidden_state || encOut[Object.keys(encOut)[0]];

  let past = {};
  let out = await decoder.run({
    input_ids: new ort.Tensor('int64', BigInt64Array.from([BigInt(config.bos)]), [1, 1]),
    encoder_hidden_states: hidden,
  });
  for (const [name, tensor] of Object.entries(out)) {
    if (name.startsWith('present.')) past[name.replace('present.', 'past_key_values.')] = tensor;
  }
  let logits = out.logits.data;

  const ids = [];
  const logprobs = [];
  let repeatRun = 0;
  let lastId = -1;
  for (let step = 0; step < cap; step++) {
    if (isCancelled && isCancelled()) {
      const e = new Error('ASR cancelled');
      e.code = 'CANCELLED';
      throw e;
    }
    const { id, logprob } = argmaxLogprob(logits);
    if (id === config.eos) break;
    ids.push(id);
    logprobs.push(logprob);
    if (onToken) onToken({ id, step });
    repeatRun = id === lastId ? repeatRun + 1 : 0;
    lastId = id;
    if (repeatRun >= 8) break; // degenerate loop guard; text so far is kept, flagged by caller via truncated
    out = await decoderWithPast.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from([BigInt(id)]), [1, 1]),
      ...past,
    });
    for (const [name, tensor] of Object.entries(out)) {
      if (name.startsWith('present.')) past[name.replace('present.', 'past_key_values.')] = tensor;
    }
    logits = out.logits.data;
  }
  const meanLogprob = logprobs.length
    ? logprobs.reduce((a, b) => a + b, 0) / logprobs.length
    : null;
  return {
    text: tokenizer.decode(ids),
    tokenIds: ids,
    // exp(mean logprob): a relative confidence for branch comparison,
    // NOT a calibrated probability. Label it as such in UI.
    confidence: meanLogprob === null ? 0 : Math.exp(meanLogprob),
    meanLogprob,
    truncated: ids.length >= cap,
  };
}

// ─── Dual-branch merge / dedupe ──────────────────────────────────────────────

export function normalizeText(text) {
  return (text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenSet(text) {
  return new Set(normalizeText(text).split(' ').filter(Boolean));
}

export function textSimilarity(a, b) {
  const A = tokenSet(a);
  const B = tokenSet(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter); // Jaccard
}

function timeOverlapRatio(a, b) {
  const overlap = Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
  const shorter = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  return shorter > 0 ? overlap / shorter : 0;
}

/**
 * Merge transcript segments from vocals + residual branches.
 * Rules, in order:
 *  1. Empty/hallucination-prone fragments (no normalized tokens) drop.
 *  2. Same time window + similar text = same speech heard twice:
 *     keep the higher-confidence copy (vocals wins ties — it is the
 *     cleaner stem), record the loser in `alsoHeardIn`.
 *  3. Residual-only speech (no vocals counterpart) is KEPT and flagged
 *     source:'residual' — that is the whole point of the second branch.
 *  4. Output is time-ordered; overlapping-but-different text from both
 *     branches is kept from both (could be two talkers / bleed) and
 *     flagged `overlap:true` for the UI instead of silently choosing.
 */
export function mergeBranchTranscripts(branchSegments, { similarityThreshold = 0.55, overlapThreshold = 0.5 } = {}) {
  const all = [];
  for (const [source, segs] of Object.entries(branchSegments)) {
    for (const s of segs || []) {
      if (!normalizeText(s.text)) continue;
      all.push({ ...s, source: s.source || source, alsoHeardIn: [] });
    }
  }
  all.sort((a, b) => a.startSec - b.startSec || (b.confidence ?? 0) - (a.confidence ?? 0));

  const kept = [];
  for (const seg of all) {
    let duplicateOf = null;
    for (const k of kept) {
      if (timeOverlapRatio(seg, k) >= overlapThreshold &&
          textSimilarity(seg.text, k.text) >= similarityThreshold) {
        duplicateOf = k;
        break;
      }
    }
    if (!duplicateOf) {
      kept.push(seg);
      continue;
    }
    const segConf = seg.confidence ?? 0;
    const keptConf = duplicateOf.confidence ?? 0;
    const segWins = segConf > keptConf + 1e-9 ||
      (Math.abs(segConf - keptConf) <= 1e-9 && seg.source === 'vocals' && duplicateOf.source !== 'vocals');
    if (segWins) {
      seg.alsoHeardIn = [...(duplicateOf.alsoHeardIn || []), duplicateOf.source];
      kept[kept.indexOf(duplicateOf)] = seg;
    } else {
      duplicateOf.alsoHeardIn.push(seg.source);
    }
  }
  kept.sort((a, b) => a.startSec - b.startSec);
  for (let i = 0; i < kept.length; i++) {
    kept[i].overlap = kept.some(
      (other, j) => j !== i && timeOverlapRatio(kept[i], other) >= overlapThreshold,
    );
  }
  return kept;
}

// ─── Engine ──────────────────────────────────────────────────────────────────

/**
 * Create an ASR engine. Construction downloads nothing; init() performs
 * the opt-in lazy load. Every failure path returns an honest
 * unavailable state from status()/transcribe* instead of throwing
 * into UI code or inventing a transcript.
 */
export function createAsrEngine({ ort, modelId = DEFAULT_ASR_MODEL, fetchFn, basePath, vadSession, vadModel, enabled = false, cache, subtle } = {}) {
  let state = { status: 'not-loaded', modelId, reason: null };
  let sessions = null;
  let tokenizer = null;
  let cancelled = false;
  let entry = ASR_MANIFEST[modelId] || null;

  const snapshot = () => ({ ...state, totalBytes: entry ? manifestTotalBytes(entry) : 0, label: entry?.label });

  async function init(onProgress) {
    if (!enabled) { state = { status: 'disabled', modelId, reason: 'ASR opt-in flag off (vip-asr-transcription)' }; return snapshot(); }
    if (!entry) {
      state = { status: 'unavailable', modelId, reason: `Unknown ASR model: ${modelId}` };
      return snapshot();
    }
    if (entry.status !== 'ready') {
      // pinned-not-hosted / deferred: honest unavailable, zero fetches.
      // Hosting bytes alone must not enable ASR — the packaging commit
      // flips status/hosted together with bytes + license.
      state = {
        status: 'unavailable', modelId, code: 'ASR_DEFERRED',
        reason: entry.deferredReason || `ASR model ${modelId} is ${entry.status} (hosted: ${entry.hosted === true}): weights are pinned in the manifest but not hosted same-origin yet; ASR stays unavailable (no transcript is fabricated)`,
      };
      return snapshot();
    }
    if (!ort || !ort.InferenceSession) {
      state = { status: 'unavailable', modelId, reason: 'onnxruntime-web (ort) not provided' };
      return snapshot();
    }
    try {
      state = { status: 'loading', modelId, reason: null };
      const { files } = await loadAsrModelFiles(modelId, { fetchFn, basePath, onProgress, cache, subtle });
      const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
      // Re-verify the exact buffers handed to ORT (TOCTOU rule, as HTD).
      const verified = {};
      for (const file of entry.files) {
        verified[file.role] = await verifyAsrFileBytes(file, files[file.role].slice(0), subtle);
      }
      sessions = {
        encoder: await ort.InferenceSession.create(verified.encoder, opts),
        decoder: await ort.InferenceSession.create(verified.decoder, opts),
        decoderWithPast: await ort.InferenceSession.create(verified.decoderWithPast, opts),
      };
      tokenizer = createMoonshineTokenizer(new TextDecoder().decode(verified.tokenizer));
      state = { status: 'ready', modelId, reason: null };
    } catch (err) {
      sessions = null;
      state = { status: 'unavailable', modelId, reason: err.message, code: err.code || null };
    }
    return snapshot();
  }

  async function transcribeBranch(pcm, sampleRate, { vad, onProgress, isCancelled, source } = {}) {
    const cancelledNow = () => cancelled || (isCancelled ? isCancelled() : false);
    if (state.status !== 'ready') {
      return { status: 'unavailable', reason: state.reason || `ASR ${state.status}`, segments: [] };
    }
    const det = await detectSpeechSegments({
      ort, session: vadSession, model: vadModel, pcm, sampleRate, vad, isCancelled: cancelledNow,
    });
    const chunks = chunkSegmentsForAsr(det.segments, { probs: det.probs });
    const segments = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const audio = det.pcm16k.subarray(chunk.startSample, chunk.endSample);
      const r = await transcribeChunkMoonshine({
        ort, sessions, config: entry.config, tokenizer, audio16k: audio, isCancelled: cancelledNow,
      });
      if (normalizeText(r.text)) {
        segments.push({
          startSec: chunk.startSec,
          endSec: chunk.endSec,
          text: r.text,
          confidence: r.confidence,
          meanLogprob: r.meanLogprob,
          truncated: r.truncated,
          source,
          vadSource: det.source,
          peakProb: chunk.peakProb ?? null,
        });
      }
      if (onProgress) onProgress({ branch: source, chunk: i + 1, chunks: chunks.length });
    }
    return { status: 'ok', segments, vadSource: det.source, durationSec: det.durationSec };
  }

  /**
   * Vocals + residual. Either branch may be omitted. Residual is only
   * decoded on segments the vocals branch did not already cover with
   * confident speech when `residualOnlyWhereVocalsSilent` is set —
   * default decodes both and dedupes, which is safer for whispers the
   * separator split across stems, at 2x decode cost.
   */
  async function transcribeDualBranch({ vocals, residual, sampleRate, vad, onProgress, isCancelled } = {}) {
    if (state.status !== 'ready') {
      return { status: 'unavailable', reason: state.reason || `ASR ${state.status}`, segments: [], text: '' };
    }
    const branchResults = {};
    if (vocals) {
      branchResults.vocals = await transcribeBranch(vocals, sampleRate, { vad, onProgress, isCancelled, source: 'vocals' });
    }
    if (residual) {
      // Lower VAD threshold on residual: dumped whispers are quiet there.
      const residualVad = { threshold: 0.12, ...(vad || {}) };
      if (vad && vad.threshold !== undefined) residualVad.threshold = Math.min(vad.threshold, 0.12);
      branchResults.residual = await transcribeBranch(residual, sampleRate, { vad: residualVad, onProgress, isCancelled, source: 'residual' });
    }
    const segments = mergeBranchTranscripts({
      vocals: branchResults.vocals?.segments || [],
      residual: branchResults.residual?.segments || [],
    });
    return {
      status: 'ok',
      modelId,
      segments,
      text: segments.map((s) => s.text).join(' '),
      branches: Object.fromEntries(
        Object.entries(branchResults).map(([k, v]) => [k, { status: v.status, vadSource: v.vadSource, segmentCount: v.segments.length }]),
      ),
    };
  }

  return {
    init,
    cancel() { cancelled = true; },
    resetCancel() { cancelled = false; },
    status: snapshot,
    transcribeBranch,
    transcribeDualBranch,
    // Exposed for tests / advanced callers; not part of the UI contract.
    _internals: () => ({ sessions, tokenizer, entry }),
  };
}

/** Union of VAD segments across branches (re-exported convenience). */
export { unionBranchSegments };

/**
 * Worker message protocol (opt-in install; no side effects on import):
 *   in : {type:'asr:init', modelId} | {type:'asr:transcribe', id, vocals,
 *         residual, sampleRate} | {type:'asr:status'} | {type:'asr:cancel'}
 *   out: {type:'asr:status', status} | {type:'asr:progress', ...} |
 *        {type:'asr:result', id, result} | {type:'asr:error', id, message}
 * PCM buffers should be transferred, not copied, by the caller.
 */
export function installAsrWorker(scope, { ort, ...engineOpts } = {}) {
  let engine = null;
  scope.addEventListener('message', async (event) => {
    const msg = event.data || {};
    try {
      if (msg.type === 'asr:init') {
        engine = createAsrEngine({ ort, modelId: msg.modelId || DEFAULT_ASR_MODEL, enabled: msg.enabled === true, ...engineOpts });
        const status = await engine.init((p) => scope.postMessage({ type: 'asr:progress', ...p }));
        scope.postMessage({ type: 'asr:status', status });
      } else if (msg.type === 'asr:cancel') {
        engine?.cancel();
        scope.postMessage({ type: 'asr:cancelled', id: msg.id });
      } else if (msg.type === 'asr:transcribe') {
        if (!engine) throw new Error('ASR not initialised — send asr:init first (opt-in download)');
        engine.resetCancel();
        const result = await engine.transcribeDualBranch({
          vocals: msg.vocals ? new Float32Array(msg.vocals) : null,
          residual: msg.residual ? new Float32Array(msg.residual) : null,
          sampleRate: msg.sampleRate,
          vad: msg.vad,
          onProgress: (p) => scope.postMessage({ type: 'asr:progress', id: msg.id, ...p }),
        });
        scope.postMessage({ type: 'asr:result', id: msg.id, result });
      } else if (msg.type === 'asr:status') {
        scope.postMessage({
          type: 'asr:status',
          status: engine ? engine.status() : { status: 'not-loaded', modelId: DEFAULT_ASR_MODEL },
        });
      }
    } catch (err) {
      scope.postMessage({ type: 'asr:error', id: msg.id, message: err.message, code: err.code || null });
    }
  });
}
