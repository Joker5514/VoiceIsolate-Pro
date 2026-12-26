/**
 * VoiceIsolate Pro — post-Process session stats (Layer 2: Core)
 *
 * Level-invariant, reference-free estimates from 50 ms frame energies of the
 * original (o), the processed stem (p) and the removed stem (r; o - p when
 * absent).
 *
 * Speech frames are defined from the ORIGINAL, never from the processed
 * stem (Dec 26 sound-truth fix). The previous definition took speech/gap
 * from p itself, so any processor that gated the gaps toward zero read
 * Voice 100 % / Noise 0 % / SNR at the clamp even when it had also removed
 * the whisper frames — destroyed frames simply stopped being "speech".
 *
 *   speech frames       Eo more than 6 dB above o's between-phrase level
 *                       (mean of o's quietest 30 % of frames)
 *   rawVoicePct         speech-locked share of p over those frames' gaps:
 *                       (mean(Ep) - gapP) / mean(Ep), gapP = Ep on o-gap frames
 *   speechRetentionPct  per-original-speech-frame presence in p: each frame
 *                       scores ((Ep/Eo) / qRef)^0.25 capped at 1, where qRef
 *                       is the 75th percentile of Ep/Eo over speech frames.
 *                       Uniform attenuation scores 100 (gain is not loss);
 *                       frames removed outright score 0, however faint they
 *                       were — faint frames count as much as loud ones.
 *   voicePct / clarityPct  min(rawVoicePct, speechRetentionPct): the
 *                       headline clarity number is retention-gated, so
 *                       destroying speech drags it down instead of raising it.
 *   whisperRetentionPct min(energyRetentionPct, speechRetentionPct): energy
 *                       retention alone hid faint-frame destruction (their
 *                       energy is tiny); presence alone ignores level loss.
 *   energyRetentionPct  100 * (1 - speech-locked energy in r / in o).
 *   snrDb               p's original-speech frames above p's o-gap frames,
 *                       capped at 40 dB (a defensible ceiling for an estimate).
 *   noiseReductionDb    snrDb minus the same measure on o (>= 0)
 *   destroyedSpeechWarning  true when speechRetentionPct < 70.
 *
 * Gain applied to the whole session, or to p alone, does not change them.
 * They are estimates, not a reference measurement: SI-SDR / STOI against a
 * clean reference remain the ground truth offline.
 *
 * measureExportLoudness() reports the exported file's integrated loudness
 * (ITU-R BS.1770-4) and 4x true peak. normalizeExportChannels() gains an
 * export to a loudness target (-16 LUFS default) under a true-peak ceiling
 * (-1.5 dBTP default) and reports what it actually applied.
 */
'use strict';

import { measureIntegratedLufs } from './Loudness.js';
import { limitTruePeak, measureTruePeak } from './TruePeakLimiter.js';

export const STATS_FRAME_SEC = 0.05;
export const SPEECH_MARGIN_DB = 6;
/** Between-phrase level = mean of the ORIGINAL's quietest 30 % of frames. */
export const GAP_QUANTILE = 0.3;
/** Displayed SNR ceiling: beyond this the estimate is not defensible. */
export const SNR_CEILING_DB = 40;
/** Below this presence retention the UI must warn about destroyed speech. */
export const DESTROYED_SPEECH_RETENTION_PCT = 70;
export const EXPORT_TARGET_LUFS = -16;
export const EXPORT_TRUE_PEAK_DB = -1.5;

const clampDb = (v) => Math.max(-40, Math.min(SNR_CEILING_DB, v));
const ratioDb = (a, b) => clampDb(10 * Math.log10(Math.max(a, 1e-20) / Math.max(b, 1e-20)));
const clampPct = (v) => Math.max(0, Math.min(100, v));

/**
 * Presence retention of original-defined speech frames in a processed stem,
 * from per-frame energies. Shared shape with the GTCRN cascade guard.
 * @param {ArrayLike<number>} Eo original frame energies
 * @param {ArrayLike<number>} Ep processed frame energies
 * @param {boolean[]} isSpeech original-defined speech mask
 * @returns {number|null} 0..100, null when there are no speech frames
 */
export function speechPresenceRetentionPct(Eo, Ep, isSpeech) {
  const ratios = [];
  for (let i = 0; i < isSpeech.length; i++) {
    if (isSpeech[i] && Eo[i] > 0) ratios.push(Math.max(0, Ep[i]) / Eo[i]);
  }
  if (!ratios.length) return null;
  const sorted = Float64Array.from(ratios).sort();
  const qRef = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
  if (!(qRef > 0)) return 0;
  let sum = 0;
  for (const q of ratios) sum += Math.min(1, (q / qRef) ** 0.25);
  return clampPct((100 * sum) / ratios.length);
}

