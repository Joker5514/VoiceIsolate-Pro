'use strict';
/**
 * Hybrid separator routing (2026-12-22, measured on Randy's Drive files):
 * - Stereo music: HTD_11k separated harder (mix corr 0.53-0.68 vs BSRNN
 *   0.87-0.91). HTD is music/singing-trained, opt-in, 33 MB, not bundled.
 * - Mono camera / quiet noisy speech: HTD erased the voice (-31 dB,
 *   RMS collapse) unpredictably; BSRNN/DSP retained it. Mono NEVER auto-routes
 *   to HTD. Default lane is always the safe BSRNN/DSP chain.
 * Analysis is sampled (bounded frames) so import/Process never scans a whole
 * long file on the main thread.
 */
import { HTD11K, htd11kEnabled } from './Htd11kSeparator.js';

export const ROUTE_MODES = Object.freeze(['auto', 'music', 'speech-noise']);
export const ROUTE_MODE_KEY = 'vip-route-mode';
export const GTCRN_CASCADE_KEY = 'vip-gtcrn-cascade';
export function gtcrnCascadeEnabled(env = globalThis) {
  try { return env.localStorage?.getItem?.(GTCRN_CASCADE_KEY) !== '0'; } catch { return true; }
}

export function normalizeRouteMode(v) {
  return ROUTE_MODES.includes(v) ? v : 'auto';
}

/**
 * Status-line label for the route toggle. `channels` is the loaded file's
 * channel count when known (null before import): a mono file must never be
 * labelled as running the Music/HTD lane, because mono never routes to HTD
 * (see analyzeHybridRoute) even when Music is selected.
 */
export function routeModeLabel(mode, channels = null) {
  const m = normalizeRouteMode(mode);
  if (channels === 1 && m === 'music') {
    return 'Route: Music selected \u2014 mono file, so Speech/Noise lane (BSRNN); HTD never runs on mono';
  }
  if (channels === 1 && m === 'auto') {
    return 'Route: Auto \u2014 mono file, Speech/Noise lane (BSRNN); HTD never runs on mono';
  }
  if (m === 'music') {
    return 'Route: Music \u2014 HTD_11k opt-in lane for stereo, BSRNN fallback; mono files stay on BSRNN';
  }
  if (m === 'speech-noise') return 'Route: Speech/Noise \u2014 BSRNN lane for camera/mono/white noise';
  return 'Route: Auto \u2014 analyzes file, safe lane by default';
}
export function storedRouteMode(env = globalThis) {
  try { return normalizeRouteMode(env.localStorage?.getItem?.(ROUTE_MODE_KEY)); }
  catch { return 'auto'; }
}

const MAX_SAMPLES = 262144; // ~5.5 s @48k, strided across the file
function sampled(ch) {
  const n = ch?.length || 0;
  if (n <= MAX_SAMPLES) return ch;
  const stride = Math.ceil(n / MAX_SAMPLES);
  const out = new Float32Array(Math.ceil(n / stride));
  for (let i = 0, j = 0; i < n; i += stride) out[j++] = ch[i];
  return out;
}

/** Spectral flatness + band-energy music proxy via 2048-pt FFT on sampled frames. */
function spectralStats(mono, sampleRate) {
  const N = 2048, frames = Math.min(24, Math.floor(mono.length / N));
  if (!frames) return { flatness: 1, musicEnergy: 0 };
  let flatSum = 0, musicSum = 0, used = 0;
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let f = 0; f < frames; f++) {
    const off = Math.floor((mono.length - N) * (frames === 1 ? 0 : f / (frames - 1)));
    let energy = 0;
    for (let i = 0; i < N; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
      re[i] = mono[off + i] * w; im[i] = 0; energy += re[i] * re[i];
    }
    if (energy < 1e-9) continue;
    for (let i = 1, j = 0; i < N; i++) { // bit reversal
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < N; i += len) {
        let cwr = 1, cwi = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const tr = re[b] * cwr - im[b] * cwi, ti = re[b] * cwi + im[b] * cwr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          [cwr, cwi] = [cwr * wr - cwi * wi, cwr * wi + cwi * wr];
        }
      }
    }
    const binHz = sampleRate / N;
    let logSum = 0, linSum = 0, bins = 0, lowMid = 0, total = 0;
    for (let b = 2; b < N / 2; b++) {
      const p = re[b] * re[b] + im[b] * im[b] + 1e-12;
      const hz = b * binHz;
      if (hz >= 80 && hz <= 11000) { logSum += Math.log(p); linSum += p; bins++; }
      total += p;
      if (hz >= 40 && hz <= 4000) lowMid += p; // bass+body: sustained music bed
    }
    if (!bins || !total) continue;
    flatSum += Math.exp(logSum / bins) / (linSum / bins);
    musicSum += lowMid / total;
    used++;
  }
  if (!used) return { flatness: 1, musicEnergy: 0 };
  return { flatness: flatSum / used, musicEnergy: musicSum / used };
}

