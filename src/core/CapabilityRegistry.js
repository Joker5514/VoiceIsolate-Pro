/**
 * VoiceIsolate Pro — Capability Registry (Layer 1: Core)
 *
 * The single authoritative query point for "can this capability be used?"
 * Shared by the profile resolver, RecommendationEngine, AnalyzerWhisperBridge,
 * UI preset availability, and worker execution eligibility (the worker gets
 * the same disabled list via its init payload — see MLWorkerHost.initMLWorker
 * — and rejects disabled profileIds at the process boundary).
 *
 * UI-01 (LOCAL 2026-11-25): do NOT solve stale recommendations with a
 * hardcoded list in RecommendationEngine — that creates a second source of
 * truth. This registry DERIVES from the existing single sources instead:
 * preset enablement from the `disabled` / `disabledReason` flags on the
 * preset objects (PresetCalibration.PRESET_DISABLED), model availability
 * from ModelManifest `shipped` flags. Nothing here duplicates those facts.
 *
 * Preset capabilities are static (known at import). Model capabilities are
 * runtime state: the registry holds the last worker attestation's verdict
 * (see ML-02); until an attestation arrives a model is 'unknown' and must
 * not be recommended as available. Pass a capabilities snapshot into
 * recommend-time calls when the caller has one; the static preset filter
 * always applies regardless.
 *
 * Pure module except for the attestation snapshot store (a plain object the
 * host replaces wholesale on each validated attestation — never mutated
 * in place, so a stale snapshot cannot survive a worker restart).
 */
'use strict';

import {
  CALIBRATED_ENGINEER_PRESETS,
  PRESET_DISABLED,
  STANDARD_DEFAULT,
  resolvePresetName,
} from './PresetCalibration.js';
import { MODEL_MANIFEST } from './ModelManifest.js';

/**
 * @typedef {'ready'|'disabled'|'degraded'|'unavailable'|'unknown'} CapabilityStatus
 * @typedef {object} ProcessingCapability
 * @property {string} id
 * @property {'preset'|'model'} kind
 * @property {boolean} enabled
 * @property {CapabilityStatus} status
 * @property {string} [reason]
 */

/**
 * Preset capability, derived from the preset object's own flags.
 * @param {string} name preset name or alias
 * @returns {ProcessingCapability}
 */
export function getPresetCapability(name) {
  const resolved = resolvePresetName(name);
  // Fail closed on unknown names (fix 3 §4.1): resolvePresetName no longer
  // silently maps them to Voice Clarity, so without this guard an unknown
  // name would report id null + enabled true + ready.
  if (resolved === null) {
    return { id: name, kind: 'preset', enabled: false, status: 'unknown', reason: 'Unknown preset.' };
  }
  const preset = CALIBRATED_ENGINEER_PRESETS[resolved];
  const reason = PRESET_DISABLED[resolved] || preset?.disabledReason || null;
  if (preset?.disabled === true || reason) {
    return {
      id: resolved, kind: 'preset', enabled: false, status: 'disabled',
      reason: reason || 'Disabled pending re-qualification.',
    };
  }
  return { id: resolved, kind: 'preset', enabled: true, status: 'ready' };
}

/** True when the named preset may be selected, recommended, or executed. */
export function isPresetEnabled(name) {
  return getPresetCapability(name).enabled;
}

/**
 * Model capability from the manifest's static facts. Runtime state
 * (loaded/verified/failed) comes from the worker attestation snapshot —
 * see getModelCapability with a snapshot, and recordAttestation.
 * @param {string} id model id
 * @param {Record<string, ProcessingCapability>} [snapshot] attestation snapshot by model id
 * @returns {ProcessingCapability}
 */
export function getModelCapability(id, snapshot = null) {
  const entry = MODEL_MANIFEST[id];
  if (!entry) {
    return { id, kind: 'model', enabled: false, status: 'unavailable', reason: `Unknown model '${id}'.` };
  }
  if (entry.shipped === false) {
    return { id, kind: 'model', enabled: false, status: 'unavailable', reason: `'${id}' is not shipped.` };
  }
  if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, id)) {
    return snapshot[id];
  }
  return { id, kind: 'model', enabled: false, status: 'unknown', reason: 'No worker attestation received yet.' };
}

/** Last validated worker attestation snapshot (model id → capability). */
let _attestationSnapshot = Object.freeze({});

/**
 * Replace the attestation snapshot wholesale (ML-02). The caller must pass
 * a snapshot already validated by validateWorkerAttestation (OrtStatus) —
 * this function does not re-validate, it only stores.
 * @param {Record<string, ProcessingCapability>} snapshot
 */
export function recordAttestationSnapshot(snapshot) {
  _attestationSnapshot = Object.freeze({ ...(snapshot || {}) });
}

/** The current attestation snapshot (empty until the first attestation). */
export function getAttestationSnapshot() {
  return _attestationSnapshot;
}

/** Drop the snapshot — called when the worker is recycled (ML-02). */
export function clearAttestationSnapshot() {
  _attestationSnapshot = Object.freeze({});
}

/**
 * Re-route a preset name through the registry. Disabled presets resolve to
 * the Standard profile with a reason; enabled presets pass through.
 * This is the ONLY place recommendation code may substitute a preset.
 * @param {string} name
 * @returns {{ preset: string, substituted: boolean, reason: string|null }}
 */
export function revalidatePreset(name) {
  const cap = getPresetCapability(name);
  if (cap.enabled) return { preset: cap.id, substituted: false, reason: null };
  return {
    preset: STANDARD_DEFAULT.profile,
    substituted: true,
    reason: `'${cap.id}' is disabled (${cap.reason}) — substituted the Standard profile '${STANDARD_DEFAULT.profile}'.`,
  };
}

