/**
 * VoiceIsolate-Pro — Automatic Audio Analysis
 * Runs automatically after Import/Record per issue §4
 *
 * - Preserve raw immutable
 * - Track noise floor
 * - VAD / speech detection
 * - Detect whisper candidates
 * - Detect probable speakers / sound sources
 * - Generate local source/mask information
 * - Render detected regions onto canvas
 *
 * Fallback to deterministic DSP if neural path unavailable
 */

import { SAMPLE_RATE } from '../../audio-config.js';
import { detectMainsHum } from '../../FeatureExtractor.js';

export const AnalysisOverlays = Object.freeze({
  SPEECH: 'speech',
  WHISPER: 'whisper',
  NOISE: 'background_noise',
  HUM: 'hum',
  MUSIC: 'music',
  SECONDARY_SPEAKER: 'secondary_speaker',
});

function dbFromLinear(linear) {
  if (linear <= 1e-10) return -100;
  return 20 * Math.log10(linear);
}

/** Samples per cooperative slice (~1-3 ms of work on desktop). */
const SAMPLE_SLICE = 1 << 18;
/** Analysis frames between cooperative yield checks. */
const FRAME_SLICE = 1024;

const noYield = async () => {};

/** RMS and peak in one pass, yielding between slices. */
async function computeLevels(channel, maybeYield) {
  let sum = 0;
  let peak = 0;
  for (let start = 0; start < channel.length; start += SAMPLE_SLICE) {
    const end = Math.min(channel.length, start + SAMPLE_SLICE);
    for (let i = start; i < end; i++) {
      const s = channel[i];
      sum += s * s;
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
    }
    await maybeYield();
  }
  return { rms: Math.sqrt(sum / channel.length), peak };
}

/**
 * Simple noise floor tracking via histogram of low-energy frames
 */
async function estimateNoiseFloor(channelData, sampleRate, maybeYield) {
  const frameSize = Math.floor(sampleRate * 0.02); // 20ms
  const hop = frameSize;
  const rmsValues = [];
  for (let pos = 0, f = 0; pos + frameSize < channelData.length; pos += hop, f++) {
    if (f % FRAME_SLICE === FRAME_SLICE - 1) await maybeYield();
    let sum = 0;
    for (let i = 0; i < frameSize; i++) {
      const s = channelData[pos + i];
      sum += s * s;
    }
    const rms = Math.sqrt(sum / frameSize);
    rmsValues.push(rms);
  }
  if (rmsValues.length === 0) return { floorDb: -60, floorLinear: 0.001 };
  // 10th percentile as noise floor estimate
  rmsValues.sort((a, b) => a - b);
  const idx = Math.floor(rmsValues.length * 0.1);
  const floorLinear = rmsValues[idx] || 0.001;
  return { floorDb: dbFromLinear(floorLinear), floorLinear, rmsValues };
}

/**
 * Simple VAD: energy + zero-crossing heuristic
 * Returns segments [{ start, end, confidence, type }]
 */
async function detectSpeech(channelData, sampleRate, noiseFloor, maybeYield) {
  const frameSize = Math.floor(sampleRate * 0.025); // 25ms
  const hop = Math.floor(sampleRate * 0.01); // 10ms
  const segments = [];
  let inSpeech = false;
  let segStart = 0;
  let confidences = [];

  for (let pos = 0, f = 0; pos + frameSize < channelData.length; pos += hop, f++) {
    if (f % FRAME_SLICE === FRAME_SLICE - 1) await maybeYield();
    let sum = 0;
    let zc = 0;
    let prev = channelData[pos];
    for (let i = 0; i < frameSize; i++) {
      const s = channelData[pos + i];
      sum += s * s;
      if ((prev >= 0 && s < 0) || (prev < 0 && s >= 0)) zc++;
      prev = s;
    }
    const rms = Math.sqrt(sum / frameSize);
    const rmsDb = dbFromLinear(rms);
    const isSpeech = rmsDb > noiseFloor.floorDb + 6 && zc > 5 && zc < frameSize * 0.5;
    const confidence = Math.min(1, Math.max(0, (rmsDb - noiseFloor.floorDb) / 24));

    if (isSpeech && !inSpeech) {
      inSpeech = true;
      segStart = pos / sampleRate;
      confidences = [confidence];
    } else if (isSpeech && inSpeech) {
      confidences.push(confidence);
    } else if (!isSpeech && inSpeech) {
      // require at least 100ms speech
      const dur = pos / sampleRate - segStart;
      if (dur > 0.1) {
        const avgConf = confidences.reduce((a, b) => a + b, 0) / confidences.length;
        segments.push({
          start: segStart,
          end: pos / sampleRate,
          confidence: avgConf,
          type: AnalysisOverlays.SPEECH,
          label: 'Speech',
        });
      }
      inSpeech = false;
    }
  }
  if (inSpeech) {
    const dur = channelData.length / sampleRate - segStart;
    if (dur > 0.1) {
      const avgConf = confidences.reduce((a, b) => a + b, 0) / confidences.length;
      segments.push({
        start: segStart,
        end: channelData.length / sampleRate,
        confidence: avgConf,
        type: AnalysisOverlays.SPEECH,
        label: 'Speech',
      });
    }
  }
  return segments;
}