/**
 * Analyze channels and choose a lane.
 * @returns {{mode,lane,effectiveLane,htdCandidate,reason,features}}
 * lane = chosen by analysis/override; effectiveLane = what will actually run
 * (HTD only when opt-in enabled; model is lazy/not bundled, so until vendored
 * the worker falls back to BSRNN and reports it — never silently).
 */
export function analyzeHybridRoute(channelData, sampleRate = 48000, options = {}) {
  const mode = normalizeRouteMode(options.mode ?? storedRouteMode(options.env));
  const chans = (channelData || []).filter((c) => c?.length);
  const channels = chans.length;
  const left = sampled(chans[0] || new Float32Array(0));
  const right = channels > 1 ? sampled(chans[1]) : null;
  const n = Math.min(left.length, right?.length ?? left.length);
  let sumL = 0, sumR = 0, sumLR = 0, peak = 0;
  for (let i = 0; i < n; i++) {
    sumL += left[i] * left[i]; peak = Math.max(peak, Math.abs(left[i]));
    if (right) { sumR += right[i] * right[i]; sumLR += left[i] * right[i]; }
  }
  const rms = n ? Math.sqrt(sumL / n) : 0;
  const stereoCorr = right && sumL > 0 && sumR > 0
    ? sumLR / Math.sqrt(sumL * sumR) : (channels > 1 ? 1 : null);
  const mono = right
    ? Float32Array.from({ length: n }, (_, i) => (left[i] + right[i]) / 2) : left;
  const { flatness, musicEnergy } = spectralStats(mono, sampleRate || 48000);
  const features = {
    channels, stereoCorr: stereoCorr == null ? null : +stereoCorr.toFixed(3),
    rms: +rms.toFixed(5), peak: +peak.toFixed(3),
    spectralFlatness: +flatness.toFixed(3), musicEnergy: +musicEnergy.toFixed(3),
    sampleRate,
  };
  const trueStereo = channels > 1 && stereoCorr != null && stereoCorr < 0.98;
  const musicScore = (trueStereo ? 0.35 : 0)
    + Math.max(0, 0.3 - flatness) + Math.min(0.35, musicEnergy * 0.4)
    + (rms >= 0.02 ? 0.1 : 0);
  features.musicScore = +musicScore.toFixed(3);

  let lane = 'bsrnn', reason;
  if (mode === 'speech-noise') reason = 'override: Speech/Noise lane';
  else if (mode === 'music' && trueStereo) { lane = 'htd11k'; reason = 'override: Music lane'; }
  else if (mode === 'music') reason = 'override Music ignored: mono/dual-mono never routes to HTD (can erase speech)';
  else if (!trueStereo) reason = channels > 1 ? 'dual-mono: HTD can erase mono speech' : 'mono/camera: HTD can erase speech';
  else if (rms < 0.01) reason = 'quiet stereo: safe BSRNN lane';
  else if (flatness > 0.35) reason = 'noisy spectrum: safe BSRNN lane';
  else if (musicScore >= 0.55) { lane = 'htd11k'; reason = 'stereo music detected'; }
  else reason = 'stereo but music score low: safe BSRNN lane';

  const optIn = options.htdOptIn ?? htd11kEnabled(options.env);
  // HTD vendored same-origin 2026-12-22 (26.0 MB, Randy approved hosting).
  // effectiveLane='htd11k' means ATTEMPTED lane: worker runs it only if
  // the exact pinned file is present same-origin, else loud BSRNN fallback
  // and result route reports the actual lane. Never claim it ran pre-result.
  const htdPinned = /^[0-9a-f]{64}$/.test(HTD11K.sha256 || '') && HTD11K.sizeBytes === 25962411;
  const effectiveLane = lane === 'htd11k' && optIn && htdPinned ? 'htd11k' : 'bsrnn';
  if (lane === 'htd11k' && !optIn) reason += '; HTD opt-in off, running BSRNN';
  else if (effectiveLane === 'htd11k') reason += '; HTD attempted if pinned model present same-origin, else BSRNN fallback';
  // GTCRN cascade: auto on speech/noise lane (measured +12.7 dB @ -20 dB
  // instrumental bed), never on music/HTD lane, opt-out via storage/options.
  const gtcrnOptIn = options.gtcrnOptIn ?? gtcrnCascadeEnabled(options.env);
  const gtcrnCandidate = effectiveLane !== 'htd11k' && lane !== 'htd11k';
  const gtcrnEnabled = gtcrnCandidate && !!gtcrnOptIn && options.gtcrn !== 'off';
  return { mode, lane, effectiveLane, htdCandidate: lane === 'htd11k', htdOptIn: !!optIn,
    gtcrnCandidate, gtcrnOptIn: !!gtcrnOptIn, gtcrnEnabled,
    gtcrnReason: gtcrnEnabled ? 'speech/noise lane: GTCRN cascade post-pass'
      : gtcrnCandidate ? 'GTCRN cascade opted out' : 'music lane: no GTCRN cascade',
    reason, features };
}
export default analyzeHybridRoute;
