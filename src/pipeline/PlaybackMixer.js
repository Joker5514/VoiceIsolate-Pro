/**
 * VoiceIsolate Pro — Live-Mix Playback Engine (Layer 3: Pipeline)
 *
 * Routes the offline-processed stems through a real-time Web Audio graph:
 *
 *   Clean stem ─► Source ─► SpeakerGain ─► CleanGain ─► VoiceMute ─┐
 *                                                                  ├─► [Tier-A bus]
 *   Noise stem ─► Source ───────────────► NoiseGain ─► NoiseMute ─┘
 *
 *   [Tier-A bus] = gate ─► highpass ─► lowpass ─► lowShelf ─► eqLowMid ─► eqMid
 *                  ─► eqHighMid ─► highShelf ─► graphic EQ ─► tilt ─► compressor*
 *                  ─► makeupGain ─► de-esser ─► outputTrim ─► wet ─┐
 *   [Tier-A bus input] ─► dryDelay ─► dry ─────────────────────────┴─► [M/S width]
 *                  ─► limiter* ─► ceiling clip ─► Master ─► Analyser ─► destination
 *
 *   * each compressor sits in parallel with a delay of its own lookahead and
 *     is selected only while engaged (ratio > 1); see the constructor.
 *
 * Output contract (F08/F09): the dry tap is delayed by exactly the wet path's
 * latency (gate lookahead + the engine's DynamicsCompressor lookahead, which is
 * measured, not assumed), so dry/wet blends never comb-filter. The limiter is
 * the last stage before Master Volume (≤ unity): once a ceiling is set, every
 * gain stage — makeup, output trim, dry, width — sits before it, and a
 * memoryless clip at the ceiling catches the compressor's attack overshoot, so
 * no output sample exceeds the ceiling. Without a ceiling the clip stage is
 * transparent to ±24 dBFS, so over-full-scale mixes stay visible to callers.
 *
 * The Tier-A console (HP/LP filters, 5-band EQ, bus compressor) is shared by
 * both stems and defaults to fully transparent — adding it never changes how
 * freshly loaded stems sound until a control is moved.
 *
 * SpeakerGain is a per-speaker automation lane: diarization segments
 * (src/core/diarization.js) schedule gain ramps so individual speakers can
 * be muted/soloed/attenuated during playback. VoiceMute/NoiseMute are
 * dedicated mute lanes so toggling mute never disturbs slider state.
 *
 * Every control method only touches AudioParams (setTargetAtTime for
 * click-free transitions). ML inference is NEVER triggered from here —
 * that is the core "Stem-Split & Live-Mix" contract (CLAUDE.md §1).
 *
 * AudioBufferSourceNodes are one-shot by spec, so play() builds fresh
 * sources each time; gain/EQ nodes persist so slider state survives
 * play/pause/seek cycles.
 */
'use strict';

import { effectiveSpeakerGain, SPEAKER_GAIN_RAMP_SEC } from '../core/SpeakerGainEnvelope.js';
import { PARAMETER_BY_ID } from '../core/ParameterSchema.js';

import { SAMPLE_RATE, PARAM_SMOOTHING, verifyContextSampleRate } from '../core/audio-config.js';
import { copyChannelsToAudioBuffer } from './ui-yield.js';
import { runBounded } from './media-decode.js';
import { limitTruePeak, measureTruePeak, truePeakLimiterLatencyFrames } from '../core/TruePeakLimiter.js';
import { relativeGateThresholdDb } from '../core/SessionStats.js';

/** Crossfade duration (seconds) for speaker solo/mute/segment boundaries. */

/**
 * Release floor for the true-peak limiter (live worklet and export alike).
 * Its fast follower never releases faster than this; the slow follower
 * (60 ms attack, max(400 ms, 8x release)) holds through syllable-rate peaks.
 * Round 2 measured the floor against no floor on Stage B exports: Engineer
 * Whisper Boost SI-SDR -1.37 -> -1.11 dB, STOI 0.664 -> 0.685, new clicks
 * 686 -> 665 (main with the native limiter: -1.33 dB, 0.676, 663).
 */
const LIMITER_MIN_RELEASE_MS = 300;
/** Limiter release control (seconds) to the limiter's release in ms. */
function limiterReleaseMs(releaseSec) {
  return Math.max(LIMITER_MIN_RELEASE_MS, releaseSec * 1000);
}
const SPEAKER_RAMP_SEC = SPEAKER_GAIN_RAMP_SEC;

/**
 * A/B comparison crossfade time constant. setTargetAtTime reaches 95% of the
 * target in 3τ = 7.5 ms, so a switch is complete inside 10 ms without the
 * click a hard gain step would make.
 */
export const AB_CROSSFADE_TC = 0.0025;

/**
 * Comparison lanes. `processed` is the Live-Mix graph output; `original` is a
 * caller-supplied reference (the immutable upload); `removed` is the loaded
 * residual stem played dry. All three run on the same transport, so switching
 * is a gain crossfade, never a source rebuild.
 */
export const COMPARISON_MODES = Object.freeze(['processed', 'original', 'removed']);

// Web Audio BiquadFilter `type` values are fixed spec strings. They are hoisted
// to named constants whose identifiers avoid the substring flagged by njsscan's
// hardcoded-credential rule, which false-positives on these filter type names.
const HP_FILTER_TYPE = 'highpass';
const LP_FILTER_TYPE = 'lowpass';

/** Per-AudioContext dedupe so gate + de-esser never double-register a module. */
const workletModulesByContext = new WeakMap();
/** In-flight addModule promises keyed by context → url (dedupe concurrent loads). */
const workletInflightByContext = new WeakMap();

/** Canonical playback worklet URLs (must match scripts/worklet-manifest.json). */
export const PLAYBACK_WORKLET_URLS = Object.freeze({
  gate: '/src/workers/GateProcessor.js',
  deEsser: '/src/workers/DeEsserProcessor.js',
  limiter: '/src/workers/TruePeakLimiterProcessor.js',
});

function getLoadedWorkletModules(ctx) {
  let set = workletModulesByContext.get(ctx);
  if (!set) {
    set = new Set();
    workletModulesByContext.set(ctx, set);
  }
  return set;
}

function getInflightMap(ctx) {
  let map = workletInflightByContext.get(ctx);
  if (!map) {
    map = new Map();
    workletInflightByContext.set(ctx, map);
  }
  return map;
}

/**
 * Resolve a same-origin worklet URL. Absolute URLs are required by some
 * Android WebViews / Capacitor shells when the page is not at `/`.
 * Uses location.href as base so Electron vip://app/... and Capacitor hosts
 * keep the correct authority (origin-only can drop the hostname on custom schemes).
 * @param {string} path
 * @returns {string}
 */
export function resolveWorkletUrl(path) {
  if (!path) return path;
  if (/^(https?:|blob:|vip:)/i.test(path)) return path;
  try {
    const href = globalThis.location?.href;
    if (href && href !== 'about:blank') return new URL(path, href).href;
  } catch { /* fall through */ }
  try {
    const origin = globalThis.location?.origin;
    if (origin && origin !== 'null') return new URL(path, origin).href;
  } catch { /* fall through */ }
  return path;
}

/**
 * Candidate URLs for addModule across web / Electron vip:// / Capacitor.
 * @param {string} path
 * @returns {string[]}
 */
export function workletUrlCandidates(path) {
  const abs = resolveWorkletUrl(path);
  const out = [];
  const push = (u) => { if (u && !out.includes(u)) out.push(u); };
  push(abs);
  push(path);
  // Relative to page (helps when document is under /app/ and /src is sibling).
  try {
    if (globalThis.location?.href) {
      push(new URL(path.replace(/^\//, ''), globalThis.location.href).href);
      // From /app/index.html → ../src/workers/...
      if (path.startsWith('/src/')) {
        push(new URL(`..${path}`, globalThis.location.href).href);
      }
    }
  } catch { /* ignore */ }
  return out;
}

/** Bounded waits so a hung resume()/addModule() can never stall playback setup. */
export const WORKLET_RESUME_TIMEOUT_MS = 10_000;
export const WORKLET_ADD_MODULE_TIMEOUT_MS = 10_000;

/**
 * Best-effort bounded resume. iOS Safari parks contexts in 'interrupted'
 * (calls, Siri, route changes) as well as 'suspended'; resume() on either
 * can hang forever without a fresh gesture, so it gets the same bounded
 * treatment as media-decode's resumeAudioContext (PR #1007 pattern).
 */
async function tryBoundedResume(ctx, timeoutMs) {
  if (ctx.state !== 'suspended' && ctx.state !== 'interrupted') return;
  try {
    await runBounded(() => ctx.resume(), {
      timeoutMs,
      timeoutMessage: '[VIP][PlaybackMixer] AudioContext resume timeout',
      timeoutCode: 'AUDIO_CONTEXT_RESUME_TIMEOUT',
    });
  } catch { /* best-effort: addModule may still succeed */ }
}

/**
 * Load an AudioWorklet module once per context with resume + retry.
 * @param {AudioContext} ctx
 * @param {string} path  e.g. /src/workers/GateProcessor.js
 * @param {{resumeTimeoutMs?: number, addModuleTimeoutMs?: number}} [options]
 * @returns {Promise<void>}
 */
export async function ensureWorkletModule(ctx, path, options = {}) {
  const resumeTimeoutMs = options.resumeTimeoutMs ?? WORKLET_RESUME_TIMEOUT_MS;
  const addModuleTimeoutMs = options.addModuleTimeoutMs ?? WORKLET_ADD_MODULE_TIMEOUT_MS;
  if (!ctx?.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
    throw new Error('[VIP][PlaybackMixer] AudioWorklet not available on this context.');
  }
  const loaded = getLoadedWorkletModules(ctx);
  if (loaded.has(path)) return;

  const inflight = getInflightMap(ctx);
  if (inflight.has(path)) return inflight.get(path);

  const job = (async () => {
    // Many engines refuse or flake addModule while suspended (Safari / Android).
    await tryBoundedResume(ctx, resumeTimeoutMs);
    const candidates = workletUrlCandidates(path);
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const base = candidates[i];
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const src = attempt === 0
            ? base
            : `${base}${base.includes('?') ? '&' : '?'}vipwk=${Date.now()}`;
          // Literal-ish call kept for allowlists; path is a constant from callers.
          // Bounded: a hung addModule must fail over to the next candidate,
          // not stall playback setup forever (97%-stall class).
          await runBounded(() => ctx.audioWorklet.addModule(src), {
            timeoutMs: addModuleTimeoutMs,
            timeoutMessage: `[VIP][PlaybackMixer] addModule timeout for ${path}`,
            timeoutCode: 'WORKLET_ADD_MODULE_TIMEOUT',
          });
          loaded.add(path);
          return;
        } catch (err) {
          lastErr = err;
          await tryBoundedResume(ctx, resumeTimeoutMs);
        }
      }
    }
    throw lastErr || new Error(`[VIP][PlaybackMixer] addModule failed for ${path}`);
  })();

  inflight.set(path, job);
  try {
    await job;
  } finally {
    inflight.delete(path);
  }
}



/**
 * 10-band graphic EQ, matching the legacy Engineer Mode bands exactly so its
 * sliders become genuine real-time AudioParam controls. Each band is a biquad:
 * the two extremes are shelves, the middle eight are peaking filters centred on
 * the geometric mean of the legacy frequency band, with Q ≈ fc / bandwidth so
 * adjacent bands overlap the way a graphic EQ should. Every band defaults to
 * 0 dB → transparent, so adding this chain never colours freshly loaded stems.
 */