/** Original-defined speech mask + gap level from original frame energies. */
export function originalSpeechMask(Eo) {
  const n = Eo.length;
  const sorted = Float64Array.from(Eo).sort();
  const lowQ = sorted[Math.floor((n - 1) * GAP_QUANTILE)];
  let gapSum = 0;
  let gapN = 0;
  for (let i = 0; i < n; i++) {
    if (Eo[i] <= lowQ) { gapSum += Eo[i]; gapN++; }
  }
  const gap = gapN ? gapSum / gapN : 0;
  const thr = gap * 10 ** (SPEECH_MARGIN_DB / 10);
  const mask = new Array(n);
  for (let i = 0; i < n; i++) mask[i] = Eo[i] > thr && Eo[i] > 1e-12;
  return { mask, gap, threshold: thr };
}

/**
 * Stats from per-frame mean energies (equal-length arrays).
 * @param {ArrayLike<number>} Eo original
 * @param {ArrayLike<number>} Ep processed stem
 * @param {ArrayLike<number>} Er removed stem
 */
export function statsFromFrames(Eo, Ep, Er) {
  const n = Math.min(Eo.length, Ep.length, Er.length);
  const empty = {
    voicePct: null, clarityPct: null, rawVoicePct: null, noisePct: null,
    snrDb: null, snrInDb: null, noiseReductionDb: null,
    whisperRetentionPct: null, speechRetentionPct: null,
    energyRetentionPct: null, speechFraction: 0,
    destroyedSpeechWarning: false, warning: null,
  };
  if (n < 4) return empty;
  const { mask, gap: gapO } = originalSpeechMask(
    Eo.length === n ? Eo : Float64Array.from({ length: n }, (_, i) => Eo[i]),
  );
  let sp = 0;
  let spP = 0; let spO = 0; let spR = 0;
  let gpP = 0; let gpO = 0; let gpR = 0;
  let totalP = 0;
  for (let i = 0; i < n; i++) {
    totalP += Ep[i];
    if (mask[i]) {
      sp++; spP += Ep[i]; spO += Eo[i]; spR += Er[i];
    } else {
      gpP += Ep[i]; gpO += Eo[i]; gpR += Er[i];
    }
  }
  const ng = n - sp;
  if (!sp) return { ...empty, speechFraction: 0 };
  const retention = speechPresenceRetentionPct(Eo, Ep, mask);
  const destroyed = retention != null && retention < DESTROYED_SPEECH_RETENTION_PCT;
  const warning = destroyed
    ? `Speech loss detected: only ${retention.toFixed(0)}% of original speech frames survived processing.`
    : null;
  if (!ng) {
    // No between-phrase frames in the original: no SNR/noise claim, but
    // retention still gates the headline number.
    const voicePct = retention == null ? null : clampPct(retention);
    return {
      ...empty,
      voicePct,
      clarityPct: voicePct,
      rawVoicePct: 100,
      noisePct: voicePct == null ? null : 100 - voicePct,
      whisperRetentionPct: retention,
      speechRetentionPct: retention,
      speechFraction: 1,
      destroyedSpeechWarning: destroyed,
      warning,
    };
  }
  const meanP = totalP / n;
  const gapP = gpP / ng;
  const Sp = Math.max(0, spP / sp - gapP);
  const So = Math.max(0, spO / sp - gpO / ng);
  const Sr = Math.max(0, spR / sp - gpR / ng);
  const rawVoicePct = meanP > 0
    ? clampPct((100 * Math.max(0, meanP - gapP)) / meanP)
    : 0;
  const voicePct = retention == null ? rawVoicePct : Math.min(rawVoicePct, retention);
  const snrDb = ratioDb(Sp, gapP);
  const snrInDb = ratioDb(So, gapO);
  return {
    voicePct,
    clarityPct: voicePct,
    rawVoicePct,
    noisePct: 100 - voicePct,
    snrDb,
    snrInDb,
    noiseReductionDb: Math.max(0, snrDb - snrInDb),
    whisperRetentionPct: So > 0 && retention != null
      ? Math.min(clampPct(100 * (1 - Sr / So)), retention)
      : retention,
    speechRetentionPct: retention,
    energyRetentionPct: So > 0 ? clampPct(100 * (1 - Sr / So)) : null,
    speechFraction: sp / n,
    destroyedSpeechWarning: destroyed,
    warning,
  };
}

/**
 * Frame energies of o, p and r (r = o - p when null), then statsFromFrames().
 * @param {Float32Array} o
 * @param {Float32Array} p
 * @param {Float32Array|null} r
 * @param {number} sampleRate
 * @param {{ yieldFn?: () => Promise<void>, isStale?: () => boolean, chunkFrames?: number }} [opts]
 * @returns {Promise<object|null>} null when stale
 */
