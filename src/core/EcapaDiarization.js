'use strict';
/**
 * ECAPA-TDNN speaker-embedding diarization leg (E1, Dec 25, 2026).
 *
 * Opt-in and default OFF, mirroring the Sortformer leg: enable with
 * localStorage 'vip-ecapa-diarization' = '1' or
 * globalThis.VIP_ECAPA_DIARIZATION = true. The model itself is the
 * optional, not-bundled `ecapa_tdnn` entry pinned in ModelManifest
 * (SHA-256 + size); this module never downloads or bundles it.
 *
 * Fail-closed contract: when the flag is off, the manifest entry is
 * not pin-valid, the loader/host reports unavailable, or any window
 * embedding fails or is malformed, the caller's base diarization
 * segments are returned unchanged with a named status/reason. No
 * partial relabeling, no substituted model, no invented speakers.
 *
 * When enabled and available, base speech segments are windowed
 * (1.5 s windows, 0.5 s hop — the measured ECAPA_SIMILARITY window),
 * each window is embedded through the injected loader/host interface
 * (SpeakerEmbeddingHost in the pipeline, a mock in tests), windows
 * are leader-clustered by cosine similarity at the ECAPA threshold,
 * and adjacent same-cluster window spans merge into segments. This
 * can split a base segment the model-free diarizer collapsed to one
 * speaker; it cannot create speech where the base found none.
 *
 * Pure Layer-1 logic: no DOM, no fetch, no worker construction. The
 * pipeline injects `createHost` (SpeakerEmbeddingHost), whose worker
 * re-verifies the ModelManifest SHA-256 pin before creating a session.
 */
import { MODEL_MANIFEST } from './ModelManifest.js';
import { ECAPA_SIMILARITY, cosineSimilarity } from './TargetSpeaker.js';
import { speakerLabel, summarizeSpeakers } from './diarization.js';

export const ECAPA_DIARIZATION = Object.freeze({
  modelId: 'ecapa_tdnn',
  optInKey: 'vip-ecapa-diarization',
  defaultEnabled: false,
  threshold: ECAPA_SIMILARITY.threshold,
  windowSec: ECAPA_SIMILARITY.windowSec,
  hopSec: ECAPA_SIMILARITY.hopSec,
  /** Worker refuses segments under 0.5 s; shorter windows are context-expanded for embedding only. */
  minEmbedSec: 0.5,
  maxSpeakers: 4,
  maxWindows: 600,
});

/** Default off. Only the explicit opt-in flag turns the leg on. */
export function ecapaDiarizationEnabled(env = globalThis) {
  if (env?.VIP_ECAPA_DIARIZATION === true) return true;
  try {
    return env?.localStorage?.getItem?.(ECAPA_DIARIZATION.optInKey) === '1';
  } catch {
    return false;
  }
}

/**
 * Pin-check a manifest entry for this leg. Returns human-readable
 * reasons; empty means the entry is exactly the pinned optional
 * ECAPA model this leg is allowed to load. Anything else fails closed.
 */
export function validateEcapaEntry(entry) {
  const reasons = [];
  if (!entry || typeof entry !== 'object') return ['ecapa_tdnn entry missing from ModelManifest'];
  if (entry.id !== ECAPA_DIARIZATION.modelId) reasons.push(`unexpected model id: ${entry.id}`);
  if (entry.task !== 'speaker-embedding') reasons.push(`unexpected task: ${entry.task}`);
  if (entry.optional !== true || entry.shipped !== false) {
    reasons.push('ecapa_tdnn must stay optional and not bundled (optional:true, shipped:false)');
  }
  if (typeof entry.url !== 'string' || !entry.url.startsWith('/')) reasons.push('ecapa url missing or not same-origin');
  if (!Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes <= 0) reasons.push('ecapa sizeBytes pin missing');
  if (!/^[0-9a-f]{64}$/.test(entry.sha256 || '')) reasons.push('ecapa sha256 pin missing or malformed');
  if (entry.sampleRate !== 16000) reasons.push(`unexpected ecapa sampleRate: ${entry.sampleRate}`);
  if (!Number.isSafeInteger(entry.embeddingDims) || entry.embeddingDims <= 0) {
    reasons.push('ecapa embeddingDims missing');
  }
  if (entry.io?.input !== 'feats' || entry.io?.output !== 'embs') {
    reasons.push('ecapa io contract must be feats -> embs');
  }
  return reasons;
}

