/**
 * VoiceIsolate Pro — speaker-label uncertainty (Layer 1: Core)
 *
 * Diarization labels (S1/S2/…) are local clusters. Segment `confidence` is
 * energy-weighted speech activity, not identity certainty. This module never
 * upgrades a cluster into a named person and never treats energy as identity.
 *
 * Pure: no DOM, no Web Audio, no I/O.
 */
'use strict';

export const SPEAKER_UNCERTAINTY_NOTE =
  'Speaker labels are local clusters, not verified identities. '
  + 'Segment confidence is speech energy, not identity certainty.';

/**
 * @param {{ speakers?: Array<object>, segments?: Array<{speakerId?: string, confidence?: number}>, method?: string|null }} [input]
 * @returns {{
 *   level: 'none'|'weak',
 *   identityClaim: false,
 *   speakerCount: number,
 *   meanEnergyConfidence: number|null,
 *   reasons: string[],
 *   note: string,
 * }}
 */
export function classifySpeakerEvidence(input = {}) {
  const speakers = Array.isArray(input.speakers) ? input.speakers : [];
  const segments = Array.isArray(input.segments) ? input.segments : [];
  const ids = new Set();
  for (const speaker of speakers) {
    const id = speaker?.speakerId ?? speaker?.id;
    if (id != null && id !== '') ids.add(String(id));
  }
  for (const segment of segments) {
    if (segment?.speakerId != null && segment.speakerId !== '') ids.add(String(segment.speakerId));
  }
  const speakerCount = ids.size;
  if (speakerCount === 0) {
    return {
      level: 'none',
      identityClaim: false,
      speakerCount: 0,
      meanEnergyConfidence: null,
      reasons: ['no-clusters'],
      note: 'No speaker clusters were produced. Nothing here identifies a person.',
    };
  }

  const reasons = ['cluster-label-not-identity', 'energy-confidence-not-identity'];
  if (input.method !== 'onnx' && input.method !== 'ecapa') {
    reasons.push('no-calibrated-identity-model');
  } else {
    reasons.push('embedding-method-still-uncalibrated');
  }

  const confidences = [];
  for (const segment of segments) {
    const raw = segment?.confidence;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    // Energy confidence is a 0..1 quantity; clamp producer overshoot so a
    // stray >1 (or negative) value cannot skew the mean or the weak flag.
    confidences.push(Math.min(1, Math.max(0, raw)));
  }
  const meanEnergyConfidence = confidences.length
    ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length
    : null;
  if (meanEnergyConfidence != null && meanEnergyConfidence < 0.8) {
    reasons.push('low-energy-confidence');
  }
  if (speakerCount === 1) reasons.push('single-cluster-unverified');

  return {
    level: 'weak',
    identityClaim: false,
    speakerCount,
    meanEnergyConfidence,
    reasons,
    note: SPEAKER_UNCERTAINTY_NOTE,
  };
}

export default classifySpeakerEvidence;