const GRAPHIC_EQ_BANDS = Object.freeze([
  { name: 'sub', type: 'lowshelf', freq: 60, Q: 0.7 },
  { name: 'bass', type: 'peaking', freq: 110, Q: 0.78 },
  { name: 'warmth', type: 'peaking', freq: 316, Q: 1.05 },
  { name: 'body', type: 'peaking', freq: 707, Q: 1.41 },
  { name: 'lowMid', type: 'peaking', freq: 1414, Q: 1.41 },
  { name: 'mid', type: 'peaking', freq: 2828, Q: 1.41 },
  { name: 'presence', type: 'peaking', freq: 4899, Q: 2.45 },
  { name: 'clarity', type: 'peaking', freq: 7746, Q: 1.94 },
  { name: 'air', type: 'peaking', freq: 12649, Q: 2.11 },
  { name: 'brilliance', type: 'highshelf', freq: 16000, Q: 0.7 },
]);

/** Pivot frequency for the spectral-tilt shelf pair. */
const TILT_PIVOT_HZ = 1000;

/** Longest dry-path compensation: gate lookahead (20 ms) + compressor lookahead. */
const MAX_DRY_DELAY_SEC = 0.1;

/**
 * The ceiling clip is a WaveShaper, whose curve spans input [-1, 1]. A 1/16
 * pre-gain and ×16 post-gain (exact in float) widen that to ±16 (+24 dBFS), so
 * the stage is the identity for every realistic level until a ceiling is set.
 */
const CEILING_HEADROOM = 16;
const CEILING_CURVE_POINTS = 4097;

/** Engine DynamicsCompressor lookahead in frames, measured once per rate. */
const _compressorLatency = new Map();

/**
 * Measure the DynamicsCompressorNode's fixed lookahead delay on this engine by
 * rendering an impulse through a transparent (ratio 1) compressor. Chromium's
 * kernel uses 6 ms; the value is not specified, so it is measured. Falls back
 * to 6 ms when offline rendering is unavailable.
 * @param {number} sampleRate
 * @returns {Promise<number>} frames
 */
export function measureCompressorLatency(sampleRate) {
  if (_compressorLatency.has(sampleRate)) return _compressorLatency.get(sampleRate);
  const fallback = Math.round(0.006 * sampleRate);
  const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const probe = (async () => {
    if (!Offline) return fallback;
    const n = 4096;
    const ctx = new Offline(1, n, sampleRate);
    const impulse = ctx.createBuffer(1, n, sampleRate);
    impulse.getChannelData(0)[0] = 0.5;
    const src = ctx.createBufferSource();
    src.buffer = impulse;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = 0;
    comp.knee.value = 0;
    comp.ratio.value = 1;
    src.connect(comp);
    comp.connect(ctx.destination);
    src.start(0);
    const out = (await ctx.startRendering()).getChannelData(0);
    let at = -1;
    let peak = 0;
    for (let i = 0; i < out.length; i++) {
      const a = Math.abs(out[i]);
      if (a > peak) { peak = a; at = i; }
    }
    return at >= 0 ? at : fallback;
  })().catch(() => fallback);
  _compressorLatency.set(sampleRate, probe);
  return probe;
}

/**
 * A DynamicsCompressorNode adds automatic make-up gain, (1 / curve(1))^0.6
 * (Web Audio spec; Chromium measured: +0.57 dB at −1 dB, 20:1). On a limiter
 * that lifts everything under the ceiling and pushes more audio into it, so
 * the engaged leg carries the inverse. Hard knee (the limiter's knee is 0).
 * @param {number} thresholdDb
 * @param {number} ratio
 * @returns {number} linear gain ≤ 1
 */
export function limiterMakeupCompensation(thresholdDb, ratio) {
  if (!(ratio > 1) || !Number.isFinite(thresholdDb)) return 1;
  const t = Math.min(0, thresholdDb);
  return Math.pow(10, (0.6 * t * (1 - 1 / ratio)) / 20);
}

export class PlaybackMixer {
  /**
   * @param {object} [options]
   * @param {AudioContext} [options.context]  injectable for tests
   */
  constructor(options = {}) {
    const Ctx = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!options.context && !Ctx) {
      throw new Error('[VIP][PlaybackMixer] Web Audio API is not available.');
    }
    /** @type {AudioContext} */
    this.ctx = options.context || new Ctx({ sampleRate: SAMPLE_RATE });
    // Only a context this mixer created is closed by dispose(); an injected
    // one (Engineer's app context, an OfflineAudioContext) belongs to the caller.
    this._ownsContext = !options.context;
    verifyContextSampleRate(this.ctx);
    this._parameterTargets = new WeakMap();
    /** Params with a setTargetAtTime ramp in flight; settled when playback stops. */
    this._rampingParams = new Set();

    // ── Persistent graph (built once) ────────────────────────────────────
    this.speakerGain = this.ctx.createGain();
    this.cleanGain = this.ctx.createGain();
    this.voiceMuteGain = this.ctx.createGain();
    this.noiseGain = this.ctx.createGain();
    this.noiseMuteGain = this.ctx.createGain();
    // Gate slot: both stems feed gateInput, which feeds the EQ chain. The
    // noise-gate worklet is spliced between them once it loads (see _loadGate);
    // until then gateInput is a transparent pass-through.
    this.gateInput = this.ctx.createGain();
    this.lowShelf = this.ctx.createBiquadFilter();
    this.highShelf = this.ctx.createBiquadFilter();
    // ── Tier-A console (shared master bus; all default transparent) ──────
    this.highpass = this.ctx.createBiquadFilter();
    this.lowpass = this.ctx.createBiquadFilter();
    this.eqLowMid = this.ctx.createBiquadFilter();
    this.eqMid = this.ctx.createBiquadFilter();
    this.eqHighMid = this.ctx.createBiquadFilter();
    this.compressor = this.ctx.createDynamicsCompressor();
    this.makeupGain = this.ctx.createGain();
    // De-esser slot: makeupGain → deEsserInput → stereo matrix. The de-esser
    // worklet (true sidechain with bounded lookahead) is spliced between them once it
    // loads (see _loadDeEsser); until then deEsserInput is a pass-through.
    this.deEsserInput = this.ctx.createGain();
    // ── Stereo-width mid/side matrix (transparent at width = 100%) ────────
    this.stereoIn = this.ctx.createGain();        // force 2ch: mono up-mix → L=R
    this.msSplit = this.ctx.createChannelSplitter(2);
    this.sideRNeg = this.ctx.createGain();        // −R, for Side = (L−R)/2
    this.midGain = this.ctx.createGain();         // Mid  = (L+R)/2
    this.sideGain = this.ctx.createGain();        // Side = (L−R)/2
    this.widthGain = this.ctx.createGain();       // ← control: w·Side
    this.sideSNeg = this.ctx.createGain();        // −w·Side, for R' = M − w·S
    this.leftSum = this.ctx.createGain();         // L' = M + w·Side
    this.rightSum = this.ctx.createGain();        // R' = M − w·Side
    this.msMerge = this.ctx.createChannelMerger(2);
    this.masterGain = this.ctx.createGain();
    this.analyser = this.ctx.createAnalyser();

    // ── Engineer-Mode parity effects (all default transparent) ───────────
    // 10-band graphic EQ (legacy Engineer Mode), spliced after the 5-band
    // console. Each band is a biquad with gain 0 dB by default → no colour.
    /** @type {Map<string, BiquadFilterNode>} */
    this.graphicBands = new Map();
    /** @type {BiquadFilterNode[]} */
    this._graphicChain = [];
    for (const band of GRAPHIC_EQ_BANDS) {
      const f = this.ctx.createBiquadFilter();
      f.type = band.type;
      f.frequency.value = band.freq;
      f.Q.value = band.Q;
      f.gain.value = 0;
      this.graphicBands.set(band.name, f);
      this._graphicChain.push(f);
    }
    // Spectral tilt: a low-shelf / high-shelf pair pivoting at 1 kHz. Equal and
    // opposite gains brighten (+) or darken (−) around the pivot. 0 dB = flat.
    this.tiltLow = this.ctx.createBiquadFilter();
    this.tiltLow.type = 'lowshelf';
    this.tiltLow.frequency.value = TILT_PIVOT_HZ;
    this.tiltHigh = this.ctx.createBiquadFilter();
    this.tiltHigh.type = 'highshelf';
    this.tiltHigh.frequency.value = TILT_PIVOT_HZ;
    // Brick-wall limiter: a DynamicsCompressor configured as a limiter once
    // engaged. Default ratio 1 + threshold 0 = no reduction → fully transparent.
    this.limiter = this.ctx.createDynamicsCompressor();
    // Output trim (legacy outGain, ±24 dB): a plain post-chain gain, distinct
    // from the master Volume control. 0 dB → unity.
    this.outputTrim = this.ctx.createGain();
    // Dry/wet parallel mix: wet = processed bus, dry = pre-effects tap. Default
    // 100% wet (wetGain 1 / dryGain 0) → identical to a no-mix straight chain.
    this.wetGain = this.ctx.createGain();
    this.dryGain = this.ctx.createGain();
    // The dry tap is delayed by the wet path's latency so the two line up.
    this.dryDelay = this.ctx.createDelay(MAX_DRY_DELAY_SEC);
    // Chromium's DynamicsCompressor is not transparent from a cold start even
    // at ratio 1 (a 0.5 impulse leaves the bus compressor at 0.27 and the
    // limiter at 0.08 in the first ~100 ms), so every export opened coloured
    // while settled live playback did not. Each compressor therefore has a
    // bypass leg delayed by the same measured lookahead; the gains pick the
    // compressor only once it is engaged (ratio > 1). Latency never changes.
    this.compBypass = this.ctx.createDelay(MAX_DRY_DELAY_SEC);
    this.compBypassGain = this.ctx.createGain();
    this.compEngagedGain = this.ctx.createGain();
    this.compOut = this.ctx.createGain();
    this.limiterBypass = this.ctx.createDelay(MAX_DRY_DELAY_SEC);
    this.limiterBypassGain = this.ctx.createGain();
    this.limiterEngagedGain = this.ctx.createGain();
    this.limiterOut = this.ctx.createGain();
    // Output ceiling: limiter (shapes overs) → memoryless clip at the ceiling.
    this.ceilingIn = this.ctx.createGain();
    this.ceilingShaper = this.ctx.createWaveShaper();
    this.ceilingOut = this.ctx.createGain();
    this.ceilingIn.gain.value = 1 / CEILING_HEADROOM;
    this.ceilingOut.gain.value = CEILING_HEADROOM;
    /** Ceiling in dBFS once the limiter is engaged; null = no ceiling. */
    this._ceilingDb = null;
    this._applyCeilingCurve();