/**
 * Whisper detection: low-energy speech candidates
 */
async function detectWhisper(channelData, sampleRate, noiseFloor, speechSegments, maybeYield) {
  const whisper = [];
  // Look for low-energy regions that are just above noise floor but below normal speech
  const frameSize = Math.floor(sampleRate * 0.03);
  const hop = Math.floor(sampleRate * 0.015);
  // detectSpeech emits sorted, non-overlapping segments and t only grows, so
  // one moving cursor answers "inside a speech segment?". A per-frame
  // speechSegments.some() made this pass frames × segments.
  const speech = [...speechSegments].sort((a, b) => a.start - b.start);
  let cursor = 0;
  for (let pos = 0, f = 0; pos + frameSize < channelData.length; pos += hop, f++) {
    if (f % FRAME_SLICE === FRAME_SLICE - 1) await maybeYield();
    let sum = 0;
    for (let i = 0; i < frameSize; i++) sum += channelData[pos + i] * channelData[pos + i];
    const rms = Math.sqrt(sum / frameSize);
    const rmsDb = dbFromLinear(rms);
    // Whisper: 3-10 dB above floor, but not overlapping loud speech
    const isLowEnergy = rmsDb > noiseFloor.floorDb + 2 && rmsDb < noiseFloor.floorDb + 12;
    if (!isLowEnergy) continue;
    const t = pos / sampleRate;
    // check if inside speech segment with low confidence already, or isolated
    while (cursor < speech.length && speech[cursor].end < t) cursor++;
    const insideSpeech = cursor < speech.length && t >= speech[cursor].start;
    if (insideSpeech) continue; // already speech, not whisper
    // check surrounding energy: if isolated low-energy blip, candidate whisper
    whisper.push({
      start: t,
      end: t + frameSize / sampleRate,
      confidence: Math.max(0.3, Math.min(0.8, (rmsDb - noiseFloor.floorDb) / 10)),
      type: AnalysisOverlays.WHISPER,
      label: 'Whisper',
      rmsDb,
    });
  }
  // Merge close whisper candidates
  return mergeSegments(whisper, 0.15);
}

/**
 * Hum detection: a steady narrow tone at 50/60 Hz + harmonics, or a lone
 * stationary 100/120 Hz buzz (Goertzel, 1 Hz resolution; see
 * FeatureExtractor.detectMainsHum). The old proxy counted the energy of
 * samples that changed by < 0.001 from the previous one, which flagged any
 * bass-heavy or quiet file as hum.
 */
function detectHum(channelData, sampleRate) {
  const mains = detectMainsHum(channelData, sampleRate);
  if (!mains.present) return [];
  const f0 = mains.freq;
  return [{
    start: 0,
    end: channelData.length / sampleRate,
    confidence: Math.min(0.9, mains.strength),
    type: AnalysisOverlays.HUM,
    label: 'Hum',
    freqs: [f0, f0 * 2, f0 * 3, f0 * 4],
  }];
}

function detectNoise(channelData, sampleRate, noiseFloor, speechSegments) {
  // Background noise is where speech is NOT present, with consistent floor
  const noiseRegions = [];
  let lastEnd = 0;
  const sortedSpeech = [...speechSegments].sort((a, b) => a.start - b.start);
  for (const seg of sortedSpeech) {
    if (seg.start - lastEnd > 0.2) {
      noiseRegions.push({
        start: lastEnd,
        end: seg.start,
        confidence: 0.6,
        type: AnalysisOverlays.NOISE,
        label: 'Background Noise',
      });
    }
    lastEnd = Math.max(lastEnd, seg.end);
  }
  const totalDur = channelData.length / sampleRate;
  if (totalDur - lastEnd > 0.2) {
    noiseRegions.push({
      start: lastEnd,
      end: totalDur,
      confidence: 0.6,
      type: AnalysisOverlays.NOISE,
      label: 'Background Noise',
    });
  }
  return noiseRegions;
}

