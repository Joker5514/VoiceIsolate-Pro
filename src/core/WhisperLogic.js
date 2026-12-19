/**
 * VoiceIsolate Pro — Whisper / Low-Level Speech Logic (Layer 1: Core)
 *
 * Detects likely whisper and difficult-speech regions using classical
 * features (and optional soft VAD scores). Does NOT transcribe or invent words.
 * Pure module.
 */
'use strict';

import { framesToSegments, majoritySmooth, labelFrames } from './SegmentMerger.js';

// Hardening: null frames / NaN features must score 0, never NaN confidence
// (a NaN confidence silently disables gating comparisons downstream).
const _num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const _clamp01 = (v) => Math.max(0, Math.min(1, _num(v, 0)));

/**
 * Unvoiced-whisper confidence in [0, 1] (the excitation-based branch).
 *
 * Whispered speech is speech-shaped (formant-filtered) energy with no
 * periodic glottal excitation (Ito, Takeda & Itakura 2005; Morris & Clements
 * 2002). So a whisper frame is: (1) clearly above the file's own noise floor,
 * (2) aperiodic, (3) spectrally shaped rather than flat broadband noise.
 * None of these depends on recording gain, unlike an absolute dBFS window.
 *
 *  detect   = clamp((20 log10(rms / noiseFloor) - 6) / 6)   0 at +6 dB, 1 at +12 dB
 *  unvoiced = clamp((0.55 - periodicity) / 0.2)             0.5 at 0.45 (Praat's
 *             default voicing threshold, Boersma 1993); LPC-residual NCCF is
 *             ~0.8-1 for voiced speech and ~0.1-0.25 for noise / whisper
 *  shaped   = clamp((0.845 - flatness) / 0.3)               0.845 = flatness of
 *             white Gaussian noise for this magnitude-domain measure
 *             (geo/arith mean of Rayleigh magnitudes = 2 e^{-gamma/2} / sqrt(pi))
 *
 * Frames without a periodicity feature (older extractions) score 0 here.
 * @param {object} frame
 * @param {object} [ctx] { noiseFloor }
 */
export function unvoicedWhisperConfidence(frame, ctx = {}) {
  if (!frame || typeof frame !== 'object') return 0;
  ctx = ctx || {};
  const p = frame.periodicity;
  if (typeof p !== 'number' || !Number.isFinite(p)) return 0;
  // A digitally silent background has p10 rms = 0; treat it as -100 dBFS
  // (just below 16-bit quantization noise, about -101 dBFS rms).
  const noiseFloor = Math.max(ctx.noiseFloor > 0 ? ctx.noiseFloor : 0, 1e-5);
  const rms = frame.rms ?? 0;
  if (!(rms > 0)) return 0;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const snrFrameDb = 20 * Math.log10(rms / noiseFloor);
  const detect = clamp((snrFrameDb - 6) / 6);
  const unvoiced = clamp((0.55 - p) / 0.2);
  const shaped = clamp((0.845 - _num(frame.flatness, 1)) / 0.3);
  return clamp(detect * unvoiced * shaped);
}

/**
 * Legacy faint-voiced-speech score in [0, 1] (absolute-level heuristic).
 * High when: low RMS, moderate speech-band energy, some harmonicity,
 * not pure noise (flatness not extreme), not pure silence.
 *
 * @param {object} frame feature frame from FeatureExtractor
 * @param {object} [ctx] { noiseFloor, snrDb }
 */