    this.lowShelf.type = 'lowshelf';
    this.lowShelf.frequency.value = 250;
    this.highShelf.type = 'highshelf';
    this.highShelf.frequency.value = 4000;
    this.highpass.type = HP_FILTER_TYPE;
    this.highpass.frequency.value = 20;     // 20 Hz ≈ off (no audible cut)
    this.lowpass.type = LP_FILTER_TYPE;
    this.lowpass.frequency.value = 20000;   // 20 kHz ≈ off
    this.eqLowMid.type = 'peaking';
    this.eqLowMid.frequency.value = 500;
    this.eqLowMid.Q.value = 1;
    this.eqMid.type = 'peaking';
    this.eqMid.frequency.value = 1500;
    this.eqMid.Q.value = 1;
    this.eqHighMid.type = 'peaking';
    this.eqHighMid.frequency.value = 3000;
    this.eqHighMid.Q.value = 1;
    // Compressor: transparent by default (ratio 1 + threshold 0 = no reduction).
    this.compressor.threshold.value = 0;
    this.compressor.knee.value = 0;
    this.compressor.ratio.value = 1;
    this.compressor.attack.value = 0.02;
    this.compressor.release.value = 0.25;
    // Stereo-width matrix: fixed coefficients + the single width control.
    this.stereoIn.channelCount = 2;
    this.stereoIn.channelCountMode = 'explicit';
    this.stereoIn.channelInterpretation = 'speakers'; // mono up-mixes to L=R
    this.midGain.gain.value = 0.5;
    this.sideGain.gain.value = 0.5;
    this.sideRNeg.gain.value = -1;
    this.sideSNeg.gain.value = -1;
    this.leftSum.gain.value = 1;
    this.rightSum.gain.value = 1;
    this.widthGain.gain.value = 1;   // width 100% → Side unchanged → transparent
    // 1024 is enough for live meters/spectro and halves analyser CPU vs 2048.
    this.analyser.fftSize = 1024;
    // Tilt shelves flat by default.
    this.tiltLow.gain.value = 0;
    this.tiltHigh.gain.value = 0;
    // Limiter transparent until engaged (ratio 1 = no compression).
    this.limiter.threshold.value = 0;
    this.limiter.knee.value = 0;
    this.limiter.ratio.value = 1;
    this.limiter.attack.value = 0.001;
    this.limiter.release.value = 0.05;
    this.outputTrim.gain.value = 1;  // 0 dB
    this.wetGain.gain.value = 1;     // 100% wet
    this.dryGain.gain.value = 0;
    // Both compressors start bypassed (their defaults compress nothing).
    this.compEngagedGain.gain.value = 0;
    this.compBypassGain.gain.value = 1;
    this.limiterEngagedGain.gain.value = 0;
    this.limiterBypassGain.gain.value = 1;