function mergeSegments(segments, gap = 0.1) {
  if (segments.length === 0) return [];
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    const last = merged[merged.length - 1];
    if (cur.start - last.end <= gap && cur.type === last.type) {
      last.end = Math.max(last.end, cur.end);
      last.confidence = Math.max(last.confidence, cur.confidence);
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Run the caller-supplied speaker detection hook with the analysis contracts
 * the overlay/snapshot layers expect (VIP-007):
 *  - segments are time-ordered, non-overlapping, inside [0, duration];
 *  - speakerId/label/confidence come from the diarizer verbatim — identities
 *    are never invented here;
 *  - every speaker except the dominant one (most talk time) yields a
 *    'secondary_speaker' overlay region;
 *  - hook failure ⇒ empty result + warning; cancellation propagates; a hung
 *    hook is bounded by a timeout so analysis always completes.
 *
 * @returns {Promise<{speakers: object[], regions: object[], warnings: string[], method: string}>}
 */
async function runSpeakerHook(channelData, sampleRate, { signal = null, hook = null, timeoutMs = 60_000, duration = 0, pauseGate = null } = {}) {
  const empty = { speakers: [], regions: [], warnings: [], method: 'none' };
  if (typeof hook !== 'function') return empty;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  // The speaker hook cannot park mid-flight (k-means runs in a Worker, the
  // ONNX path in ORT sessions), so while Process holds the pause gate it is
  // deferred before starting, and an attempt already running when Process
  // starts is aborted (terminating its worker) and retried once the gate
  // opens — speaker labels are metadata, stems are the critical path. The
  // timeout is per attempt, so paused time never eats the hook's budget.
  // Retries are bounded; the final attempt runs ungated so analysis always
  // completes even if Process is pressed repeatedly.
  const MAX_PAUSE_RETRIES = 8;
  let raw;
  for (let attempt = 0; ; attempt++) {
    if (pauseGate && attempt < MAX_PAUSE_RETRIES) await pauseGate.wait(signal);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const gated = Boolean(pauseGate) && attempt < MAX_PAUSE_RETRIES;
    const attemptCtl = gated ? new AbortController() : null;
    let pausedMidFlight = false;
    let unsubscribe = null;
    const onParentAbort = () => attemptCtl?.abort();
    if (gated) {
      if (signal) {
        if (signal.aborted) attemptCtl.abort();
        else signal.addEventListener('abort', onParentAbort, { once: true });
      }
      unsubscribe = pauseGate.subscribe((held) => {
        if (held) { pausedMidFlight = true; attemptCtl.abort(); }
      });
      // Gate may have closed between wait() resolving and subscribing.
      if (pauseGate.isHeld()) { pausedMidFlight = true; attemptCtl.abort(); }
    }
    let timeoutTimer = null;
    try {
      const pending = Promise.resolve(hook(channelData, sampleRate, { signal: attemptCtl ? attemptCtl.signal : signal }));
      raw = await (Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Promise.race([
          pending,
          new Promise((_, reject) => {
            timeoutTimer = setTimeout(() => reject(new Error('speaker detection timeout')), timeoutMs);
          }),
        ])
        : pending);
      break;
    } catch (err) {
      if (pausedMidFlight && !signal?.aborted) continue; // retry after the gate opens
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      console.warn('[AutoAnalysis] speaker detection unavailable:', err?.message || err);
      return { ...empty, warnings: [`speaker detection unavailable: ${err?.message || err}`], method: 'failed' };
    } finally {
      clearTimeout(timeoutTimer);
      unsubscribe?.();
      signal?.removeEventListener?.('abort', onParentAbort);
    }
  }

  const rawSegments = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.segments)) ? raw.segments : [];
  const method = (raw && typeof raw === 'object' && raw.method) ? String(raw.method) : 'hook';

  // Normalise: drop malformed, clip to the file, order, and make
  // non-overlapping (the diarizer's contract; enforced defensively).
  const cleaned = [];
  for (const seg of rawSegments) {
    const start = Number(seg?.start ?? seg?.startTime);
    const end = Number(seg?.end ?? seg?.endTime);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const clippedStart = Math.max(0, duration > 0 ? Math.min(start, duration) : start);
    const clippedEnd = Math.max(0, duration > 0 ? Math.min(end, duration) : end);
    if (clippedEnd <= clippedStart) continue;
    const confidence = Number(seg?.confidence);
    cleaned.push({
      speakerId: String(seg?.speakerId ?? 'S?'),
      label: String(seg?.label ?? seg?.speakerId ?? 'Speaker ?'),
      start: clippedStart,
      end: clippedEnd,
      confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    });
  }
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);
  const segments = [];
  for (const seg of cleaned) {
    const prev = segments[segments.length - 1];
    if (prev && seg.start < prev.end) {
      // Overlap: keep the earlier segment intact and clip this one's start.
      if (seg.end > prev.end) segments.push({ ...seg, start: prev.end });
      continue;
    }
    segments.push(seg);
  }

  // Dominant speaker = most talk time; everyone else is a secondary overlay.
  const talkTime = new Map();
  for (const seg of segments) {
    talkTime.set(seg.speakerId, (talkTime.get(seg.speakerId) || 0) + (seg.end - seg.start));
  }
  let dominant = null;
  for (const [id, time] of talkTime) {
    if (dominant === null || time > talkTime.get(dominant)) dominant = id;
  }
  const regions = segments
    .filter((seg) => dominant !== null && seg.speakerId !== dominant)
    .map((seg) => ({
      type: 'secondary_speaker',
      start: seg.start,
      end: seg.end,
      speakerId: seg.speakerId,
      label: seg.label,
      confidence: seg.confidence,
    }));

  const speakers = segments.map((seg) => ({
    speakerId: seg.speakerId,
    label: seg.label,
    start: seg.start,
    end: seg.end,
    confidence: seg.confidence,
    talkTime: talkTime.get(seg.speakerId) || 0,
  }));
  return { speakers, regions, warnings: [], method };
}