export function faintSpeechConfidence(frame, ctx = {}) {
  if (!frame || typeof frame !== 'object') return 0;
  ctx = ctx || {};
  const noiseFloor = Math.max(0, _num(ctx.noiseFloor, 0.001));
  const rms = Math.max(0, _num(frame.rms, 0));
  const rmsDb = _num(frame.rmsDb, 20 * Math.log10(rms + 1e-12));

  // Too quiet → silence, not whisper
  if (rms < noiseFloor * 1.2 && rmsDb < -55) return 0;
  // Loud speech is not faint speech
  if (rmsDb > -28) return 0;

  const speech = _clamp01(frame.speechRatio);
  const harm = _clamp01(frame.harmonicity);
  const flat = _clamp01(frame.flatness ?? 1);
  const voiced = _clamp01(frame.voiced);
  const zcr = Math.max(0, _num(frame.zcr, 0));

  // Quiet but structured speech band
  const levelScore = rmsDb > -52 && rmsDb < -30
    ? 1
    : rmsDb > -58 && rmsDb <= -52
      ? 0.75
      : rmsDb >= -30 && rmsDb < -28
        ? 0.35
        : 0.15;

  const structure = 0.35 * speech + 0.3 * harm + 0.2 * voiced + 0.15 * (1 - Math.min(1, flat));
  // Penalize pure noise (high ZCR + high flatness)
  const noisePen = Math.min(1, Math.max(0, (zcr - 0.12) * 4 + (flat - 0.55) * 2));
  const conf = Math.max(0, Math.min(1, levelScore * structure * (1 - 0.55 * noisePen)));
  return conf;
}

/**
 * Per-frame whisper / faint-speech confidence in [0, 1]: the larger of the
 * unvoiced-whisper score and the legacy faint-voiced-speech score. The
 * legacy score alone gated whisper on absolute level (rmsDb in -52..-30
 * dBFS, zero above -28 dBFS) and rewarded harmonicity/voicing, which
 * whispers lack, so a normally recorded whisper was rejected.
 *
 * @param {object} frame feature frame from FeatureExtractor
 * @param {object} [ctx] { noiseFloor, snrDb }
 */
export function whisperFrameConfidence(frame, ctx = {}) {
  return Math.max(faintSpeechConfidence(frame, ctx), unvoicedWhisperConfidence(frame, ctx));
}

/**
 * Difficult speech: speech-like but low SNR / buried.
 * @param {object} frame
 * @param {object} [ctx]
 */
export function difficultSpeechConfidence(frame, ctx = {}) {
  if (!frame || typeof frame !== 'object') return 0;
  ctx = ctx || {};
  const snrDb = _num(ctx.snrDb, 10);
  const speech = _clamp01(frame.speechRatio);
  const rmsDb = _num(frame.rmsDb, -60);
  const harm = _clamp01(frame.harmonicity);
  if (speech < 0.12 && harm < 0.08) return 0;
  if (rmsDb < -58) return 0;
  const buried = snrDb < 8 ? 1 : snrDb < 14 ? 0.6 : 0.2;
  return Math.max(0, Math.min(1, buried * (0.5 * speech + 0.5 * harm)));
}

/**
 * Detect whisper and difficult-speech regions from feature frames.
 * @param {object} extraction result of extractFrameFeatures
 * @param {object} [opts]
 * @returns {{ whisperRegions: Array, difficultSpeechRegions: Array, frameScores: Array }}
 */