/**
 * Resolve a requested model chain to models that can actually run.
 *
 * A requested id is kept when it is usable: a known manifest entry whose
 * file is shipped, and — when a worker attestation snapshot is supplied —
 * whose attested status is 'ready' or 'degraded' ('degraded' is a hash
 * mismatch with a passing behavioral check, still usable). An unusable id
 * is replaced by its manifest fallbackModelId when that substitute is
 * itself usable, and dropped otherwise. Unknown ids are dropped, never
 * passed through (the worker throws "Unknown model" for them). Duplicates
 * collapse to the first occurrence.
 *
 * The static shipped check always applies; the snapshot check only
 * applies when a snapshot is passed. Without one, a shipped model is
 * usable — the registry's "unknown until attested" rule governs the
 * getModelCapability query, not chain resolution.
 *
 * @param {string[]} ids requested model ids, in execution order
 * @param {Record<string, ProcessingCapability>} [snapshot] attestation snapshot by model id
 * @returns {{ chain: string[], substitutions: Array<{from: string, to: string}>, dropped: Array<{id: string, reason: string}>, reasons: string[] }}
 */
export function resolveModelChain(ids, snapshot = null) {
  const chain = [];
  const substitutions = [];
  const dropped = [];
  const reasons = [];
  const seen = new Set();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== 'string' || !id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    const check = checkModelUsable(id, snapshot);
    if (check.usable) {
      chain.push(id);
      continue;
    }
    const fallbackId = MODEL_MANIFEST[id]?.fallbackModelId;
    if (fallbackId) {
      const fbCheck = checkModelUsable(fallbackId, snapshot);
      if (fbCheck.usable) {
        if (!seen.has(fallbackId)) {
          seen.add(fallbackId);
          chain.push(fallbackId);
        }
        substitutions.push({ from: id, to: fallbackId });
        reasons.push(`'${id}' is unavailable (${check.reason}) — substituted '${fallbackId}'.`);
        continue;
      }
      dropped.push({ id, reason: `${check.reason} (fallback '${fallbackId}' also unavailable: ${fbCheck.reason})` });
      reasons.push(`'${id}' is unavailable (${check.reason}) — its fallback '${fallbackId}' is also unavailable (${fbCheck.reason}) — dropped from the model chain.`);
      continue;
    }
    dropped.push({ id, reason: check.reason });
    reasons.push(`'${id}' is unavailable (${check.reason}) — dropped from the model chain.`);
  }
  return { chain, substitutions, dropped, reasons };
}

/**
 * Static + snapshot usability for one model id. 'ready' and 'degraded'
 * attested states are usable; anything else is not. Snapshot entries may
 * carry `status` (OrtStatus snapshot) or `state` (raw attestation) — both
 * are read. Deliberately does NOT use the snapshot's `enabled` flag: it
 * is false for 'degraded' (OrtStatus sets enabled only on 'ready'), and
 * degraded models are usable.
 * @param {string} id
 * @param {Record<string, ProcessingCapability>} [snapshot]
 * @returns {{ usable: boolean, reason?: string }}
 */
function checkModelUsable(id, snapshot) {
  const entry = MODEL_MANIFEST[id];
  if (!entry) return { usable: false, reason: `Unknown model '${id}'.` };
  if (entry.shipped === false) return { usable: false, reason: `'${id}' is not shipped.` };
  if (snapshot && Object.prototype.hasOwnProperty.call(snapshot, id)) {
    const s = snapshot[id];
    const status = s?.status ?? s?.state ?? 'unknown';
    if (status === 'ready' || status === 'degraded') return { usable: true };
    return { usable: false, reason: s?.reason || `'${id}' is ${status}.` };
  }
  return { usable: true };
}

/**
 * Revalidate a recommendation object: a disabled recommendedPreset is
 * replaced with the Standard profile, the reason is appended to `reasons`,
 * and the stage config's canonical keys are reset to the Standard values
 * (the substituted preset is what will actually be applied).
 * Returns a new object; the input is not mutated.
 * @param {object} rec a RecommendationEngine / AnalyzerWhisperBridge result
 * @returns {object}
 */
export function revalidateRecommendation(rec) {
  if (!rec || typeof rec !== 'object') return rec;
  const checked = revalidatePreset(rec.recommendedPreset);
  if (!checked.substituted) return rec;
  const stage = { ...(rec.recommendedStageConfig || {}) };
  stage.maskStrength = STANDARD_DEFAULT.maskStrength;
  stage.whisperMode = STANDARD_DEFAULT.whisperMode;
  stage.whisperLift = STANDARD_DEFAULT.whisperLift;
  stage.gateThresh = STANDARD_DEFAULT.gateThresh;
  return {
    ...rec,
    recommendedPreset: checked.preset,
    recommendedStageConfig: stage,
    reasons: [...(rec.reasons || []), checked.reason],
    autoApplySafe: false,
  };
}

/**
 * Assert a recommendation result contains no disabled preset id anywhere
 * it could be acted on (recommendedPreset). Used by tests.
 * @param {object} rec
 * @returns {string[]} disabled preset ids found (empty = clean)
 */
export function findDisabledPresetsInRecommendation(rec) {
  const found = [];
  const name = rec?.recommendedPreset;
  if (typeof name === 'string' && !isPresetEnabled(name)) found.push(resolvePresetName(name) ?? name);
  return found;
}

export default {
  getPresetCapability,
  isPresetEnabled,
  getModelCapability,
  resolveModelChain,
  recordAttestationSnapshot,
  getAttestationSnapshot,
  clearAttestationSnapshot,
  revalidatePreset,
  revalidateRecommendation,
  findDisabledPresetsInRecommendation,
};