/**
 * Main automatic analysis entry point
 * @param {Float32Array[]} channelData - array of channels
 * @param {number} sampleRate
 * @param {object} options
 * @returns {Promise<object>} analysis result
 */
export async function runAutoAnalysis(channelData, sampleRate = SAMPLE_RATE, options = {}) {
  const { signal, onProgress } = options;
  // Main-thread callers pass a time-budgeted yield (ui-yield createYieldBudget):
  // run as one task this was 1.2 s per 5 min of audio on a 4x-throttled phone.
  const workYield = typeof options.maybeYield === 'function' ? options.maybeYield : noYield;
  // While Process holds the pause gate, analysis parks at its existing
  // cooperative yield points and resumes exactly where it stopped — same
  // slices, same arithmetic, same result, just off the critical path.
  const pauseGate = options.pauseGate && typeof options.pauseGate.wait === 'function'
    ? options.pauseGate
    : null;
  // An abort stops the run at its next slice, not at the end of a pass.
  const maybeYield = async () => {
    if (pauseGate) await pauseGate.wait(signal);
    await workYield();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  };
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const primary = channelData[0] || new Float32Array(0);
  const duration = primary.length / sampleRate;

  const emit = (pct, extra = {}) => {
    if (onProgress) onProgress(pct, extra);
  };

  if (pauseGate) await pauseGate.wait(signal);
  emit(5, { stage: 'noise_floor' });
  const noiseFloor = await estimateNoiseFloor(primary, sampleRate, maybeYield);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (pauseGate) await pauseGate.wait(signal);
  emit(20, { stage: 'vad' });
  const speechSegments = await detectSpeech(primary, sampleRate, noiseFloor, maybeYield);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (pauseGate) await pauseGate.wait(signal);
  emit(40, { stage: 'whisper' });
  const whisperCandidates = await detectWhisper(primary, sampleRate, noiseFloor, speechSegments, maybeYield);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  emit(60, { stage: 'hum' });
  // detectHum is one synchronous Goertzel pass with no yield points, so it
  // must not start while Process holds the gate.
  if (pauseGate) await pauseGate.wait(signal);
  const humSegments = detectHum(primary, sampleRate);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (pauseGate) await pauseGate.wait(signal);
  emit(75, { stage: 'noise' });
  const noiseSegments = detectNoise(primary, sampleRate, noiseFloor, speechSegments);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (pauseGate) await pauseGate.wait(signal);
  emit(85, { stage: 'speakers' });
  // Speaker detection (VIP-007): the caller wires the existing diarization
  // path (src/pipeline/SpeakerDetection.js → DiarizationWorker →
  // src/core/diarization.js) through options.detectSpeakers. This core module
  // stays pure (no Worker/DOM): the hook receives (channelData, sampleRate,
  // { signal }) and returns the detectSpeakers result ({ segments, speakers,
  // method }) or a bare segments array. Failures degrade to an empty speaker
  // list with a warning — they never break the rest of the analysis — except
  // cancellation, which propagates. Uncertainty is reported, never invented.
  const speakerResult = await runSpeakerHook(channelData, sampleRate, {
    signal,
    hook: options.detectSpeakers,
    timeoutMs: options.speakerTimeoutMs,
    duration,
    pauseGate,
  });
  const speakers = speakerResult.speakers;

  if (pauseGate) await pauseGate.wait(signal);
  emit(90, { stage: 'metrics' });
  const { rms, peak } = await computeLevels(primary, maybeYield);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const snrDb = dbFromLinear(rms) - noiseFloor.floorDb;
  const speechRatio = speechSegments.reduce((sum, s) => sum + (s.end - s.start), 0) / Math.max(0.001, duration);

  if (pauseGate) await pauseGate.wait(signal);
  emit(95, { stage: 'regions' });
  // Build unified deterministic regions list (no Math.random so identical audio
  // yields identical region IDs and canonical AnalysisSnapshot output).
  const makeId = (prefix, idx, r) =>
    `${prefix}-${idx}-${Math.round((Number(r.start) || 0) * 1000)}-${Math.round((Number(r.end) || 0) * 1000)}`;
  const allRegions = [
    ...speechSegments.map((r, i) => ({ ...r, id: makeId('speech', i, r) })),
    ...whisperCandidates.map((r, i) => ({ ...r, id: makeId('whisper', i, r) })),
    ...noiseSegments.map((r, i) => ({ ...r, id: makeId('noise', i, r) })),
    ...humSegments.map((r, i) => ({ ...r, id: makeId('hum', i, r) })),
    ...speakerResult.regions.map((r, i) => ({ ...r, id: makeId(`speaker-${r.speakerId || i}`, i, r) })),
  ].sort((a, b) => a.start - b.start);

  // Deduplicate overlapping same-type regions already merged, but keep
  // different types overlapping. Speaker overlay regions merge per speaker:
  // two adjacent speakers' segments must never fuse into one region.
  const merged = [];
  const byType = {};
  for (const r of allRegions) {
    const key = `${r.type}:${r.speakerId || ''}`;
    if (!byType[key]) byType[key] = [];
    byType[key].push(r);
  }
  for (const key of Object.keys(byType)) {
    merged.push(...mergeSegments(byType[key], 0.2));
  }

  emit(100, { stage: 'complete' });

  return {
    duration,
    sampleRate,
    channels: channelData.length,
    noiseFloor,
    snrDb,
    rms,
    peak,
    speechRatio,
    speechSegments,
    whisperCandidates,
    humSegments,
    noiseSegments,
    speakers,
    regions: merged.sort((a, b) => a.start - b.start),
    confidence: Math.min(1, Math.max(0, speechRatio * 0.5 + (snrDb > 10 ? 0.5 : snrDb / 20))),
    warnings: speakerResult.warnings,
    speakerDetection: { method: speakerResult.method },
    timestamp: new Date().toISOString(),
  };
}

/**
 * Attempt to use ML-based analysis if available, fallback to DSP
 */
export async function runAnalysisWithFallback(channelData, sampleRate, options = {}) {
  const { tryML = true } = options;
  // Try ML path first if available (e.g., Silero VAD via worker)
  if (tryML) {
    try {
      // Check if we have a FullAnalysisHost available globally or via import
      // For now, use DSP path as primary, ML as enhancement
      const dspResult = await runAutoAnalysis(channelData, sampleRate, options);
      // If ML worker available, we could enhance, but keep DSP as baseline
      return dspResult;
    } catch (err) {
      console.warn('[AutoAnalysis] ML path failed, falling back to DSP', err);
    }
  }
  // Pure DSP fallback — never breaks playback
  return runAutoAnalysis(channelData, sampleRate, options);
}

export default { runAutoAnalysis, runAnalysisWithFallback, AnalysisOverlays };