export function detectWhisperRegions(extraction, opts = {}) {
  extraction = extraction || {};
  opts = opts || {};
  const frames = Array.isArray(extraction.frames) ? extraction.frames : [];
  const hopSec = Math.max(0.001, Math.min(1, _num(extraction.hopSec, 0.01)));
  const minWhisperConf = _clamp01(opts.minWhisperConf ?? 0.42);
  const minDifficultConf = _clamp01(opts.minDifficultConf ?? 0.4);
  const ctx = {
    noiseFloor: extraction.noiseFloor,
    snrDb: extraction.snrDb,
  };

  const frameScores = frames.map((f) => {
    const whisper = whisperFrameConfidence(f, ctx);
    const difficult = difficultSpeechConfidence(f, ctx);
    return { t: f.t, whisper, difficult };
  });

  const whisperActive = majoritySmooth(frameScores.map((s) => s.whisper >= minWhisperConf), 3);
  const difficultActive = majoritySmooth(frameScores.map((s) => s.difficult >= minDifficultConf), 3);

  const whisperLabeled = labelFrames(
    frames,
    (_, i) => (whisperActive[i] ? 'whisper' : 'other'),
    (_, i) => frameScores[i].whisper,
  );
  const difficultLabeled = labelFrames(
    frames,
    (_, i) => (difficultActive[i] ? 'difficult' : 'other'),
    (_, i) => frameScores[i].difficult,
  );

  const whisperRegions = framesToSegments(
    whisperLabeled.filter((x) => x.label === 'whisper'),
    hopSec,
    { minSec: 0.15, mergeGapSec: 0.2 },
  ).map((s) => ({
    start: s.start,
    end: s.end,
    confidence: s.confidence,
    label: 'whisper',
    explanation: 'Unvoiced (whispered) or faint speech-like energy above the noise floor (not transcription)',
  }));

  const difficultSpeechRegions = framesToSegments(
    difficultLabeled.filter((x) => x.label === 'difficult'),
    hopSec,
    { minSec: 0.2, mergeGapSec: 0.25 },
  ).map((s) => ({
    start: s.start,
    end: s.end,
    confidence: s.confidence,
    label: 'difficultSpeech',
    explanation: 'Speech-like content with low estimated SNR — needs careful enhancement',
  }));

  return { whisperRegions, difficultSpeechRegions, frameScores };
}

/**
 * Processing policy for whisper / difficult regions (feeds recommendation + offline).
 * Conservative when confidence is low.
 * @param {{ whisperRegions: Array, difficultSpeechRegions: Array }} regions
 * @param {object} [globalCtx]
 */
export function whisperProcessingPolicy(regions, globalCtx = {}) {
  regions = regions || {};
  globalCtx = globalCtx || {};
  const w = Array.isArray(regions.whisperRegions) ? regions.whisperRegions : [];
  const d = Array.isArray(regions.difficultSpeechRegions) ? regions.difficultSpeechRegions : [];
  const maxW = _clamp01(w.reduce((m, s) => Math.max(m, _num(s?.confidence, 0)), 0));
  const maxD = _clamp01(d.reduce((m, s) => Math.max(m, _num(s?.confidence, 0)), 0));
  const hasWhisper = w.length > 0 && maxW >= 0.45;
  const hasDifficult = d.length > 0 && maxD >= 0.4;

  // Base safe defaults
  const policy = {
    activateWhisperPath: hasWhisper,
    activateDifficultPath: hasDifficult,
    gateThreshDb: hasWhisper ? -68 : -52,
    gateRangeDepth: hasWhisper ? 12 : 24, // shallower gate for whispers
    nrFloorDb: hasWhisper ? -78 : -68,
    whisperLiftDb: hasWhisper ? Math.round(8 + maxW * 14) : 0,
    protectConsonants: true,
    overGateProtection: true,
    formantBoost: hasWhisper ? Math.min(4, 1.5 + maxW * 2.5) : 0,
    confidence: Math.max(maxW, maxD),
    autoApplySafe: maxW >= 0.55 || maxD >= 0.6,
    notes: [],
  };

  if (hasWhisper) {
    policy.notes.push(
      `Detected ${w.length} likely faint-speech region(s) (peak conf ${(maxW * 100).toFixed(0)}%). ` +
      'Using shallower gating and in-region lift — not inventing words.',
    );
  }
  if (hasDifficult) {
    policy.notes.push(
      `Detected ${d.length} hard-to-hear speech zone(s). Prefer conservative isolation over aggressive NR.`,
    );
  }
  if (globalCtx.snrDb != null && globalCtx.snrDb < 6) {
    policy.notes.push('Very low SNR: prefer Forensic/Surveillance presets with manual review.');
    policy.autoApplySafe = false;
  }
  return policy;
}

export default {
  whisperFrameConfidence,
  unvoicedWhisperConfidence,
  faintSpeechConfidence,
  difficultSpeechConfidence,
  detectWhisperRegions,
  whisperProcessingPolicy,
};