/** The pinned entry from a manifest, or null when it fails the pin check. */
export function ecapaManifestEntry(manifest = MODEL_MANIFEST) {
  const entry = manifest?.[ECAPA_DIARIZATION.modelId] || null;
  return validateEcapaEntry(entry).length === 0 ? entry : null;
}

/**
 * Loader interface for the leg. `createHost(entry)` is injected by the
 * pipeline (SpeakerEmbeddingHost) or by tests (mock); it must return
 * { ready(): Promise<boolean>, embed(samples, sampleRate), unavailableReason }.
 * load() never throws: unavailable is a value, with the reason named.
 * An entry that fails the pin check never reaches createHost.
 */
export function createEcapaLoader({ entry = MODEL_MANIFEST.ecapa_tdnn, createHost = null } = {}) {
  let loadPromise = null;
  async function load() {
    const reasons = validateEcapaEntry(entry);
    if (reasons.length) {
      return { available: false, entry: null, host: null, reason: `ecapa pin check failed: ${reasons.join('; ')}` };
    }
    if (typeof createHost !== 'function') {
      return { available: false, entry, host: null, reason: 'ecapa loader has no host factory (model not loaded)' };
    }
    let host;
    try {
      host = createHost(entry);
    } catch (err) {
      return { available: false, entry, host: null, reason: `ecapa host unavailable: ${err?.message || err}` };
    }
    let ready;
    try {
      ready = await host.ready();
    } catch (err) {
      return { available: false, entry, host: null, reason: `ecapa host unavailable: ${err?.message || err}` };
    }
    if (!ready) {
      return {
        available: false,
        entry,
        host: null,
        reason: host.unavailableReason || 'ecapa model unavailable (optional, not bundled)',
      };
    }
    return { available: true, entry, host, reason: null };
  }
  return {
    entry,
    load() {
      if (!loadPromise) loadPromise = load();
      return loadPromise;
    },
  };
}

function checkedEmbedding(embedding, expectedDims) {
  const v = embedding ? Array.from(embedding) : [];
  if (!v.length) throw new Error('empty embedding');
  if (expectedDims && v.length !== expectedDims) {
    throw new Error(`embedding dims ${v.length} != pinned ${expectedDims}`);
  }
  let norm = 0;
  for (const x of v) {
    if (!Number.isFinite(x)) throw new Error('non-finite embedding value');
    norm += x * x;
  }
  if (!(norm > 1e-12)) throw new Error('zero-norm embedding');
  const inv = 1 / Math.sqrt(norm);
  return v.map((x) => x * inv);
}

/**
 * Deterministic greedy leader clustering over unit embeddings, in
 * input order: a window joins the best centroid at/above threshold,
 * else starts a new cluster (capped at maxSpeakers; beyond the cap it
 * joins its best centroid regardless, so labels stay bounded).
 * Returns { labels: cluster index per embedding, centroids }.
 */
export function clusterEmbeddings(embeddings, {
  threshold = ECAPA_DIARIZATION.threshold,
  maxSpeakers = ECAPA_DIARIZATION.maxSpeakers,
  expectedDims = null,
} = {}) {
  const centroids = [];
  const counts = [];
  const labels = [];
  for (const raw of embeddings || []) {
    const v = checkedEmbedding(raw, expectedDims);
    let best = -1;
    let bestSim = -Infinity;
    for (let c = 0; c < centroids.length; c++) {
      const sim = cosineSimilarity(v, centroids[c]);
      if (sim > bestSim) { bestSim = sim; best = c; }
    }
    if (best < 0 || (bestSim < threshold && centroids.length < maxSpeakers)) {
      centroids.push(v);
      counts.push(1);
      labels.push(centroids.length - 1);
    } else {
      counts[best]++;
      const centroid = centroids[best];
      for (let i = 0; i < centroid.length; i++) {
        centroid[i] += (v[i] - centroid[i]) / counts[best];
      }
      centroids[best] = checkedEmbedding(centroid, expectedDims);
      labels.push(best);
    }
  }
  return { labels, centroids };
}