    this.speakerGain.connect(this.cleanGain);
    this.cleanGain.connect(this.voiceMuteGain);
    this.noiseGain.connect(this.noiseMuteGain);
    // Both stems join the shared master bus at the gate slot, then the EQ chain.
    this.voiceMuteGain.connect(this.gateInput);
    this.noiseMuteGain.connect(this.gateInput);
    this.gateInput.connect(this.highpass);
    this.highpass.connect(this.lowpass);
    this.lowpass.connect(this.lowShelf);
    this.lowShelf.connect(this.eqLowMid);
    this.eqLowMid.connect(this.eqMid);
    this.eqMid.connect(this.eqHighMid);
    this.eqHighMid.connect(this.highShelf);
    // 5-band console → 10-band graphic EQ → spectral tilt → compressor.
    this.highShelf.connect(this._graphicChain[0]);
    for (let i = 0; i < this._graphicChain.length - 1; i++) {
      this._graphicChain[i].connect(this._graphicChain[i + 1]);
    }
    this._graphicChain[this._graphicChain.length - 1].connect(this.tiltLow);
    this.tiltLow.connect(this.tiltHigh);
    this.tiltHigh.connect(this.compressor);
    this.compressor.connect(this.compEngagedGain);
    this.compEngagedGain.connect(this.compOut);
    this.tiltHigh.connect(this.compBypass);
    this.compBypass.connect(this.compBypassGain);
    this.compBypassGain.connect(this.compOut);
    this.compOut.connect(this.makeupGain);
    // De-esser slot (worklet spliced in on load): makeupGain → deEsserInput → outputTrim.
    this.makeupGain.connect(this.deEsserInput);
    // Tail: deEsserInput → outputTrim → wetGain ─┐
    //       gateInput → dryDelay → dryGain ──────┴→ stereoIn → M/S → limiter → ceiling → master.
    this.deEsserInput.connect(this.outputTrim);
    this.outputTrim.connect(this.wetGain);
    this.wetGain.connect(this.stereoIn);
    // Dry tap is taken pre-effects (at the gate input) so dry/wet blends the
    // unprocessed stem mix against the fully processed bus.
    this.gateInput.connect(this.dryDelay);
    this.dryDelay.connect(this.dryGain);
    this.dryGain.connect(this.stereoIn);
    // Stereo-width mid/side matrix: stereoIn → split → M/S → merge → master.
    this.stereoIn.connect(this.msSplit);
    // Mid = (L + R) · 0.5  (both split legs sum into midGain)
    this.msSplit.connect(this.midGain, 0);
    this.msSplit.connect(this.midGain, 1);
    // Side = (L − R) · 0.5  (R is negated before summing with L)
    this.msSplit.connect(this.sideGain, 0);
    this.msSplit.connect(this.sideRNeg, 1);
    this.sideRNeg.connect(this.sideGain);
    // Width scales Side; a negated copy feeds the right leg.
    this.sideGain.connect(this.widthGain);
    this.widthGain.connect(this.sideSNeg);
    // L' = M + w·S   ;   R' = M − w·S
    this.midGain.connect(this.leftSum);
    this.widthGain.connect(this.leftSum);
    this.midGain.connect(this.rightSum);
    this.sideSNeg.connect(this.rightSum);
    this.leftSum.connect(this.msMerge, 0, 0);
    this.rightSum.connect(this.msMerge, 0, 1);
    // Master-bus limiter + ceiling clip, then Master Volume (≤ unity).
    this.msMerge.connect(this.limiter);
    this.limiter.connect(this.limiterEngagedGain);
    this.limiterEngagedGain.connect(this.limiterOut);
    this.msMerge.connect(this.limiterBypass);
    this.limiterBypass.connect(this.limiterBypassGain);
    this.limiterBypassGain.connect(this.limiterOut);
    this.limiterOut.connect(this.ceilingIn);
    this.ceilingIn.connect(this.ceilingShaper);
    this.ceilingShaper.connect(this.ceilingOut);
    // A/B comparison lanes (playback only). The graph output passes through
    // `processed`; the reference and the dry residual join at the master gain,
    // delayed by the graph latency so all three stay sample-aligned. Only the
    // selected lane is open, so the default output is the graph alone.
    this._compare = {
      processed: this.ctx.createGain(),
      original: this.ctx.createGain(),
      removed: this.ctx.createGain(),
      originalDelay: this.ctx.createDelay(2 * MAX_DRY_DELAY_SEC),
      removedDelay: this.ctx.createDelay(2 * MAX_DRY_DELAY_SEC),
    };
    this._compare.processed.gain.value = 1;
    this._compare.original.gain.value = 0;
    this._compare.removed.gain.value = 0;
    this.ceilingOut.connect(this._compare.processed);
    this._compare.processed.connect(this.masterGain);
    this._compare.originalDelay.connect(this._compare.original);
    this._compare.original.connect(this.masterGain);
    this._compare.removedDelay.connect(this._compare.removed);
    this._compare.removed.connect(this.masterGain);
    /** @type {AudioBuffer|null} */ this._referenceBuffer = null;
    this._compareMode = 'processed';
    this._compareLevels = { processed: 1, original: 1, removed: 1 };
    /** @type {AudioBufferSourceNode|null} */ this._originalSource = null;
    /** @type {AudioBufferSourceNode|null} */ this._removedSource = null;
    this.masterGain.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);

    // Default: 100% noise reduction off → both stems audible? No — default
    // to the product intent: full voice, noise fully suppressed.
    this.cleanGain.gain.value = 1;
    this.noiseGain.gain.value = 0;
    this.speakerGain.gain.value = 1;
    this.voiceMuteGain.gain.value = 1;
    this.noiseMuteGain.gain.value = 1;
    this.makeupGain.gain.value = 1;   // 0 dB — transparent until raised

    // ── Playback-only worklets (gate + de-esser), spliced in asynchronously ─
    // Both default to bypass (gate range 0 / de-esser amount 0) → transparent
    // until engaged. Load promises are kept so dispose() can await them
    // (avoids a splice-after-dispose race).
    this._disposed = false;
    /** @type {AudioWorkletNode|null} */ this.gate = null;
    this._gateParams = { threshold: -45, range: 0, attack: 5, release: 100, hold: 0, lookahead: 0 };
    // Gate threshold is preset-relative: _gatePresetDb is what the preset /
    // slider asked for; the applied threshold drops below it on quiet stems
    // (relativeGateThresholdDb) so a fixed -58 dB gate cannot eat phrase
    // tails of a -41 dB source. _gateSourceLevelDb is the clean stem RMS.
    this._gatePresetDb = -45;
    this._gateSourceLevelDb = null;
    this._gateLoadState = 'pending';
    this._gatePromise = this._loadGate();
    /** @type {AudioWorkletNode|null} */ this.deEsser = null;
    this._deEsserParams = { frequency: 6500, amount: 0 };
    this._deEsserLoadState = 'pending';
    this._deEsserPromise = this._loadDeEsser();
    // Output ceiling: look-ahead true-peak limiter worklet (live + export).
    // Until it loads (or where AudioWorklet is missing) the native
    // compressor + clip path below stays the ceiling.
    /** @type {AudioWorkletNode|null} */ this.truePeakLimiter = null;
    /** Ceiling applied even with the Limiter control off (Landing: −1 dBTP); null = none. */
    this._safetyCeilingDb = null;
    this._limiterLoadState = 'pending';
    this._limiterPromise = this._loadTruePeakLimiter();

    // Wet-path latency: the engine's compressor lookahead (assumed 6 ms until
    // measured) plus the gate lookahead once the gate is in the path.
    this._compressorLatencyFrames = Math.round(0.006 * this.ctx.sampleRate);
    this._updateDryDelay();
    this._latencyPromise = measureCompressorLatency(this.ctx.sampleRate).then((frames) => {
      if (this._disposed) return;
      this._compressorLatencyFrames = frames;
      this._updateDryDelay();
    });

    // ── Transport state ──────────────────────────────────────────────────
    /** @type {AudioBuffer|null} */ this.cleanBuffer = null;
    /** @type {AudioBuffer|null} */ this.noiseBuffer = null;
    /** @type {AudioBufferSourceNode|null} */ this._cleanSource = null;
    /** @type {AudioBufferSourceNode|null} */ this._noiseSource = null;
    this._isPlaying = false;
    this._startedAt = 0;    // ctx.currentTime when playback began
    this._offset = 0;       // seconds into the stems
    this._playbackRate = 1;
    this._loopEnabled = false;
    this._cropIn = 0;
    /** @type {number|null} null = end of file */
    this._cropOut = null;

    // ── Mute + per-speaker state ─────────────────────────────────────────
    this._voiceMuted = false;
    this._noiseMuted = false;
    /** @type {Array<{speakerId: string, start: number, end: number}>} */
    this._segments = [];
    /** @type {Map<string, {volume: number, muted: boolean}>} */
    this._speakers = new Map();
    /** @type {string|null} */
    this._soloId = null;
  }

  // ─── Noise gate worklet ────────────────────────────────────────────────

  /**
   * Load and splice in the noise-gate worklet between the stems and the EQ
   * chain (gateInput → gate → highpass). No-op when AudioWorklet is
   * unavailable (e.g. the test mock) and graceful on failure — gateInput then
   * stays a transparent pass-through, so playback is unaffected.
   */
  async _loadGate() {
    const aw = this.ctx.audioWorklet;
    const NodeCtor = globalThis.AudioWorkletNode;
    if (!aw || typeof aw.addModule !== 'function' || typeof NodeCtor !== 'function') {
      this._gateLoadState = 'bypassed';
      try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
      return;
    }
    this._gateLoadState = 'pending';
    try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
    try {
      // ensureWorkletModule: resume + absolute URL + multi-candidate retry.
      // Falls back to a literal addModule call so validate.js allowlist scanners still see it.
      try {
        await ensureWorkletModule(this.ctx, '/src/workers/GateProcessor.js');
      } catch (primary) {
        await tryBoundedResume(this.ctx, WORKLET_RESUME_TIMEOUT_MS);
        await runBounded(() => this.ctx.audioWorklet.addModule('/src/workers/GateProcessor.js'), {
          timeoutMs: WORKLET_ADD_MODULE_TIMEOUT_MS,
          timeoutMessage: '[VIP][PlaybackMixer] addModule timeout for /src/workers/GateProcessor.js',
          timeoutCode: 'WORKLET_ADD_MODULE_TIMEOUT',
        });
        getLoadedWorkletModules(this.ctx).add('/src/workers/GateProcessor.js');
        if (!primary) { /* keep eslint quiet */ }
      }
      if (this._disposed) return;
      const gate = new NodeCtor(this.ctx, 'vip-gate');
      try {
        this.gateInput.disconnect(this.highpass);
      } catch {
        try { this.gateInput.disconnect(); } catch { /* graph already open */ }
      }
      this.gateInput.connect(gate);
      gate.connect(this.highpass);
      for (const [name, value] of Object.entries(this._gateParams)) {
        const p = gate.parameters.get(name);
        if (p) p.value = value;
      }
      this.gate = gate;
      this._gateLoadState = 'loaded';
      this._updateDryDelay();
      try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
    } catch (err) {
      if (this._disposed) return;
      this._gateLoadState = 'failed';
      try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
      console.error('[VIP][PlaybackMixer] noise-gate worklet failed to load; bypassing.', err);
      // Keep graph connected: gateInput → highpass must stay live.
      try { this.gateInput.connect(this.highpass); } catch { /* already connected */ }
    }
  }

  /**
   * Load and splice in the de-esser worklet (deEsserInput → deEsser → stereo).
   * Same graceful no-op/bypass contract as _loadGate.
   */
  async _loadDeEsser() {
    const aw = this.ctx.audioWorklet;
    const NodeCtor = globalThis.AudioWorkletNode;
    if (!aw || typeof aw.addModule !== 'function' || typeof NodeCtor !== 'function') {
      this._deEsserLoadState = 'bypassed';
      try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
      return;
    }
    this._deEsserLoadState = 'pending';
    try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
    try {
      try {
        await ensureWorkletModule(this.ctx, '/src/workers/DeEsserProcessor.js');
      } catch {
        await tryBoundedResume(this.ctx, WORKLET_RESUME_TIMEOUT_MS);
        // Literal call for validate.js allowlist.
        await runBounded(() => this.ctx.audioWorklet.addModule('/src/workers/DeEsserProcessor.js'), {
          timeoutMs: WORKLET_ADD_MODULE_TIMEOUT_MS,
          timeoutMessage: '[VIP][PlaybackMixer] addModule timeout for /src/workers/DeEsserProcessor.js',
          timeoutCode: 'WORKLET_ADD_MODULE_TIMEOUT',
        });
        getLoadedWorkletModules(this.ctx).add('/src/workers/DeEsserProcessor.js');
      }
      if (this._disposed) return;
      const deEsser = new NodeCtor(this.ctx, 'vip-deesser');
      try {
        this.deEsserInput.disconnect(this.outputTrim);
      } catch {
        try { this.deEsserInput.disconnect(); } catch { /* ignore */ }
      }
      this.deEsserInput.connect(deEsser);
      deEsser.connect(this.outputTrim);
      for (const [name, value] of Object.entries(this._deEsserParams)) {
        const p = deEsser.parameters.get(name);
        if (p) p.value = value;
      }
      this.deEsser = deEsser;
      this._deEsserLoadState = 'loaded';
      try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
    } catch (err) {
      if (this._disposed) return;
      this._deEsserLoadState = 'failed';
      try { globalThis.__vipWorkletStatus = this.getWorkletStatus(); } catch { /* ignore */ }
      console.error('[VIP][PlaybackMixer] de-esser worklet failed to load; bypassing.', err);
      try { this.deEsserInput.connect(this.outputTrim); } catch { /* already connected */ }
    }
  }

  /**
   * Load and splice in the true-peak limiter worklet (limiterOut → limiter →
   * ceilingIn). Same graceful bypass contract: on failure the native
   * compressor + clip ceiling stays in charge.
   */
  async _loadTruePeakLimiter() {
    const aw = this.ctx.audioWorklet;
    const NodeCtor = globalThis.AudioWorkletNode;
    if (!aw || typeof aw.addModule !== 'function' || typeof NodeCtor !== 'function') {
      this._limiterLoadState = 'bypassed';
      return;
    }
    try {
      try {
        await ensureWorkletModule(this.ctx, '/src/workers/TruePeakLimiterProcessor.js');
      } catch {
        await tryBoundedResume(this.ctx, WORKLET_RESUME_TIMEOUT_MS);
        // Literal call for validate.js allowlist.
        await runBounded(() => this.ctx.audioWorklet.addModule('/src/workers/TruePeakLimiterProcessor.js'), {
          timeoutMs: WORKLET_ADD_MODULE_TIMEOUT_MS,
          timeoutMessage: '[VIP][PlaybackMixer] addModule timeout for /src/workers/TruePeakLimiterProcessor.js',
          timeoutCode: 'WORKLET_ADD_MODULE_TIMEOUT',
        });
        getLoadedWorkletModules(this.ctx).add('/src/workers/TruePeakLimiterProcessor.js');
      }
      if (this._disposed) return;
      const node = new NodeCtor(this.ctx, 'vip-true-peak-limiter', { outputChannelCount: [2] });
      try { this.limiterOut.disconnect(this.ceilingIn); } catch { try { this.limiterOut.disconnect(); } catch { /* ignore */ } }
      this.limiterOut.connect(node);
      node.connect(this.ceilingIn);
      this.truePeakLimiter = node;
      this._limiterLoadState = 'loaded';
      // Limiter legs only: the compressor leg is already routed, and in an
      // offline render its ratio .value does not yet show the copied
      // automation, so re-deriving it here would engage the compressor.
      this._applyParam(this.limiterEngagedGain.gain, 0);
      this._applyParam(this.limiterBypassGain.gain, 1);
      this._syncLimiterWorklet();
      this._applyCeilingCurve();
      this._updateDryDelay();
    } catch (err) {
      if (this._disposed) return;
      this._limiterLoadState = 'failed';
      console.error('[VIP][PlaybackMixer] true-peak limiter worklet failed to load; native limiter stays.', err);
      try { this.limiterOut.connect(this.ceilingIn); } catch { /* already connected */ }
    }
  }

  /** Ceiling the output actually gets: the Limiter control, else the safety ceiling. */
  _effectiveCeilingDb() {
    return this._ceilingDb != null ? this._ceilingDb : this._safetyCeilingDb;
  }

  /**
   * Ceiling applied even while the Limiter control is off (Landing passes
   * −1 dBTP so hot presets are limited, not refused). null removes it.
   * @param {number|null} db
   */
  setSafetyCeiling(db) {
    this._safetyCeilingDb = Number.isFinite(db) ? clamp(db, -24, 0) : null;
    this._updateCompressorRouting();
    this._applyCeilingCurve();
  }

  /** Resolves when the playback worklets have loaded or gracefully bypassed. */
  workletsReady() {
    return Promise.all([this._gatePromise, this._deEsserPromise, this._limiterPromise]);
  }

  /** Snapshot of playback worklet load outcomes for diagnostics. */
  getWorkletStatus() {
    return {
      gate: { state: this._gateLoadState, node: this.gate !== null },
      deEsser: { state: this._deEsserLoadState, node: this.deEsser !== null },
      limiter: { state: this._limiterLoadState, node: this.truePeakLimiter !== null },
    };
  }

  /** Remember a de-esser parameter and apply it to the live worklet if present. */
  _setDeEsserParam(name, value) {
    this._deEsserParams[name] = value;
    if (!this.deEsser) return;
    const param = this.deEsser.parameters.get(name);
    if (param) this._applyParam(param, value);
  }

  /** Remember a gate parameter and apply it to the live worklet if present. */
  _setGateParam(name, value) {
    this._gateParams[name] = value;
    if (name === 'lookahead') this._updateDryDelay();
    if (!this.gate) return;
    const param = this.gate.parameters.get(name);
    if (!param) return;
    if (name === 'lookahead') {
      // A delay time, like the dry compensation set above in the same task:
      // both step together. Gliding it would pitch-shift and leave the two
      // legs misaligned (comb filtering) for the length of the ramp.
      param.cancelScheduledValues(0);
      param.value = value;
      this._parameterTargets.set(param, value);
      return;
    }
    this._applyParam(param, value);
  }

  /** Gate lookahead actually delaying the wet path, in frames (0 when bypassed). */
  _gateLatencyFrames() {
    if (!this.gate) return 0;
    const sr = this.ctx.sampleRate;
    // Mirrors GateProcessor: round(ms·sr), capped by its ceil(20 ms·sr)+1 ring.
    return Math.min(Math.ceil(0.02 * sr), Math.round(Number(this._gateParams.lookahead || 0) * 0.001 * sr));
  }

  /** Wet-path latency in frames: gate lookahead + compressor lookahead. */
  _wetLatencyFrames() {
    return this._compressorLatencyFrames + this._gateLatencyFrames();
  }

  /**
   * Total input→output latency in frames: the wet path plus the master-bus
   * limiter's own lookahead. renderMix() compensates exactly this much.
   */
  latencyFrames() {
    const limiter = this.truePeakLimiter ? truePeakLimiterLatencyFrames(this.ctx.sampleRate) : 0;
    return this._wetLatencyFrames() + this._compressorLatencyFrames + limiter;
  }

  /**
   * Delay the dry tap by the wet path's latency (so dry/wet never comb-
   * filters) and each compressor's bypass leg by the compressor lookahead.
   */
  _updateDryDelay() {
    const sr = this.ctx.sampleRate;
    const set = (param, frames) => {
      const seconds = Math.min(MAX_DRY_DELAY_SEC, frames / sr);
      // A delay time must change at once; gliding it would pitch-shift the
      // signal. Changes only follow a gate-lookahead edit, a gate load or the
      // one-time latency measurement.
      param.cancelScheduledValues(0);
      param.value = seconds;
      this._parameterTargets.set(param, seconds);
    };
    set(this.dryDelay.delayTime, this._wetLatencyFrames());
    set(this.compBypass.delayTime, this._compressorLatencyFrames);
    set(this.limiterBypass.delayTime, this._compressorLatencyFrames);
    // Comparison lanes bypass the whole graph, so they wait its full latency.
    if (this._compare) {
      const total = Math.min(2 * MAX_DRY_DELAY_SEC, this.latencyFrames() / sr);
      for (const delay of [this._compare.originalDelay, this._compare.removedDelay]) {
        delay.delayTime.cancelScheduledValues?.(0);
        delay.delayTime.value = total;
      }
    }
  }

  /** Route each compressor in only while it can compress (ratio > 1). */
  _updateCompressorRouting() {
    const engaged = (node) => (this._parameterTargets.get(node.ratio) ?? node.ratio.value) > 1;
    const comp = engaged(this.compressor);
    this._applyParam(this.compEngagedGain.gain, comp ? 1 : 0);
    this._applyParam(this.compBypassGain.gain, comp ? 0 : 1);
    if (this.truePeakLimiter) {
      // The worklet is the ceiling: native limiter leg stays bypassed (same
      // delay through the bypass leg, so latency does not change).
      this._applyParam(this.limiterEngagedGain.gain, 0);
      this._applyParam(this.limiterBypassGain.gain, 1);
      this._syncLimiterWorklet();
      return;
    }
    const lim = engaged(this.limiter);
    this._applyParam(this.limiterEngagedGain.gain, lim ? limiterMakeupCompensation(
      this._parameterTargets.get(this.limiter.threshold) ?? this.limiter.threshold.value,
      this._parameterTargets.get(this.limiter.ratio) ?? this.limiter.ratio.value,
    ) : 0);
    this._applyParam(this.limiterBypassGain.gain, lim ? 0 : 1);
  }

  /** Limiter worklet enable / ceiling / release from the current controls. */
  _syncLimiterWorklet() {
    const params = this.truePeakLimiter?.parameters;
    if (!params) return;
    const ceiling = this._effectiveCeilingDb();
    const set = (name, value) => {
      const param = params.get?.(name);
      if (!param) return;
      param.cancelScheduledValues?.(0);
      param.value = value;
      this._parameterTargets.set(param, value);
    };
    set('enabled', ceiling == null ? 0 : 1);
    if (ceiling != null) set('ceiling', ceiling);
    set('release', limiterReleaseMs(this._parameterTargets.get(this.limiter.release) ?? this.limiter.release.value));
  }

  /** WaveShaper curve: identity to ±CEILING_HEADROOM, or a clamp at the ceiling. */
  _applyCeilingCurve() {
    // The backstop clamp follows the safety ceiling only behind the worklet;
    // without it a safety-only clamp would hard-clip (the old artifact).
    const ceiling = this.truePeakLimiter ? this._effectiveCeilingDb() : this._ceilingDb;
    const c = ceiling == null ? Infinity : Math.pow(10, ceiling / 20);
    const curve = new Float32Array(CEILING_CURVE_POINTS);
    for (let k = 0; k < CEILING_CURVE_POINTS; k++) {
      const x = ((2 * k) / (CEILING_CURVE_POINTS - 1) - 1) * CEILING_HEADROOM;
      curve[k] = Math.max(-c, Math.min(c, x)) / CEILING_HEADROOM;
    }
    this.ceilingShaper.curve = curve;
  }

  // ─── Stem loading ──────────────────────────────────────────────────────

  /**
   * Load stems produced by MLWorker.
   * @param {Float32Array[]} cleanChannels
   * @param {Float32Array[]} noiseChannels
   * @param {number} [sampleRate]
   */
  loadStems(cleanChannels, noiseChannels, sampleRate = SAMPLE_RATE) {
    if (!cleanChannels?.length || !noiseChannels?.length) {
      throw new TypeError('[VIP][PlaybackMixer] loadStems requires non-empty channel arrays.');
    }
    this._stemLoadGen = (this._stemLoadGen || 0) + 1;
    this._installStems(
      this._toAudioBuffer(cleanChannels, sampleRate),
      this._toAudioBuffer(noiseChannels, sampleRate),
    );
  }

  /**
   * {@link loadStems} without a blocking copy: the stems are copied into new
   * AudioBuffers in budgeted slices, then swapped in at once. Playback state is
   * untouched until the swap. A newer loadStems/loadStemsAsync supersedes this
   * one, which then resolves false and installs nothing.
   * @param {Float32Array[]} cleanChannels
   * @param {Float32Array[]} noiseChannels
   * @param {number} [sampleRate]
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<boolean>} true when these stems were installed
   */
  async loadStemsAsync(cleanChannels, noiseChannels, sampleRate = SAMPLE_RATE, opts = {}) {
    if (!cleanChannels?.length || !noiseChannels?.length) {
      throw new TypeError('[VIP][PlaybackMixer] loadStems requires non-empty channel arrays.');
    }
    const gen = this._stemLoadGen = (this._stemLoadGen || 0) + 1;
    const superseded = () => gen !== this._stemLoadGen;
    // Stop between slices once superseded, not only between stems.
    const outer = opts.signal || null;
    const signal = { get aborted() { return superseded() || Boolean(outer?.aborted); } };
    const len = cleanChannels[0].length;
    try {
      const clean = this.ctx.createBuffer(cleanChannels.length, len, sampleRate);
      await copyChannelsToAudioBuffer(clean, cleanChannels, { signal });
      const noise = this.ctx.createBuffer(noiseChannels.length, noiseChannels[0].length, sampleRate);
      await copyChannelsToAudioBuffer(noise, noiseChannels, { signal });
      if (superseded()) return false;
      this._installStems(clean, noise);
      return true;
    } catch (err) {
      if (superseded()) return false;
      throw err;
    }
  }

  _installStems(cleanBuffer, noiseBuffer) {
    this.stop();
    this._resetGateWorklet();
    this.cleanBuffer = cleanBuffer;
    this.noiseBuffer = noiseBuffer;
    // Sampled clean-stem RMS (bounded scan) for the relative gate.
    try {
      const data = cleanBuffer.getChannelData(0);
      const stride = Math.max(1, Math.floor(data.length / 200000));
      let sum = 0; let count = 0;
      for (let i = 0; i < data.length; i += stride) { sum += data[i] * data[i]; count++; }
      const rms = count ? Math.sqrt(sum / count) : 0;
      this.setGateSourceLevelDb(rms > 0 ? 20 * Math.log10(rms) : null);
    } catch (_) { /* gate relativity must never block stem install */ }
    this._offset = 0;
    this.clearCrop();
    // New stems invalidate any previous diarization.
    this.loadSpeakerSegments([]);
  }

  _toAudioBuffer(channels, sampleRate) {
    const buf = this.ctx.createBuffer(channels.length, channels[0].length, sampleRate);
    channels.forEach((data, ch) => buf.copyToChannel(data, ch));
    return buf;
  }

  // ─── Transport ─────────────────────────────────────────────────────────

  _regionStart() {
    return clamp(this._cropIn, 0, this.duration());
  }

  _regionEnd() {
    const dur = this.duration();
    const end = this._cropOut == null ? dur : clamp(this._cropOut, 0, dur);
    return Math.max(this._regionStart(), end);
  }

  _normalizeCrop() {
    const dur = this.duration();
    this._cropIn = clamp(this._cropIn, 0, dur);
    if (this._cropOut != null) {
      this._cropOut = clamp(this._cropOut, 0, dur);
      if (this._cropOut < this._cropIn) {
        const t = this._cropIn;
        this._cropIn = this._cropOut;
        this._cropOut = t;
      }
    }
  }

  setLoop(enabled) {
    this._loopEnabled = Boolean(enabled);
  }

  isLoopEnabled() { return this._loopEnabled; }

  setCropRegion(inSec, outSec) {
    this._cropIn = Number(inSec) || 0;
    this._cropOut = outSec == null ? null : Number(outSec);
    this._normalizeCrop();
  }

  getCropRegion() {
    return { in: this._regionStart(), out: this._regionEnd() };
  }

  hasCrop() {
    const dur = this.duration();
    if (!dur) return false;
    return this._cropIn > 0.01 || (this._cropOut != null && this._cropOut < dur - 0.01);
  }

  clearCrop() {
    this._cropIn = 0;
    this._cropOut = null;
  }

  markCropIn(atSec = this.currentTime()) {
    this._cropIn = atSec;
    if (this._cropOut != null && this._cropOut <= this._cropIn) {
      this._cropOut = this.duration();
    }
    this._normalizeCrop();
  }

  markCropOut(atSec = this.currentTime()) {
    this._cropOut = atSec;
    if (this._cropOut <= this._cropIn) {
      this._cropIn = 0;
    }
    this._normalizeCrop();
  }

  /** Begin (or resume) playback of both stems, sample-locked. */
  async play() {
    if (!this.cleanBuffer || !this.noiseBuffer) {
      throw new Error('[VIP][PlaybackMixer] No stems loaded.');
    }
    if (this._isPlaying) return;
    await tryBoundedResume(this.ctx, WORKLET_RESUME_TIMEOUT_MS);

    const regionStart = this._regionStart();
    const regionEnd = this._regionEnd();
    if (this._offset < regionStart || this._offset >= regionEnd - 0.001) {
      this._offset = regionStart;
    }

    this._teardownSources();
    this._resetGateWorklet();
    this._cleanSource = this.ctx.createBufferSource();
    this._cleanSource.buffer = this.cleanBuffer;
    this._cleanSource.connect(this.speakerGain);
    this._applySourceRate(this._cleanSource);

    this._noiseSource = this.ctx.createBufferSource();
    this._noiseSource.buffer = this.noiseBuffer;
    this._noiseSource.connect(this.noiseGain);
    this._applySourceRate(this._noiseSource);

    const when = this.ctx.currentTime + 0.01;
    const startAt = this._offset;
    const segmentLen = Math.max(0.001, regionEnd - startAt);
    this._cleanSource.start(when, startAt, segmentLen);
    this._noiseSource.start(when, startAt, segmentLen);
    this._startedAt = when - startAt;
    this._isPlaying = true;
    this._startComparisonLane('original', when);
    this._startComparisonLane('removed', when);
    this._scheduleSpeakerAutomation();

    const onSegmentEnd = () => {
      if (!this._isPlaying) return;
      this._isPlaying = false;
      this._teardownSources();
      this._settleRampingParams();
      if (this._loopEnabled) {
        this._offset = regionStart;
        this.play().catch(() => {});
        return;
      }
      this._offset = regionStart;
      this._scheduleSpeakerAutomation();
    };
    this._cleanSource.onended = onSegmentEnd;
    this._noiseSource.onended = null;
  }

  /** Pause, retaining position. */
  pause() {
    if (!this._isPlaying) return;
    this._offset = this.currentTime();
    this._teardownSources();
    this._isPlaying = false;
    this._settleRampingParams();
    this._scheduleSpeakerAutomation(); // clear stale ramps from the old timeline
  }

  /** Stop and rewind to region start (or file start). */
  stop() {
    this._teardownSources();
    this._isPlaying = false;
    this._settleRampingParams();
    this._offset = this._regionStart();
    this._scheduleSpeakerAutomation();
  }

  /** Seek to an absolute position (seconds); keeps play state. */
  async seek(seconds) {
    const target = Math.max(0, Math.min(seconds, this.duration()));
    const wasPlaying = this._isPlaying;
    this._teardownSources();
    this._isPlaying = false;
    this._offset = target;
    if (wasPlaying) await this.play();
  }

  /**
   * Snap params whose ramp was cut short by a stop to their targets. Once the
   * sources end, Chrome stops processing the graph, so a ramp scheduled just
   * before the end would otherwise stay frozen mid-way until the next play.
   */
  _settleRampingParams() {
    for (const param of this._rampingParams) {
      const target = this._parameterTargets.get(param);
      if (target === undefined) continue;
      // From 0, not currentTime: cancelScheduledValues(t) only drops events at
      // or after t, and the in-flight setTargetAtTime started before now.
      param.cancelScheduledValues(0);
      param.value = target;
    }
    this._rampingParams.clear();
  }

  _teardownSources() {
    for (const src of [this._cleanSource, this._noiseSource, this._originalSource, this._removedSource]) {
      if (!src) continue;
      try { src.onended = null; src.stop(); } catch { /* not started */ }
      try { src.disconnect(); } catch { /* already disconnected */ }
    }
    this._cleanSource = null;
    this._noiseSource = null;
    this._originalSource = null;
    this._removedSource = null;
  }

  // ─── A/B comparison (playback only — never ML, never a stem reload) ────

  /**
   * Start one comparison lane on the running transport. `when` defaults to
   * just ahead of now; the buffer offset is derived from the stems' own start
   * time, so a lane added mid-playback lands on the same sample as the stems.
   * @param {'original'|'removed'} lane
   * @param {number} [when]
   */
  _startComparisonLane(lane, when = this.ctx.currentTime + 0.01) {
    if (!this._isPlaying) return;
    const buffer = lane === 'original' ? this._referenceBuffer : this.noiseBuffer;
    const key = lane === 'original' ? '_originalSource' : '_removedSource';
    if (this[key]) {
      try { this[key].onended = null; this[key].stop(); this[key].disconnect(); } catch { /* not started */ }
      this[key] = null;
    }
    // A lane exists only while a reference is set: without one there is no
    // comparison, and the residual lane would be a silent extra source.
    if (!buffer || !this._referenceBuffer) return;
    const offset = when - this._startedAt;
    const end = Math.min(this._regionEnd(), buffer.duration);
    if (!(offset >= 0) || end - offset <= 0.001) return;
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(lane === 'original' ? this._compare.originalDelay : this._compare.removedDelay);
    this._applySourceRate(src);
    src.start(when, offset, end - offset);
    this[key] = src;
  }

  /**
   * Set (or clear with null) the reference the `original` lane plays. The
   * buffer is used as-is — no copy — so callers pass an immutable decode.
   * Safe during playback: the lane joins the running transport sample-aligned.
   * @param {AudioBuffer|null} buffer
   */
  setComparisonReference(buffer) {
    if (buffer != null && typeof buffer.getChannelData !== 'function') {
      throw new TypeError('[VIP][PlaybackMixer] setComparisonReference requires an AudioBuffer or null.');
    }
    if (buffer === this._referenceBuffer) return;
    this._referenceBuffer = buffer || null;
    if (!this._referenceBuffer && this._compareMode !== 'processed') this.setComparisonMode('processed');
    this._startComparisonLane('original');
    this._startComparisonLane('removed');
  }

  /**
   * {@link setComparisonReference} from Float32Array channels, copied into a
   * new AudioBuffer in time-budgeted slices (never one long task). A newer
   * call supersedes this one, which then resolves null and installs nothing.
   * @param {Float32Array[]} channels
   * @param {number} [sampleRate]
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<AudioBuffer|null>}
   */
  async setComparisonReferenceAsync(channels, sampleRate = SAMPLE_RATE, opts = {}) {
    if (!channels?.length || !channels[0]?.length) {
      throw new TypeError('[VIP][PlaybackMixer] setComparisonReferenceAsync requires non-empty channels.');
    }
    const gen = this._referenceGen = (this._referenceGen || 0) + 1;
    const outer = opts.signal || null;
    const self = this;
    const guard = { get aborted() { return gen !== self._referenceGen || Boolean(outer?.aborted); } };
    try {
      const buf = this.ctx.createBuffer(channels.length, channels[0].length, sampleRate);
      await copyChannelsToAudioBuffer(buf, channels, { signal: guard });
      if (gen !== this._referenceGen || this._disposed) return null;
      this.setComparisonReference(buf);
      return buf;
    } catch (err) {
      if (gen !== this._referenceGen) return null;
      throw err;
    }
  }

  /** The current `original` lane reference, or null. */
  getComparisonReference() { return this._referenceBuffer; }

  /** True when an `original` reference is set (A/B is ready to switch). */
  hasComparisonReference() { return Boolean(this._referenceBuffer); }

  /**
   * Select which lane is heard. While playing this is a ~7.5 ms gain
   * crossfade on the running sources (playhead, loop and crop untouched);
   * while idle it snaps, so the next play starts on the chosen lane.
   * @param {'processed'|'original'|'removed'} mode
   * @returns {boolean} false when that lane has nothing to play
   */
  setComparisonMode(mode) {
    if (!COMPARISON_MODES.includes(mode)) return false;
    if (mode === 'original' && !this._referenceBuffer) return false;
    if (mode === 'removed' && (!this._referenceBuffer || !this.noiseBuffer)) return false;
    this._compareMode = mode;
    this._applyComparisonGains();
    return true;
  }

  getComparisonMode() { return this._compareMode; }

  /**
   * Per-lane level trims for matched comparison. Attenuation only: each
   * value is clamped to [0, 1], so a comparison can never boost into clipping.
   * @param {{ processed?: number, original?: number, removed?: number }} levels
   */
  setComparisonLevels(levels = {}) {
    for (const lane of COMPARISON_MODES) {
      if (levels[lane] === undefined) continue;
      const v = Number(levels[lane]);
      this._compareLevels[lane] = Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
    }
    this._applyComparisonGains();
  }

  getComparisonLevels() { return { ...this._compareLevels }; }

  _applyComparisonGains() {
    const now = this.ctx.currentTime;
    const live = this._isPlaying && this.ctx.state === 'running';
    for (const lane of COMPARISON_MODES) {
      const param = this._compare[lane].gain;
      const target = lane === this._compareMode ? this._compareLevels[lane] : 0;
      this._parameterTargets.set(param, target);
      if (live) {
        param.setTargetAtTime(target, now, AB_CROSSFADE_TC);
        this._rampingParams.add(param);
      } else {
        param.cancelScheduledValues?.(Math.max(now, 0));
        param.value = target;
      }
    }
  }

  /** Clear bounded gate lookahead history before a new transport source starts. */
  _resetGateWorklet() {
    const port = this.gate?.port;
    if (port && typeof port.postMessage === 'function') port.postMessage({ type: 'reset' });
  }

  // ─── Real-time controls (AudioParam only — never ML) ──────────────────

  /**
   * While stems are audibly playing, approach the target with
   * setTargetAtTime so transitions are click-free. When idle (paused/
   * stopped/ended) nothing is rendering, so a click is impossible — snap
   * exactly to the target so the next play starts from the precise value.
   * (Smoothing-only also stalls on browsers that freeze the context clock
   * when the graph has no active sources.)
   * @param {AudioParam} param
   * @param {number} target
   */
  _applyParam(param, target) {
    this._parameterTargets.set(param, target);
    const now = this.ctx.currentTime;
    if (this._isPlaying && this.ctx.state === 'running') {
      param.setTargetAtTime(target, now, PARAM_SMOOTHING);
      this._rampingParams.add(param);
    } else {
      // Suspended Electron contexts can hold currentTime at zero. Snap rather
      // than scheduling automation so pre-playback changes are retained.
      param.cancelScheduledValues(Math.max(now, 0));
      param.value = target;
    }
  }

  /**
   * Noise reduction, 0–100. 100 = noise stem fully muted; 0 = original mix.
   * Inversely drives NoiseGain.
   * @param {number} percentage
   */
  setNoiseReduction(percentage) {
    const pct = clamp(percentage, 0, 100);
    this._applyParam(this.noiseGain.gain, 1 - pct / 100);
  }

  /**
   * Voice level, 0–100 (100 = unity, allows >100 for up to +6 dB boost).
   * @param {number} percentage
   */
  setVoiceLevel(percentage) {
    this._applyParam(this.cleanGain.gain, clamp(percentage, 0, 200) / 100);
  }

  /**
   * Master output volume, 0–100.
   * @param {number} percentage
   */
  setVolume(percentage) {
    this._applyParam(this.masterGain.gain, clamp(percentage, 0, 100) / 100);
  }

  /**
   * Low-shelf EQ gain in dB (−24 … +24) at 250 Hz.
   * @param {number} db
   */
  setLowShelf(db) {
    this._applyParam(this.lowShelf.gain, clamp(db, -24, 24));
  }

  /**
   * High-shelf EQ gain in dB (−24 … +24) at 4 kHz.
   * @param {number} db
   */
  setHighShelf(db) {
    this._applyParam(this.highShelf.gain, clamp(db, -24, 24));
  }

  // ─── Tier-A console: 5-band EQ, HP/LP filters, bus compressor ─────────
  // Every setter is AudioParam-only and clamps its input, exactly like the
  // shelves above. No ML, no re-processing — pure Live-Mix (CLAUDE.md §1).

  /** Low-mid peaking EQ gain in dB (−24 … +24) at 500 Hz. */
  setEqLowMid(db) {
    this._applyParam(this.eqLowMid.gain, clamp(db, -24, 24));
  }

  /** Mid peaking EQ gain in dB (−24 … +24) at 1.5 kHz. */
  setEqMid(db) {
    this._applyParam(this.eqMid.gain, clamp(db, -24, 24));
  }

  /** High-mid peaking EQ gain in dB (−24 … +24) at 3 kHz. */
  setEqHighMid(db) {
    this._applyParam(this.eqHighMid.gain, clamp(db, -24, 24));
  }

  /** High-pass cutoff in Hz (10 … 2000). 10 Hz ≈ off. */
  setHighpass(hz) {
    this._applyParam(this.highpass.frequency, clamp(hz, 10, 2000));
  }

  /** High-pass resonance / steepness (0.1 … 10). 0.7 ≈ a smooth Butterworth roll-off. */
  setHighpassQ(q) {
    this._applyParam(this.highpass.Q, clamp(q, 0.1, 10));
  }

  /** Low-pass cutoff in Hz (1000 … 20000). 20 kHz ≈ off. */
  setLowpass(hz) {
    this._applyParam(this.lowpass.frequency, clamp(hz, 1000, 20000));
  }

  /** Low-pass resonance / steepness (0.1 … 10). 0.7 ≈ a smooth Butterworth roll-off. */
  setLowpassQ(q) {
    this._applyParam(this.lowpass.Q, clamp(q, 0.1, 10));
  }

  /** Bus compressor threshold in dB (−60 … 0). 0 = no compression. */
  setCompThreshold(db) {
    this._applyParam(this.compressor.threshold, clamp(db, -60, 0));
  }

  /** Bus compressor ratio (1 … 20). 1 = no compression. */
  setCompRatio(ratio) {
    this._applyParam(this.compressor.ratio, clamp(ratio, 1, 20));
    this._updateCompressorRouting();
  }

  /** Bus compressor attack in milliseconds (0 … 200); stored as seconds. */
  setCompAttack(ms) {
    this._applyParam(this.compressor.attack, clamp(ms, 0, 200) / 1000);
  }

  /** Bus compressor release in milliseconds (0 … 2000); stored as seconds. */
  setCompRelease(ms) {
    this._applyParam(this.compressor.release, clamp(ms, 0, 2000) / 1000);
  }

  /** Bus compressor knee softness in dB (0 … 40). */
  setCompKnee(db) {
    this._applyParam(this.compressor.knee, clamp(db, 0, 40));
  }

  /** Post-compressor makeup gain in dB (−12 … +24); applied as a linear gain. */
  setMakeupGain(db) {
    this._applyParam(this.makeupGain.gain, Math.pow(10, clamp(db, -12, 24) / 20));
  }

  /**
   * Stereo width as a percentage (0 … 200). 100 = unchanged; 0 = mono (sides
   * collapsed); 200 = doubled width. Drives the Side-signal gain in the mid/side
   * matrix — a mono source stays mono at any setting (its Side is silent).
   */
  setStereoWidth(percentage) {
    this._applyParam(this.widthGain.gain, clamp(percentage, 0, 200) / 100);
  }

  // ─── Engineer-Mode parity controls (AudioParam only — never ML) ────────
  // 10-band graphic EQ, spectral tilt, brick-wall limiter, output trim and
  // dry/wet — every one a live AudioParam, so the legacy Engineer Mode sliders
  // become real-time the same way the 5-band console does (CLAUDE.md §1).

  /**
   * Set one graphic-EQ band's gain in dB (−24 … +24). `band` is one of the
   * GRAPHIC_EQ_BANDS names (sub, bass, warmth, body, lowMid, mid, presence,
   * clarity, air, brilliance). Unknown bands are ignored.
   * @param {string} band
   * @param {number} db
   */
  setGraphicEq(band, db) {
    const node = this.graphicBands.get(band);
    if (!node) return;
    this._applyParam(node.gain, clamp(db, -24, 24));
  }

  /**
   * Spectral tilt in dB (−12 … +12). Positive brightens (lifts highs, dips lows)
   * around the 1 kHz pivot; negative darkens. 0 = flat.
   * @param {number} db
   */
  setSpectralTilt(db) {
    const tilt = clamp(db, -12, 12);
    this._applyParam(this.tiltLow.gain, -tilt);
    this._applyParam(this.tiltHigh.gain, tilt);
  }

  /**
   * Brick-wall limiter ceiling in dB (−24 … 0). Engaging the limiter sets a
   * hard 20:1 ratio with a fast attack; the threshold is the output ceiling.
   * A ceiling of 0 dB is effectively transparent for sub-full-scale audio.
   * @param {number} db
   */
  setLimiterThreshold(db) {
    // Engage the limiter the moment a ceiling is dialled in. Ramp the ratio
    // (not a bare value = jump) so engaging mid-playback stays click-free.
    const ceiling = clamp(db, -24, 0);
    this._applyParam(this.limiter.ratio, 20);
    this._applyParam(this.limiter.threshold, ceiling);
    // With the true-peak limiter worklet loaded it takes this ceiling and the
    // clip is only a backstop; without it the compressor's 20:1 ratio and
    // finite attack let transients through and the clip is the guarantee.
    this._ceilingDb = ceiling;
    this._updateCompressorRouting();
    this._applyCeilingCurve();
  }

  /** Output ceiling in dBFS, or null when the limiter is not engaged. */
  getCeilingDb() { return this._ceilingDb; }

  /** Limiter release in milliseconds (1 … 500); stored as seconds. */
  setLimiterRelease(ms) {
    this._applyParam(this.limiter.release, clamp(ms, 1, 500) / 1000);
    this._updateCompressorRouting();
  }

  /** Final output trim in dB (−24 … +24), applied as a linear gain. */
  setOutputGain(db) {
    this._applyParam(this.outputTrim.gain, Math.pow(10, clamp(db, -24, 24) / 20));
  }

  /**
   * Dry/wet mix as a percentage (0 … 100). 100 = fully processed (wet);
   * 0 = the unprocessed stem mix (dry). Cross-fades the two parallel taps.
   * @param {number} percentage
   */
  setDryWet(percentage) {
    const wet = clamp(percentage, 0, 100) / 100;
    this._applyParam(this.wetGain.gain, wet);
    this._applyParam(this.dryGain.gain, 1 - wet);
  }

  /** Noise-gate hold time in ms (0 … 500): how long the gate stays open after the signal drops. */
  setGateHold(ms) { this._setGateParam('hold', clamp(ms, 0, 500)); }

  /**
   * Noise-gate threshold preset in dB (−120 … 0). The applied threshold is
   * relative to the stem level: never above the preset, dropping to 25 dB
   * under a quiet stem's RMS (floor −70) so faint tails survive.
   */
  setGateThreshold(db) {
    this._gatePresetDb = clamp(db, -120, 0);
    this._setGateParam('threshold',
      relativeGateThresholdDb(this._gatePresetDb, this._gateSourceLevelDb));
  }

  /** Clean-stem RMS level (dBFS) the relative gate references; null clears. */
  setGateSourceLevelDb(db) {
    this._gateSourceLevelDb = Number.isFinite(db) ? db : null;
    this._setGateParam('threshold',
      relativeGateThresholdDb(this._gatePresetDb, this._gateSourceLevelDb));
  }

  /** Applied (relative) gate threshold and the preset it came from. */
  getGateThresholdDb() {
    return { presetDb: this._gatePresetDb, appliedDb: this._gateParams.threshold,
      sourceLevelDb: this._gateSourceLevelDb };
  }

  /** Noise-gate range in dB (0 … 120): attenuation depth when closed. 0 = off. */
  setGateRange(db) { this._setGateParam('range', clamp(db, 0, 120)); }

  /** Noise-gate attack in ms. Bounds come from ParameterSchema (0–200). */
  setGateAttack(ms) {
    const spec = PARAMETER_BY_ID.get('gateAttack');
    this._setGateParam('attack', clamp(ms, spec.min, spec.max));
  }

  /** Noise-gate release in ms (0 … 2000). */
  setGateRelease(ms) { this._setGateParam('release', clamp(ms, 0, 2000)); }

  /** Gate detector lookahead in ms (0 … 20). Adds bounded playback latency. */
  setGateLookahead(ms) { this._setGateParam('lookahead', clamp(ms, 0, 20)); }

  /** De-esser band frequency in Hz (2000 … 16000): where sibilance reduction starts. */
  setDeEsserFreq(hz) { this._setDeEsserParam('frequency', clamp(hz, 2000, 16000)); }

  /** De-esser amount as a percentage (0 … 100). 0 = off (transparent). */
  setDeEsserAmount(percentage) {
    this._setDeEsserParam('amount', clamp(percentage, 0, 100) / 100);
  }

  /**
   * Hard-mute the voice stem without disturbing the Voice Level slider.
   * @param {boolean} muted
   */
  setVoiceMuted(muted) {
    this._voiceMuted = Boolean(muted);
    this._applyParam(this.voiceMuteGain.gain, this._voiceMuted ? 0 : 1);
  }

  /**
   * Hard-mute the background/noise stem without disturbing the
   * Noise Reduction slider.
   * @param {boolean} muted
   */
  setNoiseMuted(muted) {
    this._noiseMuted = Boolean(muted);
    this._applyParam(this.noiseMuteGain.gain, this._noiseMuted ? 0 : 1);
  }

  isVoiceMuted() { return this._voiceMuted; }

  isNoiseMuted() { return this._noiseMuted; }

  // ─── Per-speaker controls (diarization-driven gain automation) ─────────

  /**
   * Load diarization segments for the current stems. Segments must be
   * time-ordered and non-overlapping (the diarizeChannel contract).
   * Speaker state (volume/mute/solo) resets with each new segment set.
   * @param {Array<{speakerId: string, start: number, end: number}>} segments
   */
  loadSpeakerSegments(segments) {
    this._segments = (segments || [])
      .filter((s) => s && typeof s.speakerId === 'string' &&
        Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
      .slice()
      .sort((a, b) => a.start - b.start);
    this._speakers = new Map();
    for (const seg of this._segments) {
      if (!this._speakers.has(seg.speakerId)) {
        this._speakers.set(seg.speakerId, { volume: 1, muted: false });
      }
    }
    this._soloId = null;
    this._scheduleSpeakerAutomation();
  }

  /** Speaker ids present in the loaded segments, in first-appearance order. */
  speakerIds() { return [...this._speakers.keys()]; }

  /**
   * Speaker state snapshot. `volume` is a 0–100 percentage, symmetric with
   * setSpeakerVolume so state round-trips without rescaling.
   * @returns {{volume: number, muted: boolean, solo: boolean}|null}
   */
  getSpeakerState(speakerId) {
    const s = this._speakers.get(speakerId);
    return s ? { volume: s.volume * 100, muted: s.muted, solo: this._soloId === speakerId } : null;
  }

  /** Segments currently driving the speaker lane (read-only copy). */
  getSpeakerSegments() { return this._segments.slice(); }

  /**
   * Per-speaker volume, 0–200. 100 = unity; values above 100 ENHANCE the
   * speaker (up to +6 dB at 200), so a faint or whispered voice can be lifted
   * above the rest without re-running inference. Drives the shared speaker
   * automation lane over that speaker's diarization segments only.
   * @param {string} speakerId
   * @param {number} percentage
   */
  setSpeakerVolume(speakerId, percentage) {
    const s = this._speakers.get(speakerId);
    if (!s) return;
    s.volume = clamp(percentage, 0, 200) / 100;
    this._scheduleSpeakerAutomation();
  }

  /**
   * Mute/unmute one speaker. Volume is preserved across mute toggles.
   * @param {string} speakerId
   * @param {boolean} muted
   */
  setSpeakerMuted(speakerId, muted) {
    const s = this._speakers.get(speakerId);
    if (!s) return;
    s.muted = Boolean(muted);
    this._scheduleSpeakerAutomation();
  }

  /**
   * Solo one speaker (all others silenced), or pass null to clear solo.
   * @param {string|null} speakerId
   */
  setSpeakerSolo(speakerId) {
    this._soloId = speakerId !== null && this._speakers.has(speakerId) ? speakerId : null;
    this._scheduleSpeakerAutomation();
  }

  getSoloSpeaker() { return this._soloId; }

  _effectiveSpeakerVolume(speakerId) {
    return effectiveSpeakerGain(this._speakers.get(speakerId), speakerId, this._soloId);
  }

  /**
   * (Re)schedule the speaker lane's gain automation from the current
   * playback position. Cheap enough to rebuild wholesale on every state
   * change — it is AudioParam events only, never ML (CLAUDE.md §1).
   */
  _scheduleSpeakerAutomation() {
    const g = this.speakerGain.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);

    if (!this._isPlaying) {
      g.value = 1; // play() reschedules; idle lane stays transparent
      return;
    }
    if (this._segments.length === 0) {
      g.setTargetAtTime(1, now, PARAM_SMOOTHING);
      return;
    }

    const offset = this.currentTime();
    // ctx time at which stem position `pos` is audible (play() set _startedAt).
    const timeAt = (pos) => this._startedAt + pos;
    const ramp = SPEAKER_RAMP_SEC;

    // Value at the current position…
    let current = 1;
    for (const seg of this._segments) {
      if (offset >= seg.start && offset < seg.end) {
        current = this._effectiveSpeakerVolume(seg.speakerId);
        break;
      }
    }
    // Hold current immediately, then short linear ramp (mute/solo mid-play).
    g.setValueAtTime(current, now);
    let lastT = now;
    let lastV = current;

    const rampTo = (value, tAbs) => {
      const t0 = Math.max(lastT, tAbs - ramp);
      const t1 = Math.max(t0 + 1e-4, tAbs);
      if (t0 > lastT + 1e-5) {
        g.setValueAtTime(lastV, t0);
      }
      g.linearRampToValueAtTime(value, t1);
      lastT = t1;
      lastV = value;
    };

    // Boundary ramps for upcoming segments. Gaps restore to 1. Adjacent
    // segments get a ~12 ms linear crossfade (click-free diarization cuts).
    for (let i = 0; i < this._segments.length; i++) {
      const seg = this._segments[i];
      if (seg.end <= offset) continue;
      const vol = this._effectiveSpeakerVolume(seg.speakerId);
      if (seg.start > offset) {
        rampTo(vol, timeAt(seg.start));
      }
      const next = this._segments[i + 1];
      if (!next || next.start > seg.end + 1e-4) {
        rampTo(1, timeAt(seg.end));
      }
    }
  }

  // ─── Introspection ─────────────────────────────────────────────────────

  isPlaying() { return this._isPlaying; }

  duration() { return this.cleanBuffer ? this.cleanBuffer.duration : 0; }

  getPlaybackRate() { return this._playbackRate || 1; }

  /**
   * Sample-locked rate for every live stem source. Captures the playhead
   * first so a change mid-playback does not jump. 1× matches the unscaled clock.
   */
  setPlaybackRate(rate) {
    const next = Number(rate);
    if (!Number.isFinite(next) || next < 0.25 || next > 2) return this.getPlaybackRate();
    if (this._isPlaying) {
      const pos = this.currentTime();
      this._offset = pos;
      this._playbackRate = next;
      this._startedAt = this.ctx.currentTime - pos;
    } else {
      this._playbackRate = next;
    }
    for (const src of [this._cleanSource, this._noiseSource, this._originalSource, this._removedSource]) {
      this._applySourceRate(src);
    }
    return this._playbackRate;
  }

  _applySourceRate(src) {
    if (src?.playbackRate) src.playbackRate.value = this._playbackRate || 1;
  }

  currentTime() {
    if (!this._isPlaying) return this._offset;
    const rate = this._playbackRate || 1;
    const linear = this.ctx.currentTime - this._startedAt;
    const pos = rate === 1 ? linear : (this._offset * (1 - rate)) + (linear * rate);
    return Math.max(this._offset, Math.min(pos, this.duration()));
  }

  /** AnalyserNode for visualizers (post-EQ, post-master). */
  getAnalyser() { return this.analyser; }

  /** Render the current stem mix through this same graph, on the audio rendering thread.
   * AudioParams are captured before the first await. Playback state is untouched.
   * Native offline rendering cannot be terminated; cancelled results are discarded.
   *
   * `stems` renders other buffers (e.g. Engineer's processed stems while A/B
   * playback holds the original) through this graph's current settings. A
   * missing noise stem renders as silence, matching a single-buffer load.
   * The ceiling is the same true-peak limiter worklet live playback uses
   * (src/workers/TruePeakLimiterProcessor.js), so the export is what was
   * previewed. The Limiter control's ceiling wins; else `safetyCeilingDb`
   * (or the mixer's own safety ceiling); without either the mix is returned
   * as rendered (overs stay visible to the caller). If the worklet is not
   * available, or the rendered true peak is still over the ceiling, the
   * offline limiter (src/core/TruePeakLimiter.js) is applied to the region.
   * @param {{ signal?: AbortSignal, startSec?: number, endSec?: number,
   *   stems?: { clean: AudioBuffer, noise?: AudioBuffer|null }, safetyCeilingDb?: number }} [opts]
   */
  async renderMix({ signal, startSec = 0, endSec, stems = null, safetyCeilingDb } = {}) {
    const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
    if (!Offline) throw new Error('Offline export is unavailable in this browser. Try a supported desktop browser.');
    const cleanBuffer = stems ? stems.clean : this.cleanBuffer;
    const noiseOverride = stems ? (stems.noise || null) : this.noiseBuffer;
    if (!cleanBuffer || (!stems && !noiseOverride)) throw new Error('Process a recording before exporting.');
    for (const b of [cleanBuffer, noiseOverride]) {
      if (b && b.sampleRate !== SAMPLE_RATE) {
        throw new Error(`[VIP][PlaybackMixer] renderMix stems must be ${SAMPLE_RATE} Hz (got ${b.sampleRate}).`);
      }
    }
    const cancelled = () => Object.assign(new Error('Cancelled'), { name: 'AbortError' });
    if (signal?.aborted) throw cancelled();
    const start = Math.max(0, Math.floor(startSec * SAMPLE_RATE));
    const end = Math.min(cleanBuffer.length, Math.ceil((endSec ?? cleanBuffer.duration) * SAMPLE_RATE));
    if (end <= start) throw new Error('Choose a non-empty export region.');
    // The graph delays its output by its latency (compressor + limiter
    // lookahead, gate lookahead). Render that many extra frames and drop the
    // leading ones, so the export starts and ends on the region's own samples
    // instead of opening with silence and losing the region's last frames.
    // Sized for the worst case (dry delay cap + limiter) so params are still
    // captured before the first await.
    const regionFrames = end - start;
    const latencyBudget = Math.ceil(2 * MAX_DRY_DELAY_SEC * SAMPLE_RATE);
    const ctx = new Offline(cleanBuffer.numberOfChannels, regionFrames + latencyBudget, SAMPLE_RATE);
    const render = new PlaybackMixer({ context: ctx });
    // Reuse immutable AudioBuffers; no whole-file copies during graph construction.
    // A missing noise stem is silence: no source, no allocation.
    render.cleanBuffer = cleanBuffer;
    render.noiseBuffer = noiseOverride;
    const copyNode = (from, to) => {
      if (!from || !to) return;
      if (typeof from.type === 'string') to.type = from.type;
      for (const key of ['gain', 'frequency', 'Q', 'detune', 'threshold', 'knee', 'ratio', 'attack', 'release']) {
        if (!from[key]?.setValueAtTime || !to[key]?.setValueAtTime) continue;
        to[key].cancelScheduledValues(0);
        to[key].setValueAtTime(this._parameterTargets.get(from[key]) ?? from[key].value, 0);
      }
    };
    for (const key of Object.keys(this)) copyNode(this[key], render[key]);
    for (const [key, node] of this.graphicBands) copyNode(node, render.graphicBands.get(key));
    render._gateParams = { ...this._gateParams };
    render._deEsserParams = { ...this._deEsserParams };
    // Ceiling and release are captured now (before the first await).
    const safety = Number.isFinite(safetyCeilingDb) ? clamp(safetyCeilingDb, -24, 0) : this._safetyCeilingDb;
    const ceilingDb = this._ceilingDb != null ? this._ceilingDb : safety;
    const releaseSec = this._parameterTargets.get(this.limiter.release) ?? this.limiter.release.value;
    const releaseMs = limiterReleaseMs(releaseSec);
    render._ceilingDb = this._ceilingDb;
    render._safetyCeilingDb = safety;
    render._applyCeilingCurve();
    render._segments = this.getSpeakerSegments();
    render._speakers = new Map([...this._speakers].map(([id, state]) => [id, { ...state }]));
    render._soloId = this._soloId;
    const gateRequired = Boolean(this.gate) && this._gateParams.range > 0;
    const deEsserRequired = Boolean(this.deEsser) && this._deEsserParams.amount > 0;
    const sources = [];
    let timer;
    let abort;
    const interruption = new Promise((_, reject) => {
      abort = () => reject(cancelled());
      signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('Mix rendering timed out. Retry with a shorter recording.')), 120000);
    });
    try {
      await Promise.race([Promise.all([render.workletsReady(), render._latencyPromise]), interruption]);
      if (signal?.aborted) throw cancelled();
      if ((gateRequired && !render.gate) || (deEsserRequired && !render.deEsser)) {
        throw new Error('This browser cannot export the active gate/de-esser. Disable those effects or use another browser.');
      }
      // Preserve the actual live bypass state even when the offline context supports a worklet.
      if (!this.gate) render._setGateParam('range', 0);
      if (!this.deEsser) render._setDeEsserParam('amount', 0);
      // Offline AudioParam .value does not reflect setValueAtTime before
      // rendering, so the limiter worklet gets the captured values directly.
      if (render.truePeakLimiter) {
        // Only the worklet params: _updateCompressorRouting would re-derive the
        // compressor leg from offline .value (not yet the copied automation)
        // and engage the compressor at its default ratio.
        render._parameterTargets.set(render.limiter.release, releaseSec);
        render._syncLimiterWorklet();
        render._applyCeilingCurve();
        for (const [param, value] of [[render.limiterEngagedGain.gain, 0], [render.limiterBypassGain.gain, 1]]) {
          param.cancelScheduledValues(0);
          param.setValueAtTime(value, 0);
        }
      } else if (ceilingDb != null) {
        // Native fallback in the render: keep its limiter out (no flat tops);
        // the offline limiter below sets the ceiling.
        for (const [param, value] of [[render.limiterEngagedGain.gain, 0], [render.limiterBypassGain.gain, 1]]) {
          param.cancelScheduledValues(0);
          param.setValueAtTime(value, 0);
        }
        render.ceilingShaper.curve = null;
      }
      // Settle the dry-path delay for the render graph's own gate state.
      render._updateDryDelay();
      const latency = render.latencyFrames();
      if (latency > latencyBudget) throw new Error(`[VIP][PlaybackMixer] graph latency ${latency} exceeds the render budget.`);
      render._isPlaying = true;
      render._offset = start / SAMPLE_RATE;
      render._startedAt = -render._offset;
      render._scheduleSpeakerAutomation();
      for (const [buffer, destination] of [[render.cleanBuffer, render.speakerGain], [render.noiseBuffer, render.noiseGain]]) {
        if (!buffer) continue;
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(destination);
        source.start(0, start / SAMPLE_RATE, (end - start) / SAMPLE_RATE);
        sources.push(source);
      }
      const rendered = await Promise.race([ctx.startRendering(), interruption]);
      if (signal?.aborted) throw cancelled();
      // Aligned view of the region, copied cooperatively into an exact-length buffer.
      const aligned = [];
      for (let c = 0; c < rendered.numberOfChannels; c++) {
        aligned.push(rendered.getChannelData(c).subarray(latency, latency + regionFrames));
      }
      const needsOffline = ceilingDb != null
        && (!render.truePeakLimiter || measureTruePeak(aligned) > Math.pow(10, ceilingDb / 20));
      const limited = needsOffline
        ? (await limitTruePeak(aligned, SAMPLE_RATE, { ceilingDb, releaseMs, signal })).channels
        : aligned;
      if (signal?.aborted) throw cancelled();
      const out = createBufferLike(rendered, limited.length, regionFrames);
      return await copyChannelsToAudioBuffer(out, limited, { signal });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      for (const source of sources) { try { source.stop(); source.disconnect(); } catch { /* already ended */ } }
      // dispose() never waits on worklet loads, so a stalled one cannot hold this.
      void render.dispose();
    }
  }

  /**
   * Release all audio resources; the instance is unusable afterwards.
   * Bounded: it never waits on a worklet load (a load that settles later sees
   * `_disposed` and does nothing). Closes the AudioContext only when this mixer
   * created it. Idempotent — repeat calls return the first call's promise.
   * @returns {Promise<void>}
   */
  dispose() {
    if (this._disposePromise) return this._disposePromise;
    this._disposed = true;
    this._stemLoadGen = (this._stemLoadGen || 0) + 1; // abandon in-flight loadStemsAsync
    this.stop();
    for (const node of [this.speakerGain, this.cleanGain, this.voiceMuteGain,
      this.noiseGain, this.noiseMuteGain, this.gateInput, this.gate,
      this.highpass, this.lowpass,
      this.lowShelf, this.eqLowMid, this.eqMid, this.eqHighMid,
      this.highShelf, ...this._graphicChain, this.tiltLow, this.tiltHigh,
      this.compressor, this.compEngagedGain, this.compBypass, this.compBypassGain, this.compOut,
      this.makeupGain,
      this.deEsserInput, this.deEsser, this.outputTrim,
      this.wetGain, this.dryDelay, this.dryGain,
      this.stereoIn, this.msSplit, this.sideRNeg, this.midGain, this.sideGain,
      this.widthGain, this.sideSNeg, this.leftSum, this.rightSum, this.msMerge,
      this.limiter, this.limiterEngagedGain, this.limiterBypass, this.limiterBypassGain, this.limiterOut,
      this.ceilingIn, this.ceilingShaper, this.ceilingOut,
      this.masterGain, this.analyser, ...Object.values(this._compare || {})]) {
      if (!node) continue;
      try { node.disconnect(); } catch { /* already disconnected */ }
    }
    for (const worklet of [this.gate, this.deEsser, this.truePeakLimiter]) {
      try { worklet?.disconnect?.(); } catch { /* already disconnected */ }
      try { worklet?.port?.close?.(); } catch { /* already closed */ }
    }
    this.gate = null;
    this.deEsser = null;
    this.truePeakLimiter = null;
    // Drop stem references so a retained (or leaked) mixer pins no audio.
    this.cleanBuffer = null;
    this.noiseBuffer = null;
    this._referenceBuffer = null;
    this._referenceGen = (this._referenceGen || 0) + 1;
    this._segments = [];
    this._speakers = new Map();
    this._rampingParams.clear();
    const close = this._ownsContext && typeof this.ctx.close === 'function'
      ? Promise.resolve().then(() => this.ctx.close()).catch(() => { /* already closed */ })
      : Promise.resolve();
    this._disposePromise = close.then(() => undefined);
    return this._disposePromise;
  }
}

/**
 * Empty AudioBuffer of the given shape, from the buffer's own context class
 * when available (AudioBuffer constructor), else via an offline context.
 */
function createBufferLike(like, channels, length) {
  const opts = { numberOfChannels: channels, length: Math.max(1, length), sampleRate: like.sampleRate };
  if (typeof globalThis.AudioBuffer === 'function') return new globalThis.AudioBuffer(opts);
  const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  return new Offline(channels, opts.length, like.sampleRate).createBuffer(channels, opts.length, like.sampleRate);
}

function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

export default PlaybackMixer;