export async function computeStemStats(o, p, r, sampleRate, opts = {}) {
  const F = Math.max(32, Math.round((sampleRate || 48000) * STATS_FRAME_SEC));
  const len = Math.min(o.length, p.length, r ? r.length : Infinity);
  const frames = Math.floor(len / F);
  const Eo = new Float64Array(frames);
  const Ep = new Float64Array(frames);
  const Er = new Float64Array(frames);
  const chunk = opts.chunkFrames || 400;
  for (let f0 = 0; f0 < frames; f0 += chunk) {
    if (opts.isStale && opts.isStale()) return null;
    const f1 = Math.min(frames, f0 + chunk);
    for (let f = f0; f < f1; f++) {
      let eo = 0; let ep = 0; let er = 0;
      const base = f * F;
      for (let i = base; i < base + F; i++) {
        const ov = o[i]; const pv = p[i];
        const rv = r ? r[i] : ov - pv;
        eo += ov * ov; ep += pv * pv; er += rv * rv;
      }
      Eo[f] = eo / F; Ep[f] = ep / F; Er[f] = er / F;
    }
    if (opts.yieldFn && f1 < frames) await opts.yieldFn();
  }
  if (opts.isStale && opts.isStale()) return null;
  return statsFromFrames(Eo, Ep, Er);
}

/**
 * Gate threshold relative to the source/stem level. A fixed preset
 * threshold (Voice Clarity -58 dB) eats phrase tails on a quiet source
 * (-41 dB mean: tails 17+ dB under the mean sit below -58). The relative
 * threshold never rises above the preset; on quiet sources it drops to
 * 25 dB under the source level, floored at -70 dB.
 * @param {number} presetDb
 * @param {number} sourceLevelDb RMS level of the source/stem, dBFS
 * @returns {number}
 */
export function relativeGateThresholdDb(presetDb, sourceLevelDb) {
  const preset = Number.isFinite(presetDb) ? presetDb : -58;
  if (!Number.isFinite(sourceLevelDb)) return preset;
  return Math.max(-70, Math.min(preset, sourceLevelDb - 25));
}

/**
 * Integrated loudness and 4x true peak of an exported buffer.
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @returns {{ lufs: number|null, truePeakDb: number|null }}
 */
export function measureExportLoudness(channels, sampleRate) {
  if (!Array.isArray(channels) || !channels.length || !channels[0]?.length) {
    return { lufs: null, truePeakDb: null };
  }
  const lufsRaw = measureIntegratedLufs(channels, sampleRate);
  const tp = measureTruePeak(channels);
  return {
    lufs: Number.isFinite(lufsRaw) && lufsRaw > -70 ? lufsRaw : null,
    truePeakDb: tp > 0 ? 20 * Math.log10(tp) : null,
  };
}

/**
 * Gain export channels to a loudness target under a true-peak ceiling.
 * Returns NEW channel arrays (inputs untouched) plus an honest report:
 * applied gain, before/after LUFS, after true peak. Silence / unmeasurable
 * loudness is returned unchanged with applied:false. Gain is capped at
 * +/-24 dB so a near-silent stem is not blasted to full scale; when the
 * ceiling binds, afterLufs lands below target and says so.
 * @param {Float32Array[]} channels
 * @param {number} sampleRate
 * @param {{ targetLufs?: number, truePeakDb?: number, maxGainDb?: number,
 *           signal?: AbortSignal }} [opts]
 */
export async function normalizeExportChannels(channels, sampleRate, opts = {}) {
  const targetLufs = Number.isFinite(opts.targetLufs) ? opts.targetLufs : EXPORT_TARGET_LUFS;
  const ceilingDb = Number.isFinite(opts.truePeakDb)
    ? Math.min(opts.truePeakDb, EXPORT_TRUE_PEAK_DB)
    : EXPORT_TRUE_PEAK_DB;
  const maxGainDb = Number.isFinite(opts.maxGainDb) ? Math.abs(opts.maxGainDb) : 24;
  const before = measureExportLoudness(channels, sampleRate);
  if (before.lufs == null) {
    return {
      channels, applied: false, reason: 'loudness-unmeasurable',
      gainDb: 0, beforeLufs: null, afterLufs: null,
      truePeakDb: before.truePeakDb, targetLufs, ceilingDb,
    };
  }
  const gainDb = Math.max(-maxGainDb, Math.min(maxGainDb, targetLufs - before.lufs));
  const gain = 10 ** (gainDb / 20);
  const gained = channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i++) out[i] = ch[i] * gain;
    return out;
  });
  const limited = await limitTruePeak(gained, sampleRate, {
    ceilingDb, signal: opts.signal,
  });
  const after = measureExportLoudness(limited.channels, sampleRate);
  return {
    channels: limited.channels,
    applied: true,
    reason: limited.limited ? 'loudness-normalized+true-peak-limited' : 'loudness-normalized',
    gainDb,
    beforeLufs: before.lufs,
    afterLufs: after.lufs,
    truePeakDb: after.truePeakDb,
    targetLufs,
    ceilingDb,
    limited: limited.limited,
    maxReductionDb: limited.maxReductionDb,
  };
}

export default {
  computeStemStats, statsFromFrames, measureExportLoudness,
  normalizeExportChannels, relativeGateThresholdDb,
  speechPresenceRetentionPct, originalSpeechMask,
  STATS_FRAME_SEC, SPEECH_MARGIN_DB, SNR_CEILING_DB,
  EXPORT_TARGET_LUFS, EXPORT_TRUE_PEAK_DB,
};