/**
 * Window plan over base speech segments. Each window carries an
 * embed span [embedStart, embedEnd) (context-expanded to minEmbedSec
 * when the segment is short) and an output span [start, end) tiling
 * the base segment at window-center midpoints, so output segments
 * cover exactly the base speech — never more.
 */
export function planEcapaWindows(segments, durationSec, {
  windowSec = ECAPA_DIARIZATION.windowSec,
  hopSec = ECAPA_DIARIZATION.hopSec,
  minEmbedSec = ECAPA_DIARIZATION.minEmbedSec,
  maxWindows = ECAPA_DIARIZATION.maxWindows,
} = {}) {
  const speech = (segments || [])
    .filter((s) => s && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .map((s) => ({ ...s, start: Math.max(0, s.start), end: Math.min(durationSec, s.end) }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start);
  const totalSpeech = speech.reduce((m, s) => m + (s.end - s.start), 0);
  // Widen the hop rather than dropping speech when the cap would bite.
  const hop = totalSpeech / hopSec > maxWindows
    ? Math.max(hopSec, totalSpeech / maxWindows)
    : hopSec;
  const windows = [];
  for (const seg of speech) {
    const centers = [];
    if (seg.end - seg.start <= windowSec) {
      centers.push((seg.start + seg.end) / 2);
    } else {
      for (let t = seg.start + windowSec / 2; t < seg.end - windowSec / 2; t += hop) {
        centers.push(t);
      }
      centers.push(seg.end - windowSec / 2);
    }
    centers.forEach((center, i) => {
      const start = i === 0 ? seg.start : (centers[i - 1] + center) / 2;
      const end = i === centers.length - 1 ? seg.end : (center + centers[i + 1]) / 2;
      let embedStart = Math.max(0, center - Math.max(windowSec, minEmbedSec) / 2);
      let embedEnd = Math.min(durationSec, embedStart + Math.max(windowSec, minEmbedSec));
      embedStart = Math.max(0, embedEnd - Math.max(windowSec, minEmbedSec));
      windows.push({
        start, end, embedStart, embedEnd,
        originalSpeakerId: seg.speakerId || null,
      });
    });
  }
  return windows;
}

function unchanged(segments, status, reason) {
  return {
    segments,
    speakers: summarizeSpeakers(segments),
    status,
    available: false,
    method: 'ecapa-diarization',
    reason,
    clusterCount: null,
  };
}

/**
 * Refine base diarization segments with ECAPA window embeddings.
 * Behind the opt-in flag only: with `enabled` false (the default
 * resolution) the loader is never touched and base segments return
 * as-is. Any failure returns the base segments unchanged.
 *
 * @param {{ segments: object[], samples: Float32Array, sampleRate: number,
 *   enabled?: boolean, loader?: object, host?: object,
 *   embed?: (samples: Float32Array, sampleRate: number) => Promise<ArrayLike<number>>,
 *   expectedDims?: number|null, threshold?: number, maxSpeakers?: number,
 *   signal?: AbortSignal }} opts
 *   `embed`/`host` are the mocked-embedding seam for tests; production
 *   passes `loader` from createEcapaLoader + SpeakerEmbeddingHost.
 *   expectedDims defaults to the pinned manifest dims; tests with
 *   synthetic embeddings pass their synthetic width explicitly.
 */
export async function refineDiarizationWithEcapa({
  segments = [],
  samples,
  sampleRate,
  enabled = ecapaDiarizationEnabled(),
  loader = null,
  host = null,
  embed = null,
  expectedDims = undefined,
  threshold = ECAPA_DIARIZATION.threshold,
  maxSpeakers = ECAPA_DIARIZATION.maxSpeakers,
  signal = null,
} = {}) {
  if (!enabled) {
    return unchanged(segments, 'disabled',
      `ecapa diarization is opt-in and off (localStorage ${ECAPA_DIARIZATION.optInKey}=1 to enable)`);
  }
  if (!samples?.length || !(sampleRate > 0)) {
    return unchanged(segments, 'unavailable', 'ecapa diarization: no audio to embed');
  }
  if (!segments?.length) {
    return unchanged(segments, 'unavailable', 'ecapa diarization: no base speech segments to refine');
  }

  let embedFn = embed;
  let dims = expectedDims;
  if (!embedFn) {
    let loadedHost = host;
    if (!loadedHost && loader) {
      const loaded = await loader.load();
      if (!loaded.available) return unchanged(segments, 'unavailable', loaded.reason);
      loadedHost = loaded.host;
      if (dims === undefined) dims = loaded.entry?.embeddingDims ?? null;
    }
    if (!loadedHost || typeof loadedHost.embed !== 'function') {
      return unchanged(segments, 'unavailable',
        'ecapa model unavailable (optional, not bundled; no loader/host supplied)');
    }
    embedFn = (pcm, sr) => loadedHost.embed(pcm, sr);
  }
  if (dims === undefined) dims = MODEL_MANIFEST.ecapa_tdnn.embeddingDims;

  const durationSec = samples.length / sampleRate;
  const windows = planEcapaWindows(segments, durationSec);
  if (!windows.length) {
    return unchanged(segments, 'unavailable', 'ecapa diarization: no embeddable speech windows');
  }

  const embeddings = [];
  try {
    for (const w of windows) {
      if (signal?.aborted) {
        const err = new Error('ecapa diarization aborted');
        err.name = 'AbortError';
        throw err;
      }
      const a = Math.max(0, Math.floor(w.embedStart * sampleRate));
      const b = Math.min(samples.length, Math.ceil(w.embedEnd * sampleRate));
      embeddings.push(checkedEmbedding(await embedFn(samples.subarray(a, b), sampleRate), dims));
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return unchanged(segments, 'unavailable',
      `ecapa embedding failed, base diarization kept: ${err?.message || err}`);
  }

  let labels;
  let centroids;
  try {
    ({ labels, centroids } = clusterEmbeddings(embeddings, { threshold, maxSpeakers, expectedDims: dims }));
  } catch (err) {
    return unchanged(segments, 'unavailable',
      `ecapa clustering failed, base diarization kept: ${err?.message || err}`);
  }

  const refined = [];
  windows.forEach((w, i) => {
    const speakerId = `S${labels[i] + 1}`;
    const confidence = Math.max(0, Math.min(1, cosineSimilarity(embeddings[i], centroids[labels[i]])));
    const prev = refined[refined.length - 1];
    if (prev && prev.speakerId === speakerId && Math.abs(prev.end - w.start) < 1e-6) {
      prev.end = +w.end.toFixed(3);
      prev.confidence = Math.min(prev.confidence, +confidence.toFixed(3));
    } else {
      refined.push({
        speakerId,
        label: speakerLabel(speakerId),
        start: +w.start.toFixed(3),
        end: +w.end.toFixed(3),
        confidence: +confidence.toFixed(3),
        method: 'ecapa-embedding',
        originalSpeakerId: w.originalSpeakerId,
      });
    }
  });

  return {
    segments: refined,
    speakers: summarizeSpeakers(refined),
    status: 'ok',
    available: true,
    method: 'ecapa-diarization',
    reason: null,
    clusterCount: centroids.length,
    windowCount: windows.length,
  };
}

export default ECAPA_DIARIZATION;
