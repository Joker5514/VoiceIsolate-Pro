/**
 * AsrTranscriptExport.js — pure transcript export helpers (TXT/JSON/SRT).
 *
 * Moonshine has no native word timestamps. Segment start/end times come
 * from VAD chunk bounds, so every timed format labels them APPROXIMATE:
 * TXT/JSON carry an explicit note/field, and the SRT filename helper adds
 * `-approx-times`. SRT itself has no comment syntax, so the disclosure
 * lives in the filename + UI, never as a fake cue. No word-level timing
 * is claimed anywhere.
 *
 * Segments: {startSec, endSec, text, source?, confidence?, overlap?,
 * alsoHeardIn?, truncated?}. Confidence is exp(mean logprob) — a relative
 * branch-comparison score, NOT a calibrated probability; JSON labels it so.
 */

export const APPROXIMATE_TIMES_NOTE =
  'Segment times are approximate (VAD chunk bounds); the model provides no word timestamps.';

function cleanSegments(segments) {
  return [...(segments || [])]
    .filter((s) => s && typeof s.text === 'string' && s.text.trim())
    .map((s) => ({
      ...s,
      text: s.text.replace(/\s+/g, ' ').trim(),
      startSec: Math.max(0, Number(s.startSec) || 0),
      endSec: Math.max(0, Number(s.endSec) || 0),
    }))
    .sort((a, b) => a.startSec - b.startSec)
    .map((s) => ({ ...s, endSec: Math.max(s.endSec, s.startSec) }));
}

/** `mm:ss` (or `h:mm:ss` past an hour), floored — display only. */
export function formatSegmentClock(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** SRT timestamp `HH:MM:SS,mmm`. */
export function formatSrtTime(sec) {
  const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const mmm = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(mmm, 3)}`;
}

/**
 * Plain TXT: one segment per line. With `withTimes`, each line is prefixed
 * `[mm:ss–mm:ss]` and the file opens with the approximate-times note.
 */
export function formatTranscriptTxt(segments, { withTimes = false, title = null } = {}) {
  const segs = cleanSegments(segments);
  const lines = [];
  if (title) lines.push(title, '');
  if (withTimes) lines.push(`# ${APPROXIMATE_TIMES_NOTE}`, '');
  for (const s of segs) {
    lines.push(withTimes
      ? `[${formatSegmentClock(s.startSec)}–${formatSegmentClock(s.endSec)}] ${s.text}`
      : s.text);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

/**
 * SRT cues = VAD segments (approximate bounds). A zero-length cue is
 * widened to 0.5 s so players accept it; overlapping cues are kept as-is
 * (dual-branch overlap is real information, flagged in JSON/UI).
 */
export function formatTranscriptSrt(segments) {
  const segs = cleanSegments(segments);
  return segs.map((s, i) => {
    const end = s.endSec > s.startSec ? s.endSec : s.startSec + 0.5;
    return `${i + 1}\n${formatSrtTime(s.startSec)} --> ${formatSrtTime(end)}\n${s.text}\n`;
  }).join('\n');
}

/** Suggested SRT filename carrying the approximate-times disclosure. */
export function transcriptSrtFilename(base = 'transcript') {
  const safe = String(base || 'transcript').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'transcript';
  return `${safe.replace(/\.srt$/i, '')}-approx-times.srt`;
}

/** Structured JSON export with provenance + honesty labels. */
export function formatTranscriptJson(segments, { modelId = null, sourceRevision = null, generatedAt = null } = {}) {
  const segs = cleanSegments(segments);
  return `${JSON.stringify({
    kind: 'voiceisolate-transcript',
    version: 1,
    draft: true,
    modelId,
    sourceRevision,
    generatedAt,
    timesApproximate: true,
    timesNote: APPROXIMATE_TIMES_NOTE,
    confidenceNote: 'confidence is exp(mean token logprob): a relative score for branch comparison, not a calibrated probability.',
    text: segs.map((s) => s.text).join(' '),
    segments: segs.map((s) => ({
      startSec: s.startSec,
      endSec: s.endSec,
      text: s.text,
      source: s.source || null,
      confidence: typeof s.confidence === 'number' ? s.confidence : null,
      overlap: s.overlap === true,
      alsoHeardIn: Array.isArray(s.alsoHeardIn) ? s.alsoHeardIn : [],
      truncated: s.truncated === true,
    })),
  }, null, 2)}\n`;
}
