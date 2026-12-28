/*
 * VoiceIsolate Pro — Engineer spectral controls (Layer 2 classic-worker helper)
 *
 * Loaded by MLWorker with importScripts(). This file intentionally has no DOM,
 * Web Audio, model, or app-shell dependency: it applies the Process-time
 * Engineer snapshot inside MLWorker's existing fused STFT/iSTFT cycle.
 */
'use strict';

(function installEngineerSpectralControls(scope) {
  const VERSION = 1;
  const EPSILON = 1e-12;

  const RANGES = Object.freeze({
    nrAmount: [0, 100], nrSensitivity: [0, 100], nrSpectralSub: [0, 100],
    nrFloor: [-120, -20], nrSmoothing: [0, 100],
    formantShift: [-12, 12], derevAmt: [0, 100], derevDecay: [0, 100],
    harmRecov: [0, 100], harmOrder: [1, 8],
    voiceFocusLo: [50, 1000], voiceFocusHi: [1000, 16000],
    whisperLift: [0, 40], crowdNull: [0, 100], bassCrush: [0, 100],
    reverbStrip: [0, 2000], voiceTunnel: [0, 100], musicKill: [0, 100],
    snrFloor: [-80, -20], whisperMode: [0, 3], whisperClarity: [0, 100],
    whisperSensitivity: [0, 100], whisperThreshold: [0, 100],
    transientShaper: [-100, 100], breathControl: [0, 100],
    roomCorrection: [0, 100], subHarmonic: [0, 100],
    fricativeGuard: [0, 1],
  });

  const DEFAULTS = Object.freeze({
    nrAmount: 52, nrSensitivity: 48, nrSpectralSub: 35, nrFloor: -68, nrSmoothing: 32,
    formantShift: 0, derevAmt: 0, derevDecay: 30, harmRecov: 0, harmOrder: 3,
    voiceFocusLo: 100, voiceFocusHi: 4500,
    whisperLift: 0, crowdNull: 0, bassCrush: 0, reverbStrip: 0, voiceTunnel: 0,
    musicKill: 0, snrFloor: -52, whisperMode: 0, whisperClarity: 65,
    whisperSensitivity: 55, whisperThreshold: 50, transientShaper: 0,
    breathControl: 0, roomCorrection: 0, subHarmonic: 0,
    fricativeGuard: 1,
  });

  function finite(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  /** Defensive duplicate of the wire contract; the canonical builder lives in ParameterSchema. */
  /** Profiles whose pinned goldens predate the guard (tests/perf-bundle-identity.test.js). */
  const GUARD_OFF_PROFILES = new Set(['whisper-boost', 'surveillance']);

  function sanitizeProcessingConfig(input) {
    if (!input || Number(input.version) !== VERSION || !input.spectral) return null;
    const spectral = {};
    for (const [id, range] of Object.entries(RANGES)) {
      spectral[id] = clamp(finite(input.spectral[id], DEFAULTS[id]), range[0], range[1]);
    }
    // DSP-02 scoping: the fricative guard was measured on the Voice Clarity
    // profile only (canonical or diverged). It is ON by default for that
    // profile and OFF for every other preset / unprofiled config, unless
    // the caller sets fricativeGuard explicitly (measurement ablation).
    // This keeps the pinned Whisper Boost / Surveillance goldens
    // bit-identical (tests/perf-bundle-identity.test.js): the guard changes
    // their output on whisper fixtures, and re-pinning those goldens is a
    // separate, deliberate decision — not a side effect of this guard.
    //
    // Sibilance follow-up (2026-12-13): the default Engineer preset is
    // Podcast Clean, not Voice Clarity, so the guard was off on the path
    // users actually hit and the focus shelf (voiceFocusHi 4 kHz, x0.649
    // at nrAmount 55) plus the NR term cut synthetic /s/ bursts by 4.4 dB
    // in 4-8 kHz on top of the mask (measured; no sibilance measurement
    // ever justified that cut). The guard, now an adaptive capped
    // de-esser (see DEESS_* below), is on for every profile except the
    // whisper presets (Whisper Boost, Surveillance) and any config running
    // a whisper mode: those keep it off so their pinned goldens stay
    // bit-identical; changing them is a separate, deliberate re-pin.
    if (input.spectral.fricativeGuard === undefined) {
      const profileId = input.standard?.profileId;
      const whisperProfile = GUARD_OFF_PROFILES.has(profileId) || Math.round(spectral.whisperMode) > 0;
      spectral.fricativeGuard = profileId === 'voice-clarity' || !whisperProfile ? 1 : 0;
    }
    if (spectral.voiceFocusHi - spectral.voiceFocusLo < 300) {
      spectral.voiceFocusHi = Math.min(RANGES.voiceFocusHi[1], spectral.voiceFocusLo + 300);
    }
    return {
      version: VERSION,
      revision: typeof input.revision === 'string' ? input.revision.slice(0, 96) : null,
      spectral,
    };
  }

  /** Music Kill stability smoothing per frame (one-pole). */
  const MUSIC_STABILITY_SMOOTH = 0.6;
  /** Whisper-lift fade-in half width, in speech-confidence units. */
  const WHISPER_LIFT_KNEE = 0.1;
  /** Crowd Null confidence power smoothing per frame (one-pole, ≈1.4 hops). */
  const CONFIDENCE_SMOOTH = 0.5;

  /**
   * DSP-02 fricative guard (LOCAL 2026-11-25). The engineer processor was
   * measured as the fricative-loss stage (ablation, measure-fricatives.cjs):
   * removing it takes loud-speech fricative preservation from -2.34 dB to
   * +1.59 dB, while the BSRNN mask alone preserves fricatives (+1.97 dB)
   * and the HfPostFilter costs only ~0.2 dB. The loss is the focus-band
   * shelf above voiceFocusHi (x0.585 above ~4.7 kHz on Voice Clarity) plus
   * the NR / whisper-confidence terms as the noise floor adapts through a
   * fricative — all of which treat sibilants as HF noise.
   *
   * Detection (per frame, on the INPUT magnitudes — before this pass's own
   * attenuation) uses three signals, calibrated on the fixture set
   * (fricative-guard-calibrate.cjs):
   *   - HF ratio E(3.5-9 kHz)/(E(3.5-9 kHz)+E(0.3-3.4 kHz)): fricative
   *     frames 0.52-0.81, vowel frames 0.09-0.17. Threshold 0.35/0.55.
   *   - Vowel context: harmonic peakiness (max/mean power) in 0.3-3.4 kHz.
   *     Vowel frames measure 77-111; every non-speech control frame measures
   *     <= 11. A vowel frame within the last 300 ms is REQUIRED — hfRatio
   *     and flatness alone cannot distinguish a fricative from a hiss
   *     (hiss-s: hfRatio 0.97, flatness 0.49). Word-initial fricatives with
   *     no preceding vowel were NOT protected (documented limitation,
   *     fixed 2026-11-30 — see the future-vowel path below).
   *   - Future-vowel confirmation (word-initial / post-pause /
   *     recording-start, LOCAL 2026-11-30): the worker hands the processor
   *     the whole batch's magnitudes, so the guard can look ahead ~350 ms
   *     inside the batch for a vowel FOLLOWING the fricative. A following
   *     vowel confirms the HF event is speech — but only while the HF event
   *     is still short (HF-run cap, below): a long hiss that happens to end
   *     right before a vowel is not protected. The lookahead is bounded by
   *     the frames remaining in the batch (framesRemaining, passed by
   *     MLWorker); with none visible the guard falls back to the causal
   *     past-vowel rule, so the last ~350 ms of a batch is unprotected
   *     when there is no next batch to look into (the last batch of a
   *     file, or a single-batch file) — a known, pinned degradation
   *     (see the batch-boundary test). With a next batch prefetched
   *     (nit 3), the lookahead crosses the boundary via nextMags.
   *   - HF-run cap: consecutive STRONG HF-dominant frames (hfRatio >
   *     0.75 — only /s/ /z/ and hiss consume the budget; background
   *     noise at 0.59-0.71 and weak fricatives at 0.51-0.66 do not, so a
   *     white-noise pause cannot exhaust it). A fricative is short
   *     (<= ~300 ms); a hiss runs indefinitely. The future-vowel term is
   *     only available while the TOTAL HF event is <= ~350 ms — the run
   *     so far plus the run still ahead (counted in the lookahead). A
   *     run-so-far cap alone does not bound the event: a frame in the
   *     middle of a 600 ms hiss has a short run-so-far and can see the
   *     vowel, so it would fire. The total-run rule blocks it.
   *   - A frame is vowel context only if it is NOT itself HF-dominant:
   *     a window spanning an HF-event → vowel boundary is both peaky
   *     (vowel harmonics) and HF-rich (the event), and letting it set the
   *     vowel timer made the guard self-trigger on the last frames of a
   *     hiss ending right before a vowel (hiss-before-vowel control:
   *     +0.8 dB leak on unpatched main). Genuine vowel frames have
   *     hfRatio 0.09-0.17, far below the fricative threshold, so this does
   *     not change medial protection.
   *   - Temporal continuity: the evidence must persist across frames
   *     (attack ramp over 2 frames, release decay) — a 1-frame HF burst is
   *     a transient, not a fricative.
   * Protection blends the per-bin gain toward the de-esser gain (DEESS_*) in the
   * fricative band, proportional to confidence — conservative when
   * confidence is low; the target is the de-esser gain, so a normal
   * sibilant is restored to unity and a harsh one is pulled down by at
   * most DEESS_MAX_REDUCTION_DB. The existing one-pole gain smoothing
   * spreads the blend over frames, so there are no sudden gain steps.
   */
  const FRIC_BAND_LO_HZ = 2500;
  const FRIC_BAND_HI_HZ = 9000;
  const FRIC_HF_RATIO_LO = 0.35;
  const FRIC_HF_RATIO_HI = 0.55;
  const FRIC_VOWEL_PEAKINESS = 40;
  const FRIC_VOWEL_WINDOW_SEC = 0.30;
  /** DSP-02 word-initial: how far ahead to look for a confirming vowel. */
  const FRIC_FUTURE_VOWEL_WINDOW_SEC = 0.35;
  /** DSP-02 word-initial: an HF event longer than this is a hiss, not a fricative. */
  const FRIC_MAX_HF_RUN_SEC = 0.35;
  /**
   * DSP-02 word-initial: the HF-run counter (past + future) counts only
   * STRONG HF events, hfRatio above this. Background white noise measures
   * hfRatio 0.59-0.71 and weak fricatives (/f/ /v/ /th/ /dh/ /sh/ /zh/)
   * 0.51-0.66, so a 0.35 threshold lets a 400 ms white-noise pause
   * exhaust the run cap before the fricative it precedes — the
   * post-pause fricative is then unprotected. At 0.75 only /s/ /z/
   * (0.76-0.85) and hiss (0.97) consume the budget; weaker fricatives
   * do not consume it, so they are protected whenever a vowel follows
   * (their run is 0, under the cap). The trade-off is explicit: a long
   * weak-fricative event (e.g. a sustained 600 ms /sh/) is not run-capped
   * and would be protected — a sustained fricative is speech-like, and
   * the cap's job is the steady-state hiss, which is /s/-shaped and
   * counted. Calibrated on the fixture set (see
   * tests/fricative-guard-word-initial.test.js).
   */
  const FRIC_HF_RUN_RATIO = 0.75;
  /**
   * Adaptive, capped de-esser (sibilance follow-up, 2026-12-13). Replaces
   * the fixed guard floor (0.8 = -1.9 dB on every protected fricative).
   * On a frame the guard has confirmed as speech sibilance, the fricative
   * band gain is set by a split-band de-esser gain computer instead of the
   * noise shelf: the sidechain is the frame's sibilant-band energy
   * (3.5-9 kHz) relative to the recent vowel mid-band energy (0.3-3.4 kHz,
   * peak-held over ~0.5 s), and the static curve is the hard-knee
   * compressor of Giannoulis, Massberg & Reiss, "Digital Dynamic Range
   * Compressor Design - A Tutorial and Analysis", JAES 60(6), 2012:
   *   reduction = (1 - 1/RATIO) * max(0, ratioDb - THRESHOLD_DB),
   * capped at DEESS_MAX_REDUCTION_DB. The relative (band-to-speech)
   * sidechain is the classic split-band de-esser topology (Zolzer, DAFX,
   * 2nd ed., Wiley 2011, sec. 4.2.3), made level-independent by referencing
   * the speaker's own vowels instead of an absolute threshold.
   * - Sibilance at or below the threshold: gain 1 (untouched by this pass).
   * - Harsh sibilance: reduced, never by more than the cap.
   * - Frames the guard does not confirm (noise, hiss without vowel
   *   context, vowels): the existing gain path is unchanged.
   * Threshold: synthetic /s/ in the fricative fixtures and the pass-4
   * speech fixture measures within the band below it; an exaggerated
   * 6 kHz /s/ (+12 dB) measures above it (tests/sibilance-deesser.test.js).
   */
  const DEESS_THRESHOLD_DB = 6;
  const DEESS_RATIO = 3;
  const DEESS_MAX_REDUCTION_DB = 4;
  const DEESS_VOWEL_REF_TAU_SEC = 0.5;

  function smoothStep(value, edge0, edge1) {
    if (edge0 === edge1) return value >= edge1 ? 1 : 0;
    const x = clamp((value - edge0) / (edge1 - edge0), 0, 1);
    return x * x * (3 - 2 * x);
  }

  /**
   * Create per-channel, allocation-free state for the one existing spectral
   * pass. applyFrame mutates positive-frequency complex bins in place.
   */
  function createEngineerFrameProcessor(input, geometry) {
    const config = sanitizeProcessingConfig(input);
    if (!config) return null;
    const bins = Math.max(1, Math.floor(finite(geometry?.bins, 0)));
    const fftSize = Math.max(2, Math.floor(finite(geometry?.fftSize, bins * 2 - 2)));
    const sampleRate = Math.max(8000, finite(geometry?.sampleRate, 48000));
    const hop = Math.max(1, finite(geometry?.hop, Math.max(1, fftSize / 4)));
    const binHz = sampleRate / fftSize;
    const s = config.spectral;
    const noiseFloor = new Float32Array(bins);
    const previousGain = new Float32Array(bins);
    const reverbTail = new Float32Array(bins);
    const previousMagnitude = new Float32Array(bins);
    // Per-bin stability, smoothed over frames, for Music Kill: the raw
    // frame-to-frame ratio is random on noise and flickered the gain.
    const musicStability = new Float32Array(bins);
    // Per-bin power smoothed over frames for the Crowd Null confidence. On noise the instantaneous magnitude is
    // Rayleigh-random, so a per-frame confidence flickered the gain.
    const confidencePower = new Float32Array(bins);
    const warpMagnitude = new Float32Array(bins);
    // Float64 keeps Math.sqrt at Number precision; Float32 narrowed the reused |bin|.
    const frameMag = new Float64Array(bins);
    let initialized = false;

    const mode = Math.round(s.whisperMode);
    const modeStrength = [0, 0.22, 0.48, 0.72][mode] || 0;
    const nrStrength = (s.nrAmount / 100) * (0.25 + (s.nrSpectralSub / 100) * 0.75);
    const nrFloorGain = Math.pow(10, s.nrFloor / 20);
    // snrFloor is dBFS; source magnitudes are un-normalised STFT units
    // (a sine of amplitude A reads ~A*fftSize/4 at its bin, Hann coherent
    // gain). Comparing raw magnitudes against 10^(dB/20) made the term
    // dead (0.0025 against O(1-10) bins). Convert to STFT units.
    const snrFloorMag = Math.pow(10, s.snrFloor / 20) * (fftSize / 4);
    const smoothing = 0.05 + (s.nrSmoothing / 100) * 0.9;
    const noiseTrack = 0.005 + ((100 - s.nrSensitivity) / 100) * 0.12;
    // Semitone contract: ±12 moves the spectral envelope by one octave.
    const formantRatio = Math.pow(2, s.formantShift / 12);
    const derevStrength = Math.min(1, (s.derevAmt + s.roomCorrection * 0.5) / 100);
    const reverbStripStrength = Math.min(1, s.reverbStrip / 2000);
    const tailDecay = Math.exp(-hop / sampleRate / (0.04 + (s.derevDecay / 100) * 0.76));
    const harmonicStrength = s.harmRecov / 100;
    const harmonicOrder = Math.round(s.harmOrder);
    const focusEdge = Math.max(100, Math.min(700, (s.voiceFocusHi - s.voiceFocusLo) * 0.12));
    const focusOutsideGain = 1 - Math.min(0.82, 0.12 + (s.nrAmount / 100) * 0.42 + modeStrength * 0.35);
    const tunnelStrength = s.voiceTunnel / 100;
    const crowdStrength = s.crowdNull / 100;
    const bassStrength = s.bassCrush / 100;
    const musicStrength = s.musicKill / 100;
    const whisperLift = Math.pow(10, s.whisperLift / 40 * 12 / 20);
    const clarityFloor = 0.12 + (s.whisperClarity / 100) * 0.58;
    // Mode-strength scaling (Dec 26): the whisper-confidence cut used to
    // apply at full strength whenever mode>0 or lift>0, so Light cut faint
    // bins as hard as Forensic (~x0.5, -6 dB, stacked on NR + focus shelf).
    // Scale the cut depth by modeStrength (Light 0.22 / Medium 0.48 /
    // Forensic 0.72, normalised so Forensic keeps the old full cut);
    // lift-only configs get Light-equivalent gentleness.
    const whisperCutStrength = mode > 0 ? modeStrength / 0.72 : 0.22 / 0.72;
    const effectiveClarityFloor = 1 - (1 - clarityFloor) * whisperCutStrength;
    const whisperSensitivity = s.whisperSensitivity / 100;
    const whisperThreshold = 0.5 + (s.whisperThreshold / 100) * 2.5;
    const transientAmount = s.transientShaper / 100;
    const breathStrength = s.breathControl / 100;
    // DSP-02 fricative guard: 0 disables it (measurement ablation only —
    // the builder never emits the id, so sanitize defaults it to 1).
    const guardEnabled = s.fricativeGuard > 0;
    const fricKSp0 = Math.max(1, Math.ceil(300 / binHz));
    const fricKSp1 = Math.min(bins - 1, Math.floor(3400 / binHz));
    const fricKHf0 = Math.max(1, Math.ceil(3500 / binHz));
    const fricKHf1 = Math.min(bins - 1, Math.floor(9000 / binHz));
    const fricFrameSec = hop / sampleRate;
    let fricVowelTimer = 0;
    let fricConfidence = 0;
    // DSP-02 word-initial: frame counts derived from seconds (hop varies
    // with file length — adaptiveHopSize — so these are not constants).
    const fricFutureFrames = Math.max(0, Math.ceil(FRIC_FUTURE_VOWEL_WINDOW_SEC / fricFrameSec));
    const fricMaxHfRunFrames = Math.max(1, Math.ceil(FRIC_MAX_HF_RUN_SEC / fricFrameSec));
    let fricHfRunFrames = 0;
    // De-esser: peak-held vowel mid-band energy and the current frame gain.
    let deEssVowelRef = 0;
    let deEssGain = 1;
    const deEssRefDecay = Math.exp(-fricFrameSec / DEESS_VOWEL_REF_TAU_SEC);
    // DSP-02 diagnostics (last frame only; measurement/test use, not audio).
    const fricDiagnostics = {
      confidence: 0, hfRatio: 0, peakiness: 0, vowelTimer: 0,
      meanNoiseRatioHf: 0, futureVowel: 0, hfRunFrames: 0, lookaheadFrames: 0,
      futureHfRun: 0, sibilanceRatioDb: 0, deEssGain: 1,
    };
    // Breath frames are quiet relative to the surrounding speech. frameEnergy
    // is in un-normalised STFT units (a −20 dBFS broadband signal measures ≈ 4
    // at this geometry), so a fixed constant cannot describe "between
    // phrases"; a slow peak tracker of the frame level can. Release ≈ 2 s so
    // the level still refers to the last phrase while the breath is taken.
    const BREATH_RELATIVE_LEVEL = Math.pow(10, -24 / 20);
    const speechLevelDecay = Math.exp(-hop / sampleRate / 2);
    let speechLevel = 0;
    // Narrowband detection: cumulative source energy above 8 kHz vs the
    // 300 Hz-4 kHz speech band. An 8/16 kHz-origin source decoded to
    // 48 kHz has essentially no >8 kHz energy; the focus shelf above
    // voiceFocusHi would then cut the source's only consonant octave.
    // Once narrowband is established the above-focus shelf is disabled.
    let bandEnergyMid = 0;
    let bandEnergyHi = 0;
    let bandFrames = 0;
    let narrowband = false;
    let bandDecided = false;
    const subHarmonicStrength = s.subHarmonic / 100;

    // preRoll: a reflect-padded frame before sample 0. It is processed like any
    // other frame but must not seed the reverb tail, or the opening onset is
    // later attenuated as reverb of its own mirror.
    // framesRemaining: frames in the current batch from this frame onward
    // (MLWorker passes count - b). The guard reads at most that many
    // future frames from sourceMagnitude for the word-initial lookahead;
    // callers that omit it get the old causal behavior (lookahead 0).
    // nextMags: magnitudes of the NEXT batch, or null. MLWorker passes the
    // prefetched next batch so the lookahead can cross a batch boundary
    // (nit 3); a fricative at the tail of a batch otherwise sees no vowel
    // ahead of it even when one starts in the next batch. nextMags is read
    // only past the end of the current batch, never for frames inside it.
    function applyFrame(re, im, sourceMagnitude, offset, preRoll = false, framesRemaining = 0, nextMags = null) {
      if (!re || !im || !sourceMagnitude) return;
      const maxBins = Math.min(bins, re.length, im.length, sourceMagnitude.length - offset);
      if (maxBins <= 0) return;

      let frameEnergy = 0;
      // DSP-02 fricative detection features, from the INPUT magnitudes
      // (before this pass's own attenuation).
      let fricEHF = 0;
      let fricESp = 0;
      let fricMaxSp = 0;
      for (let k = 0; k < maxBins; k++) {
        const mag = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
        frameMag[k] = mag;
        frameEnergy += mag * mag;
        if (!bandDecided) {
          const srcMag = sourceMagnitude[offset + k];
          const hzBand = k * binHz;
          if (hzBand >= 300 && hzBand <= 4000) bandEnergyMid += srcMag * srcMag;
          else if (hzBand > 8000) bandEnergyHi += srcMag * srcMag;
        }
        if (!initialized) {
          noiseFloor[k] = Math.max(sourceMagnitude[offset + k] * 0.5, EPSILON);
          previousGain[k] = 1;
          previousMagnitude[k] = mag;
        }
        {
          const src = sourceMagnitude[offset + k];
          const p = src * src;
          if (k >= fricKHf0 && k <= fricKHf1) fricEHF += p;
          if (k >= fricKSp0 && k <= fricKSp1) {
            fricESp += p;
            if (p > fricMaxSp) fricMaxSp = p;
          }
        }
      }
      // DSP-02: update the fricative-guard confidence once per frame.
      if (guardEnabled) {
        const nSp = Math.max(1, fricKSp1 - fricKSp0 + 1);
        const meanSp = fricESp / nSp;
        const peakiness = fricMaxSp / (meanSp + EPSILON);
        const hfRatio = fricEHF / (fricEHF + fricESp + EPSILON);
        // A frame is vowel context only if it is NOT itself HF-dominant
        // (see the header comment): a window spanning an HF-event →
        // vowel boundary is both peaky and HF-rich, and letting it set
        // the timer self-triggered the guard on the last frames of a
        // hiss ending right before a vowel.
        const isVowelFrame = meanSp > 1e-6 && peakiness > FRIC_VOWEL_PEAKINESS
          && hfRatio <= FRIC_HF_RATIO_LO;
        if (isVowelFrame) fricVowelTimer = FRIC_VOWEL_WINDOW_SEC;
        else fricVowelTimer = Math.max(0, fricVowelTimer - fricFrameSec);
        if (!preRoll) {
          deEssVowelRef = isVowelFrame
            ? Math.max(fricESp, deEssVowelRef * deEssRefDecay)
            : deEssVowelRef * deEssRefDecay;
        }
        // No vowel reference yet (word-initial): no basis for calling the
        // sibilant harsh, so leave it untouched (gain 1).
        const sibilanceRatioDb = deEssVowelRef > EPSILON && fricEHF > EPSILON
          ? 10 * Math.log10(fricEHF / deEssVowelRef)
          : -Infinity;
        const deEssReductionDb = Math.min(
          DEESS_MAX_REDUCTION_DB,
          Math.max(0, sibilanceRatioDb - DEESS_THRESHOLD_DB) * (1 - 1 / DEESS_RATIO),
        );
        deEssGain = Math.pow(10, -deEssReductionDb / 20);
        fricDiagnostics.sibilanceRatioDb = sibilanceRatioDb;
        fricDiagnostics.deEssGain = deEssGain;
        // Consecutive STRONG HF-dominant frames: how long the current
        // HF event has been running. A fricative is short; a hiss is
        // not. Only strong events (hfRatio > FRIC_HF_RUN_RATIO) consume
        // the budget — background noise must not (see the constant).
        if (hfRatio > FRIC_HF_RUN_RATIO) fricHfRunFrames++;
        else fricHfRunFrames = 0;
        // DSP-02 word-initial: look ahead inside the batch for a vowel
        // following this frame. The batch's magnitudes are already in
        // sourceMagnitude (MLWorker computed the whole batch's STFT
        // before this frame's gain pass); the lookahead is bounded by
        // the frames remaining in the batch and by the array itself, so
        // it can never read a stale frame from a previous batch. When
        // nextMags is supplied (the prefetched next batch), the lookahead
        // reads past the end of this batch from it (nit 3), bounded by
        // the frames remaining in this batch plus the next batch's length.
        const remaining = Number.isFinite(framesRemaining) ? Math.floor(framesRemaining) : 0;
        const maxByArray = Math.max(0, Math.floor((sourceMagnitude.length - offset) / bins) - 1);
        const nextFrames = nextMags ? Math.max(0, Math.floor(nextMags.length / bins)) : 0;
        const lookaheadFrames = Math.max(0, Math.min(
          fricFutureFrames, Math.max(0, remaining - 1) + nextFrames, maxByArray + nextFrames,
        ));
        let futureVowel = false;
        // Consecutive STRONG HF-dominant frames AHEAD of this one: how
        // much longer the current HF event runs. The run cap must bound
        // the TOTAL event length (past + future), not just the past — a
        // frame in the middle of a 600 ms hiss has a short run-so-far
        // but the event is long, and it can see the vowel inside the
        // lookahead window. Counting the future run stops the guard
        // firing on the middle of a long hiss. The future run ends at
        // the first frame that is not a strong HF event (a vowel, a
        // gap, or silence). Same strong-event threshold as the past run,
        // so background noise ahead does not inflate the total either.
        let futureHfRun = 0;
        let futureHfRunEnded = false;
        // Nit 4 (perf): the scan only matters when this frame is an HF
        // candidate with no past vowel to confirm it already, so it is
        // gated on hfRatio > LO and fricVowelTimer <= 0. Skipping it is
        // audio-neutral (hasEvidence is already true via the past vowel,
        // or false via the ratio); only the diagnostics read 0 for the
        // skipped frames.
        const needsLookahead = hfRatio > FRIC_HF_RATIO_LO && fricVowelTimer <= 0;
        for (let w = 1; needsLookahead && w <= lookaheadFrames; w++) {
          // w < remaining: this batch; w >= remaining: the next batch.
          // The first next-batch frame is at w === remaining (remaining
          // counts the current frame). Latent case remaining === 0: the
          // current frame is not in the batch at all, so w === 1 is
          // already the first next-batch frame — the base is clamped to
          // 1, otherwise the scan skips nextMags frame 0. (Z.ai P2a
          // suggested only a `remaining > 0` inBatch check, which does
          // not fix the offset; the clamp is the actual fix. Unreachable
          // from MLWorker, which always passes count - b >= 1.)
          const inBatch = w < remaining;
          const srcArr = inBatch ? sourceMagnitude : nextMags;
          const fOff = inBatch ? offset + w * bins : (w - Math.max(remaining, 1)) * bins;
          let fEHF = 0;
          let fESp = 0;
          let fMaxSp = 0;
          for (let k = fricKHf0; k <= fricKHf1; k++) {
            const s = srcArr[fOff + k];
            fEHF += s * s;
          }
          for (let k = fricKSp0; k <= fricKSp1; k++) {
            const s = srcArr[fOff + k];
            const p = s * s;
            fESp += p;
            if (p > fMaxSp) fMaxSp = p;
          }
          const fMeanSp = fESp / nSp;
          const fHfRatio = fEHF / (fEHF + fESp + EPSILON);
          if (!futureHfRunEnded) {
            if (fHfRatio > FRIC_HF_RUN_RATIO) futureHfRun++;
            else futureHfRunEnded = true;
          }
          // A future frame is vowel context only if it is peaky AND not
          // itself HF-dominant (same rule as isVowelFrame): a window
          // spanning an HF-event → vowel boundary is both, and must not
          // confirm the event it belongs to.
          if (!futureVowel && fMeanSp > 1e-6
            && fMaxSp / (fMeanSp + EPSILON) > FRIC_VOWEL_PEAKINESS
            && fHfRatio <= FRIC_HF_RATIO_LO) {
            futureVowel = true;
          }
        }
        const pastVowel = fricVowelTimer > 0;
        const futureVowelConfirmed = futureVowel
          && fricHfRunFrames + futureHfRun <= fricMaxHfRunFrames;
        const hasEvidence = hfRatio > FRIC_HF_RATIO_LO && (pastVowel || futureVowelConfirmed);
        const target = hasEvidence
          ? smoothStep(hfRatio, FRIC_HF_RATIO_LO, FRIC_HF_RATIO_HI)
          : 0;
        if (target > fricConfidence) {
          // Attack over ~2 frames so onsets are protected promptly; the
          // ramp itself is the continuity requirement — a 1-frame HF burst
          // reaches at most half confidence for one frame.
          fricConfidence = Math.min(target, fricConfidence + 0.5);
        } else {
          // Release decay covers the fricative's decay tail.
          fricConfidence = Math.max(target, fricConfidence * 0.6);
        }
        fricDiagnostics.confidence = fricConfidence;
        fricDiagnostics.hfRatio = hfRatio;
        fricDiagnostics.peakiness = peakiness;
        fricDiagnostics.vowelTimer = fricVowelTimer;
        fricDiagnostics.futureVowel = futureVowel ? 1 : 0;
        fricDiagnostics.hfRunFrames = fricHfRunFrames;
        fricDiagnostics.lookaheadFrames = lookaheadFrames;
        fricDiagnostics.futureHfRun = futureHfRun;
      }
      // Speech evidence for speech-aware noise tracking: harmonic peakiness
      // in the speech band without HF dominance (same vowel test as the
      // fricative guard). Stationary noise has peakiness ~<=11, vowels
      // 77-111, so noise-only frames keep normal tracking.
      const speechEvidence = (() => {
        const nSp = Math.max(1, fricKSp1 - fricKSp0 + 1);
        const meanSp = fricESp / nSp;
        const peakiness = fricMaxSp / (meanSp + EPSILON);
        const hfRatio = fricEHF / (fricEHF + fricESp + EPSILON);
        return meanSp > 1e-6 && peakiness > FRIC_VOWEL_PEAKINESS
          && hfRatio <= FRIC_HF_RATIO_LO;
      })();
      if (!bandDecided && !preRoll) {
        bandFrames++;
        if (bandEnergyMid > 0) {
          const isNarrow = bandEnergyHi < bandEnergyMid * 1e-4;
          if (!isNarrow) {
            // Wideband evidence (>8 kHz energy present) is conclusive at once.
            narrowband = false;
            bandDecided = true;
          } else if (bandFrames >= 20) {
            // Narrowband stays provisional until enough frames accumulate so a
            // quiet or low-frequency intro cannot lock out wideband processing.
            narrowband = true;
            if (bandFrames >= 200) bandDecided = true;
          }
        }
      }
      frameEnergy = Math.sqrt(frameEnergy / Math.max(1, maxBins));
      if (!preRoll) speechLevel = Math.max(frameEnergy, speechLevel * speechLevelDecay);
      const breathFrame = breathStrength > 0 && frameEnergy < speechLevel * BREATH_RELATIVE_LEVEL;
      // DSP-02 diagnostics: mean noiseRatio over the fricative HF band.
      let fricNoiseRatioSum = 0;
      let fricNoiseRatioCount = 0;

      for (let k = 0; k < maxBins; k++) {
        const hz = k * binHz;
        const source = Math.max(EPSILON, sourceMagnitude[offset + k]);
        const mag = frameMag[k];
        const priorNoise = noiseFloor[k] || source;
        // Speech-aware tracking: on frames near the recent speech level,
        // upward noise-floor tracking mostly learns the speech itself
        // (continuous vehicle noise + faint speech), so faint bins then
        // read as noise. Slow it to 15% there; gaps track normally.
        const trackRate = speechEvidence && frameEnergy > speechLevel * 0.5
          ? noiseTrack * 0.15 : noiseTrack;
        noiseFloor[k] = source < priorNoise
          ? source
          : priorNoise + (source - priorNoise) * trackRate;
        const noiseRatio = clamp(noiseFloor[k] / source, 0, 1);
        if (guardEnabled && k >= fricKHf0 && k <= fricKHf1) {
          fricNoiseRatioSum += noiseRatio;
          fricNoiseRatioCount++;
        }
        let gain = Math.max(nrFloorGain, 1 - nrStrength * noiseRatio * 0.82);

        // Protect a soft speech band; the shape changes directly with both
        // focus controls and avoids a hard edge that would ring in the iSTFT.
        const below = 1 - smoothStep(hz, s.voiceFocusLo - focusEdge, s.voiceFocusLo + focusEdge);
        const above = narrowband
          ? 0
          : smoothStep(hz, s.voiceFocusHi - focusEdge, s.voiceFocusHi + focusEdge);
        gain *= 1 - (below + above - below * above) * (1 - focusOutsideGain);

        // Tail prediction provides a low-cost dereverb/reverb-strip control.
        const confPower = initialized
          ? confidencePower[k] * CONFIDENCE_SMOOTH + mag * mag * (1 - CONFIDENCE_SMOOTH)
          : mag * mag;
        confidencePower[k] = confPower;
        const confMag = Math.sqrt(confPower);

        const tail = reverbTail[k] * tailDecay;
        if (!preRoll) reverbTail[k] = Math.max(mag, tail);
        if (derevStrength > 0 || reverbStripStrength > 0) {
          const tailRatio = clamp(tail / Math.max(mag, EPSILON), 0, 1);
          gain *= Math.max(0.08, 1 - tailRatio * (derevStrength * 0.58 + reverbStripStrength * 0.72));
        }

        // Extreme controls stay intentionally bounded for Android/WebView but
        // every point in their declared range changes the per-bin gain.
        if (bassStrength > 0 && hz < 80 + bassStrength * 2000) {
          gain *= 1 - bassStrength * (0.55 + 0.4 * (1 - hz / Math.max(1, 80 + bassStrength * 2000)));
        }
        if (crowdStrength > 0 && hz >= 200 && hz <= 2500) {
          const confidence = confMag / (confMag + noiseFloor[k] * (1.2 - whisperSensitivity * 0.55) + EPSILON);
          gain *= 1 - crowdStrength * (1 - confidence) * 0.78;
        }
        if (musicStrength > 0) {
          const prior = previousMagnitude[k] || mag;
          const raw = 1 - clamp(Math.abs(mag - prior) / Math.max(prior, EPSILON), 0, 1);
          const stability = initialized ? musicStability[k] * MUSIC_STABILITY_SMOOTH + raw * (1 - MUSIC_STABILITY_SMOOTH) : raw;
          musicStability[k] = stability;
          gain *= 1 - musicStrength * stability * 0.48;
        }
        if (crowdStrength > 0 || musicStrength > 0 || s.whisperLift > 0) {
          // Soft knee one octave either side of the SNR floor: a hard switch
          // flipped bins hovering at the floor between full and 0.15–0.5 gain
          // every frame (musical noise).
          const belowAbs = 1 - smoothStep(source, snrFloorMag * 0.5, snrFloorMag * 2);
          // Faint-speech guard: a bin with evidence above its tracked
          // noise floor is not noise-only, however quiet it is in dBFS.
          // Without this, activating the units fix would cut every bin
          // of a -41 dBFS source (all below a -52 dBFS floor in STFT units
          // only after conversion) harder than loud harmonics.
          const belowNoise = 1 - smoothStep(source, noiseFloor[k] * 0.8, noiseFloor[k] * 1.6);
          const below = Math.min(belowAbs, belowNoise);
          // Depth capped at 10% of the old dead term's intended cut:
          // full depth fluttered >2 dB/frame on stationary noise once the
          // units fix made the term live (flutter test).
          if (below > 0) gain *= 1 - below * (1 - (0.15 + (1 - crowdStrength) * 0.35)) * 0.1;
        }
        if (tunnelStrength > 0) {
          const f1 = Math.exp(-Math.pow((hz - 1200) / 560, 2));
          const f2 = Math.exp(-Math.pow((hz - 2800) / 850, 2));
          gain *= 1 + tunnelStrength * (f1 * 0.55 + f2 * 0.42);
          if (hz < 250 || hz > 4300) gain *= 1 - tunnelStrength * 0.34;
        }
        if (subHarmonicStrength > 0 && hz > 20 && hz < Math.max(180, s.voiceFocusLo * 1.4)) {
          gain *= 1 + subHarmonicStrength * (1 - hz / Math.max(181, s.voiceFocusLo * 1.4)) * 0.75;
        }
        if (harmonicStrength > 0 && k > harmonicOrder) {
          const fundamental = Math.sqrt(re[Math.max(1, Math.round(k / harmonicOrder))] ** 2
            + im[Math.max(1, Math.round(k / harmonicOrder))] ** 2);
          gain *= 1 + harmonicStrength * clamp(fundamental / (mag + EPSILON), 0, 1.4) * 0.22;
        }
        if (transientAmount !== 0) {
          const prior = previousMagnitude[k] || mag;
          const transient = clamp((mag - prior) / Math.max(prior, EPSILON), -1, 1);
          gain *= 1 + transientAmount * transient * 0.1;
        }
        if (breathFrame && hz > 4500) {
          gain *= 1 - breathStrength * 0.72;
        }

        // Whisper confidence: instantaneous magnitude by default (smoothing it
        // delayed soft onsets, −0.07 dB SI-SDR on Whisper Boost). With Crowd
        // Null on, murmur keeps bins hovering at the confidence threshold, so
        // the confidence blends toward the smoothed magnitude by the Crowd
        // Null strength (Surveillance: worst 19.3 → 12.3 gain flips/s; presets
        // without Crowd Null are bit-identical).
        const whisperMag = crowdStrength > 0 ? mag + (confMag - mag) * crowdStrength : mag;
        const speechConfidence = whisperMag / (whisperMag + noiseFloor[k] * whisperThreshold + EPSILON);
        if (mode > 0 || s.whisperLift > 0) {
          const confidenceGain = effectiveClarityFloor
            + (1 - effectiveClarityFloor) * speechConfidence;
          gain *= confidenceGain;
          // Lift fades in around the confidence threshold instead of
          // switching on, so bins at the threshold do not jump by up to
          // +12 dB between frames.
          const liftOn = 0.35 - whisperSensitivity * 0.18;
          const liftWeight = smoothStep(speechConfidence, liftOn - WHISPER_LIFT_KNEE, liftOn + WHISPER_LIFT_KNEE);
          if (liftWeight > 0) gain *= 1 + (whisperLift - 1) * speechConfidence * liftWeight;
        }

        // DSP-02 fricative guard: on high-confidence fricative frames,
        // blend the gain toward the guard floor in the fricative band, so
        // the focus shelf + NR / whisper terms cannot destroy the sibilant.
        // Proportional to confidence (conservative when low); never raises
        // a gain already above the floor; tapered at the band edges; the
        // one-pole smoothing below spreads the blend over frames.
        // Sibilance follow-up: the blend target is the adaptive, capped
        // de-esser gain (1 for normal sibilance, down to -4 dB for harsh),
        // in both directions — a normal /s/ is restored to unity, a harsh
        // one is pulled down to the de-esser gain even where the noise
        // terms would have left it louder.
        if (guardEnabled && fricConfidence > 0 && hz >= FRIC_BAND_LO_HZ && hz <= FRIC_BAND_HI_HZ) {
          const bandW = smoothStep(hz, 2500, 3200) * (1 - smoothStep(hz, 8200, 9000));
          if (bandW > 0) gain += (deEssGain - gain) * fricConfidence * bandW;
        }

        // nrFloor is the minimum gain any bin may be reduced to by this pass.
        // The NR term alone bottoms out at 0.18 (−15 dB), above every value in
        // the control's −120..−20 dB range, so the floor binds on the combined
        // reduction (NR, focus band, dereverb, Extreme and whisper cuts) or the
        // control does nothing. A convex smoothing blend keeps the floor.
        if (gain < nrFloorGain) gain = nrFloorGain;

        const smoothed = initialized ? previousGain[k] * smoothing + gain * (1 - smoothing) : gain;
        previousGain[k] = Math.max(0, Math.min(4, smoothed));
        previousMagnitude[k] = mag;
        re[k] *= previousGain[k];
        im[k] *= previousGain[k];
      }

      // Formant envelope relocation is intentionally after gain construction:
      // it moves amplitude character but preserves the model-derived phase.
      if (Math.abs(s.formantShift) > 0.001 && Number.isFinite(formantRatio) && formantRatio > 0) {
        for (let k = 0; k < maxBins; k++) {
          const pos = k / formantRatio;
          const i0 = Math.floor(pos);
          // A downward shift asks for source bins past Nyquist. Zeroing those
          // destination bins deleted consonants and air. Keep the bin.
          if (i0 < 0 || i0 >= maxBins) {
            warpMagnitude[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
            continue;
          }
          const i1 = Math.min(maxBins - 1, i0 + 1);
          const t = pos - i0;
          const mag0 = Math.sqrt(re[i0] * re[i0] + im[i0] * im[i0]);
          const mag1 = Math.sqrt(re[i1] * re[i1] + im[i1] * im[i1]);
          warpMagnitude[k] = mag0 * (1 - t) + mag1 * t;
        }
        for (let k = 0; k < maxBins; k++) {
          const destinationMagnitude = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
          const scale = destinationMagnitude > EPSILON
            ? warpMagnitude[k] / destinationMagnitude
            : 0;
          // Preserve each destination bin's model-derived phase: this moves
          // vocal envelope character without frequency-shifting the pitch.
          re[k] *= scale;
          im[k] *= scale;
        }
      }
      if (guardEnabled && fricNoiseRatioCount > 0) {
        fricDiagnostics.meanNoiseRatioHf = fricNoiseRatioSum / fricNoiseRatioCount;
      }
      initialized = true;
    }

    return Object.freeze({
      revision: config.revision,
      applyFrame,
      // DSP-02: last-frame guard diagnostics (measurement/test use only).
      getGuardDiagnostics() {
        return { ...fricDiagnostics, narrowband: narrowband ? 1 : 0,
          effectiveClarityFloor, whisperCutStrength };
      },
    });
  }

  scope.createEngineerFrameProcessor = createEngineerFrameProcessor;
  scope.sanitizeEngineerProcessingConfig = sanitizeProcessingConfig;
})(typeof self !== 'undefined' ? self : globalThis);
