/**
 * Sequential compressed-audio reader for chunked extraction.
 *
 * MP4/M4A AAC and MPEG-1 Layer III are demuxed locally and decoded with
 * WebCodecs when the browser provides AudioDecoder. Packet bytes stay in the
 * source file; only the current PCM window is materialized. There is no
 * media-element fallback here: a realtime capture that cannot be aligned
 * would shift the recording, and a shifted file is not a successful extract.
 */
'use strict';

import { SAMPLE_RATE, MAX_CHANNELS } from '../core/audio-config.js';
import { resolveMeasuredChannels } from '../core/DecodedAudio.js';
import { resampleWindow, sourceSpan } from './resample-window.js';

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function fourcc(buf, at) {
  return String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3]);
}

function* walkBoxes(buf, start, end) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = start;
  while (at + 8 <= end) {
    let size = view.getUint32(at);
    const type = fourcc(buf, at + 4);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = Number(view.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (!Number.isFinite(size) || size < header || at + size > end) return;
    yield { type, start: at + header, end: at + size };
    at += size;
  }
}

function findChild(buf, start, end, type) {
  for (const box of walkBoxes(buf, start, end)) {
    if (box.type === type) return box;
  }
  return null;
}

function readDescLen(buf, offset, end) {
  let len = 0;
  let n = 0;
  while (n < 4 && offset + n < end) {
    const b = buf[offset + n];
    n += 1;
    len = (len << 7) | (b & 0x7f);
    if ((b & 0x80) === 0) break;
  }
  return { len, next: offset + n };
}

function audioSpecificConfig(buf, esds) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let at = esds.start + 4;
  const end = esds.end;
  while (at + 2 <= end) {
    const tag = buf[at];
    const { len, next } = readDescLen(buf, at + 1, end);
    const body = next;
    if (tag === 0x05 && body + len <= end) return buf.subarray(body, body + len);
    if (tag === 0x03 || tag === 0x04) {
      at = body + (tag === 0x03 ? 3 : 13);
      continue;
    }
    at = body + len;
  }
  void view;
  return null;
}

function parseStsd(buf, box) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = view.getUint32(box.start + 4);
  if (!count) return null;
  let at = box.start + 8;
  if (at + 8 > box.end) return null;
  const entryEnd = at + view.getUint32(at);
  const type = fourcc(buf, at + 4);
  if (type !== 'mp4a' || entryEnd > box.end) return null;
  const channels = view.getUint16(at + 16 + 8);
  const rateFixed = view.getUint32(at + 16 + 16);
  const sampleRate = rateFixed >>> 16;
  let description = null;
  for (const child of walkBoxes(buf, at + 36, Math.min(entryEnd, box.end))) {
    if (child.type === 'esds') description = audioSpecificConfig(buf, child);
  }
  return { codec: 'mp4a.40.2', channels, sampleRate, description };
}

/**
 * Channel count from an AAC AudioSpecificConfig. 0 means the count lives in
 * a program_config_element, which this reader does not invent a value for.
 * @param {Uint8Array|null} description
 * @returns {number|null}
 */
export function aacChannelCount(description) {
  if (!description || description.length < 2) return null;
  const b0 = description[0];
  const b1 = description[1];
  const freqIndex = ((b0 & 0x07) << 1) | (b1 >> 7);
  let config;
  if (freqIndex === 0x0f) {
    if (description.length < 5) return null;
    config = (description[4] >> 3) & 0x0f;
  } else {
    config = (b1 >> 3) & 0x0f;
  }
  // ISO 14496-3: 1–6 are that many channels, 7 is 7.1 (8 channels). 8–15 are reserved.
  return [null, 1, 2, 3, 4, 5, 6, 8][config] ?? null;
}

/**
 * Presentation length of an edit list, in PCM frames at `sampleRate`.
 * `segmentDuration` is in the movie timescale. Empty edits (`mediaTime < 0`) are skipped.
 * @param {{ segmentDuration: number, mediaTime: number }[]} entries
 */
export function editPlaybackFrames(entries, movieTimescale, sampleRate) {
  if (!entries?.length || !(movieTimescale > 0) || !(sampleRate > 0)) return null;
  let ticks = 0;
  for (const entry of entries) {
    if (!entry || entry.mediaTime < 0 || !(entry.segmentDuration > 0)) continue;
    ticks += entry.segmentDuration;
  }
  if (!(ticks > 0)) return null;
  const frames = Math.round((ticks * sampleRate) / movieTimescale);
  return Number.isInteger(frames) && frames > 0 ? frames : null;
}

/**
 * PCM frames enumerated by a sample table, minus encoder priming.
 * `editPlaybackFrames` is the edit list's selected duration. It caps the
 * table so a trimmed file does not regain the discarded tail.
 */
export function pcmFramesFromSamples(samples, timescale, sampleRate, primingFrames = 0, editFrames = null) {
  if (!samples?.length || !(timescale > 0) || !(sampleRate > 0)) return null;
  const last = samples[samples.length - 1];
  const end = (last.time || 0) + (last.duration || 0);
  if (!(end > 0)) return null;
  const raw = timescale === sampleRate ? end : Math.round((end * sampleRate) / timescale);
  let frames = raw - Math.max(0, primingFrames || 0);
  if (Number.isInteger(editFrames) && editFrames > 0) frames = Math.min(frames, editFrames);
  return Number.isInteger(frames) && frames > 0 ? frames : null;
}

/**
 * Layout from a parsed MP4 or MP3 bitstream. Decoder channel count wins.
 * An explicit decoded count of 0 does not fall back to stereo.
 * @returns {object|null}
 */
export function layoutFromParsedAudio(info) {
  if (!info) return null;
  const channels = resolveMeasuredChannels({
    containerChannels: info.channels,
    ascChannels: aacChannelCount(info.description),
    decodedChannels: Number.isInteger(info.decodedChannels) ? info.decodedChannels : null,
  });
  const timescale = info.timescale || info.sampleRate;
  const frames = pcmFramesFromSamples(
    info.samples, timescale, info.sampleRate, info.primingFrames, info.editPlaybackFrames,
  );
  if (!channels || !frames || !(info.sampleRate > 0)) return null;
  const measured = { ...info, channels };
  return {
    duration: frames / info.sampleRate,
    channels,
    sampleRate: info.sampleRate,
    frames,
    bitDepth: null,
    source: info.codec === 'mp3' ? 'mp3-frames' : 'mp4-sample-table',
    complete: true,
    bitstream: measured,
  };
}

function parseMovieTimescale(buf, moov) {
  const mvhd = findChild(buf, moov.start, moov.end, 'mvhd');
  if (!mvhd) return null;
  const version = buf[mvhd.start];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const at = mvhd.start + (version === 1 ? 20 : 12);
  if (at + 4 > mvhd.end) return null;
  const timescale = view.getUint32(at);
  return timescale > 0 ? timescale : null;
}

/** Edit-list entries. `segmentDuration` is movie-timescale ticks. `mediaTime` -1 is an empty edit. */
function parseElstEntries(buf, trak) {
  const edts = findChild(buf, trak.start, trak.end, 'edts');
  if (!edts) return null;
  const elst = findChild(buf, edts.start, edts.end, 'elst');
  if (!elst) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[elst.start];
  const count = view.getUint32(elst.start + 4);
  if (!count) return null;
  const entries = [];
  let cursor = elst.start + 8;
  for (let i = 0; i < count; i++) {
    let segmentDuration;
    let mediaTime;
    if (version === 1) {
      if (cursor + 20 > elst.end) break;
      segmentDuration = Number(view.getBigUint64(cursor));
      mediaTime = Number(view.getBigInt64(cursor + 8));
      cursor += 20;
    } else {
      if (cursor + 12 > elst.end) break;
      segmentDuration = view.getUint32(cursor);
      mediaTime = view.getInt32(cursor + 4);
      cursor += 12;
    }
    entries.push({ segmentDuration, mediaTime });
  }
  return entries.length ? entries : null;
}

function parseMdhdTimescale(buf, box) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[box.start];
  const at = box.start + 4 + (version === 1 ? 16 : 8);
  if (at + 4 > box.end) return null;
  return view.getUint32(at);
}

/**
 * Read the container-level movie duration from a bounded MP4 `moov` box.
 * This works for ordinary video MP4s even when the browser cannot expose
 * media-element metadata and no local AAC decoder is available.
 * @param {Blob} file
 * @param {{signal?: AbortSignal, maxMoovBytes?: number}} [options]
 * @returns {Promise<number|null>} duration in seconds
 */
export async function parseMp4Duration(file, options = {}) {
  const signal = options.signal || null;
  const maxMoovBytes = Math.min(64 * 1024 * 1024, Math.max(1024, options.maxMoovBytes || 32 * 1024 * 1024));
  let at = 0;
  for (let count = 0; count < 256 && at + 8 <= file.size; count++) {
    if (signal?.aborted) throw fail('ABORT_ERR', 'MP4 metadata read cancelled');
    const header = new Uint8Array(await file.slice(at, Math.min(file.size, at + 16)).arrayBuffer());
    if (header.length < 8) return null;
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    let size = view.getUint32(0);
    const type = fourcc(header, 4);
    let headerBytes = 8;
    if (size === 1) {
      if (header.length < 16) return null;
      size = Number(view.getBigUint64(8));
      headerBytes = 16;
    } else if (size === 0) {
      size = file.size - at;
    }
    if (!Number.isSafeInteger(size) || size < headerBytes) return null;
    // Unfinalized phone recordings (BlackBox .m4a) can declare an mdat size
    // past EOF; clamping lets the walk still reach a moov that follows, and
    // a truncated moov is read with whatever bytes are present.
    if (at + size > file.size) size = file.size - at;
    if (type === 'moov') {
      if (size > maxMoovBytes) return null;
      const bytes = new Uint8Array(await file.slice(at, at + size).arrayBuffer());
      if (signal?.aborted) throw fail('ABORT_ERR', 'MP4 metadata read cancelled');
      const moov = findChild(bytes, 0, bytes.length, 'moov');
      if (!moov) return null;
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const movieHeader = findChild(bytes, moov.start, moov.end, 'mvhd');
      let movieSeconds = null;
      if (movieHeader) {
        const version = bytes[movieHeader.start];
        if (version === 0 || version === 1) {
          const timescaleOffset = movieHeader.start + (version === 1 ? 20 : 12);
          const durationOffset = movieHeader.start + (version === 1 ? 24 : 16);
          const durationBytes = version === 1 ? 8 : 4;
          if (timescaleOffset + 4 <= movieHeader.end && durationOffset + durationBytes <= movieHeader.end) {
            const timescale = data.getUint32(timescaleOffset);
            const rawTicks = version === 1 ? data.getBigUint64(durationOffset) : BigInt(data.getUint32(durationOffset));
            const unknownTicks = rawTicks === 0n || rawTicks === 0xffffffffn || rawTicks === 0xffffffffffffffffn;
            let ticks = unknownTicks || rawTicks > BigInt(Number.MAX_SAFE_INTEGER) ? 0 : Number(rawTicks);
            if (unknownTicks || ticks === 0) {
              const mvex = findChild(bytes, moov.start, moov.end, 'mvex');
              const mehd = mvex ? findChild(bytes, mvex.start, mvex.end, 'mehd') : null;
              if (mehd) {
                const fragmentVersion = bytes[mehd.start];
                const fragmentOffset = mehd.start + 4;
                const fragmentTicks = fragmentVersion === 1 && fragmentOffset + 8 <= mehd.end
                  ? data.getBigUint64(fragmentOffset)
                  : fragmentOffset + 4 <= mehd.end ? BigInt(data.getUint32(fragmentOffset)) : 0n;
                if (fragmentTicks > 0n && fragmentTicks <= BigInt(Number.MAX_SAFE_INTEGER)) ticks = Number(fragmentTicks);
              }
            }
            const seconds = timescale > 0 ? ticks / timescale : NaN;
            if (Number.isFinite(seconds) && seconds > 0) movieSeconds = seconds;
          }
        }
      }
      // Some phone encoders leave mvhd duration at zero/unknown while writing
      // valid per-track mdhd durations. Use the longest valid track duration:
      // it is conservative for memory planning and avoids inventing a duration.
      let trackSeconds = 0;
      for (const trak of walkBoxes(bytes, moov.start, moov.end)) {
        if (trak.type !== 'trak') continue;
        const mdia = findChild(bytes, trak.start, trak.end, 'mdia');
        const mdhd = mdia ? findChild(bytes, mdia.start, mdia.end, 'mdhd') : null;
        if (!mdhd) continue;
        const version = bytes[mdhd.start];
        if (version !== 0 && version !== 1) continue;
        const timescaleOffset = mdhd.start + (version === 1 ? 20 : 12);
        const durationOffset = mdhd.start + (version === 1 ? 24 : 16);
        const durationBytes = version === 1 ? 8 : 4;
        if (timescaleOffset + 4 > mdhd.end || durationOffset + durationBytes > mdhd.end) continue;
        const timescale = data.getUint32(timescaleOffset);
        const rawTicks = version === 1 ? data.getBigUint64(durationOffset) : BigInt(data.getUint32(durationOffset));
        if (!timescale || rawTicks === 0n || rawTicks === 0xffffffffn || rawTicks === 0xffffffffffffffffn
          || rawTicks > BigInt(Number.MAX_SAFE_INTEGER)) continue;
        const seconds = Number(rawTicks) / timescale;
        if (Number.isFinite(seconds) && seconds > trackSeconds) trackSeconds = seconds;
      }
      return movieSeconds || (trackSeconds > 0 ? trackSeconds : null);
    }
    at += size;
  }
  return scanMoovTail(file, maxMoovBytes, signal);
}

/** Last resort: moov header scan in the file tail when the box walk fails. */
async function scanMoovTail(file, maxMoovBytes, signal) {
  const tailBytes = Math.min(file.size, 8 * 1024 * 1024);
  const start = file.size - tailBytes;
  const buf = new Uint8Array(await file.slice(start, file.size).arrayBuffer());
  for (let i = buf.length - 8; i >= 0; i--) {
    if (buf[i+4]!==0x6d||buf[i+5]!==0x6f||buf[i+6]!==0x6f||buf[i+7]!==0x76) continue;
    const view = new DataView(buf.buffer, buf.byteOffset + i, 8);
    const size = view.getUint32(0);
    if (size < 8 || size > maxMoovBytes || i + size > buf.length) continue;
    const bytes = buf.slice(i, i + size);
    const moov = findChild(bytes, 0, bytes.length, 'moov');
    if (!moov) continue;
    const mvhd = findChild(bytes, moov.start, moov.end, 'mvhd');
    if (!mvhd) continue;
    const version = bytes[mvhd.start];
    if (version !== 0 && version !== 1) continue;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tsOff = mvhd.start + (version === 1 ? 20 : 12);
    const durOff = mvhd.start + (version === 1 ? 24 : 16);
    const durBytes = version === 1 ? 8 : 4;
    if (tsOff + 4 > mvhd.end || durOff + durBytes > mvhd.end) continue;
    const timescale = data.getUint32(tsOff);
    const ticks = version === 1 ? data.getBigUint64(durOff) : BigInt(data.getUint32(durOff));
    if (timescale > 0 && ticks > 0n && ticks <= BigInt(Number.MAX_SAFE_INTEGER)) {
      const seconds = Number(ticks) / timescale;
      if (Number.isFinite(seconds) && seconds > 0) return seconds;
    }
  }
  return null;
}

/**
 * Measured duration of a raw ADTS AAC stream (some recorders name it .m4a):
 * sum 1024 samples per validated frame header. Null if not ADTS.
 */
export async function parseAdtsDuration(file, options = {}) {
  const signal = options.signal || null;
  const rates = [96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];
  const windowBytes = 256 * 1024;
  let at = 0, frames = 0, sampleRate = 0;
  let buf = new Uint8Array(0), bufStart = 0;
  const byteAt = async (pos) => {
    if (pos < bufStart || pos >= bufStart + buf.length) {
      bufStart = pos;
      buf = new Uint8Array(await file.slice(pos, Math.min(file.size, pos + windowBytes)).arrayBuffer());
    }
    return buf[pos - bufStart];
  };
  // Find first sync within 64KB (ID3/tags may precede).
  let synced = false;
  for (let i = 0; i + 7 <= Math.min(file.size, 65536); i++) {
    const b0 = await byteAt(i), b1 = await byteAt(i + 1);
    if (b0 === 0xff && (b1 & 0xf6) === 0xf0) { at = i; synced = true; break; }
  }
  if (!synced) return null;
  while (at + 7 <= file.size && frames < 4000000) {
    if (signal?.aborted) throw fail('ABORT_ERR', 'ADTS metadata read cancelled');
    const h = [];
    for (let k = 0; k < 7; k++) h.push(await byteAt(at + k));
    if (h[0] !== 0xff || (h[1] & 0xf6) !== 0xf0) break;
    const rateIndex = (h[2] >> 2) & 0x0f;
    const frameLength = ((h[3] & 0x03) << 11) | (h[4] << 3) | ((h[5] >> 5) & 0x07);
    if (rateIndex >= rates.length || frameLength < 7 || at + frameLength > file.size) break;
    if (!sampleRate) sampleRate = rates[rateIndex];
    if (rates[rateIndex] !== sampleRate) break;
    frames += 1;
    at += frameLength;
  }
  if (frames < 2 || !sampleRate) return null;
  return (frames * 1024) / sampleRate;
}

function parseSampleTable(buf, stbl) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const stts = findChild(buf, stbl.start, stbl.end, 'stts');
  const stsc = findChild(buf, stbl.start, stbl.end, 'stsc');
  const stsz = findChild(buf, stbl.start, stbl.end, 'stsz');
  const stco = findChild(buf, stbl.start, stbl.end, 'stco') || findChild(buf, stbl.start, stbl.end, 'co64');
  if (!stts || !stsc || !stsz || !stco) return null;
  const wide = stco.type === 'co64';
  const deltas = [];
  const sttsCount = view.getUint32(stts.start + 4);
  for (let i = 0; i < sttsCount; i++) {
    const o = stts.start + 8 + i * 8;
    if (o + 8 > stts.end) break;
    deltas.push({ count: view.getUint32(o), delta: view.getUint32(o + 4) });
  }
  const stscCount = view.getUint32(stsc.start + 4);
  const chunks = [];
  for (let i = 0; i < stscCount; i++) {
    const o = stsc.start + 8 + i * 12;
    if (o + 12 > stsc.end) break;
    chunks.push({ first: view.getUint32(o), per: view.getUint32(o + 4) });
  }
  const sampleSize = view.getUint32(stsz.start + 4);
  const sampleCount = view.getUint32(stsz.start + 8);
  const sizes = new Array(sampleCount);
  if (sampleSize !== 0) sizes.fill(sampleSize);
  else {
    for (let i = 0; i < sampleCount; i++) sizes[i] = view.getUint32(stsz.start + 12 + i * 4);
  }
  const chunkCount = view.getUint32(stco.start + 4);
  const offsets = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    offsets[i] = wide
      ? Number(view.getBigUint64(stco.start + 8 + i * 8))
      : view.getUint32(stco.start + 8 + i * 4);
  }
  const perFor = (chunkIndex1) => {
    let per = chunks[0]?.per || 1;
    for (const row of chunks) {
      if (row.first <= chunkIndex1) per = row.per;
    }
    return per;
  };
  const samples = [];
  let sampleIndex = 0;
  let deltaRow = 0;
  let deltaLeft = deltas[0]?.count || 0;
  let time = 0;
  for (let c = 0; c < chunkCount && sampleIndex < sampleCount; c++) {
    const per = perFor(c + 1);
    let offset = offsets[c];
    for (let s = 0; s < per && sampleIndex < sampleCount; s++) {
      while (deltaRow < deltas.length && deltaLeft === 0) {
        deltaRow += 1;
        deltaLeft = deltas[deltaRow]?.count || 0;
      }
      const delta = deltas[deltaRow]?.delta || 0;
      samples.push({ offset, size: sizes[sampleIndex], time, duration: delta });
      offset += sizes[sampleIndex];
      time += delta;
      deltaLeft -= 1;
      sampleIndex += 1;
    }
  }
  return samples;
}

function trackHandler(buf, mdia) {
  const hdlr = findChild(buf, mdia.start, mdia.end, 'hdlr');
  return hdlr && hdlr.start + 12 <= hdlr.end ? fourcc(buf, hdlr.start + 8) : '';
}

function trackId(buf, trak) {
  const tkhd = findChild(buf, trak.start, trak.end, 'tkhd');
  if (!tkhd) return null;
  const version = buf[tkhd.start];
  const at = tkhd.start + (version === 1 ? 20 : 12);
  if (at + 4 > tkhd.end) return null;
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(at);
}

/** `trex` defaults for one track from `moov/mvex`. */
function trackExtends(buf, moov, id) {
  const mvex = findChild(buf, moov.start, moov.end, 'mvex');
  if (!mvex) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  for (const trex of walkBoxes(buf, mvex.start, mvex.end)) {
    if (trex.type !== 'trex' || trex.start + 24 > trex.end) continue;
    if (view.getUint32(trex.start + 4) !== id) continue;
    return {
      duration: view.getUint32(trex.start + 12),
      size: view.getUint32(trex.start + 16),
    };
  }
  return { duration: 0, size: 0 };
}

/**
 * Audio samples of one track from a single `moof` (ISO/IEC 14496-12 8.8).
 * `moofAt` is the file offset of the moof box. Offsets are absolute file
 * offsets; times are decode times in the track timescale.
 */
function samplesFromMoof(buf, moofAt, id, defaults, cursor) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const moof = findChild(buf, 0, buf.length, 'moof');
  const out = [];
  if (!moof) return out;
  // Without base-data-offset or default-base-is-moof, the first traf's base
  // is the moof and each later traf continues where the previous data ended.
  let implicitBase = moofAt;
  for (const traf of walkBoxes(buf, moof.start, moof.end)) {
    if (traf.type !== 'traf') continue;
    const tfhd = findChild(buf, traf.start, traf.end, 'tfhd');
    if (!tfhd || tfhd.start + 8 > tfhd.end) continue;
    const flags = (buf[tfhd.start + 1] << 16) | (buf[tfhd.start + 2] << 8) | buf[tfhd.start + 3];
    const tid = view.getUint32(tfhd.start + 4);
    let p = tfhd.start + 8;
    let base = implicitBase;
    if (flags & 0x000001) { if (p + 8 > tfhd.end) continue; base = Number(view.getBigUint64(p)); p += 8; }
    else if (flags & 0x020000) base = moofAt;
    if (flags & 0x000002) p += 4;
    let defaultDuration = defaults?.duration || 0;
    let defaultSize = defaults?.size || 0;
    if (flags & 0x000008) { if (p + 4 > tfhd.end) continue; defaultDuration = view.getUint32(p); p += 4; }
    if (flags & 0x000010) { if (p + 4 > tfhd.end) continue; defaultSize = view.getUint32(p); p += 4; }
    let dataAt = base;
    let dataEnd = base;
    const tfdt = findChild(buf, traf.start, traf.end, 'tfdt');
    if (tid === id && tfdt) {
      const version = buf[tfdt.start];
      if (version === 1 && tfdt.start + 12 <= tfdt.end) cursor.time = Number(view.getBigUint64(tfdt.start + 4));
      else if (version === 0 && tfdt.start + 8 <= tfdt.end) cursor.time = view.getUint32(tfdt.start + 4);
    }
    for (const trun of walkBoxes(buf, traf.start, traf.end)) {
      if (trun.type !== 'trun' || trun.start + 8 > trun.end) continue;
      const tflags = (buf[trun.start + 1] << 16) | (buf[trun.start + 2] << 8) | buf[trun.start + 3];
      const count = view.getUint32(trun.start + 4);
      let ep = trun.start + 8;
      if (tflags & 0x000001) { dataAt = base + view.getInt32(ep); ep += 4; }
      if (tflags & 0x000004) ep += 4;
      const hasDuration = (tflags & 0x000100) !== 0;
      const hasSize = (tflags & 0x000200) !== 0;
      const entry = 4 * ((hasDuration ? 1 : 0) + (hasSize ? 1 : 0)
        + ((tflags & 0x000400) ? 1 : 0) + ((tflags & 0x000800) ? 1 : 0));
      for (let i = 0; i < count; i++) {
        const o = ep + i * entry;
        if (o + entry > trun.end) break;
        let q = o;
        const duration = hasDuration ? view.getUint32(q) : defaultDuration;
        if (hasDuration) q += 4;
        const size = hasSize ? view.getUint32(q) : defaultSize;
        if (tid === id) {
          out.push({ offset: dataAt, size, time: cursor.time, duration });
          cursor.time += duration;
        }
        dataAt += size;
      }
      dataEnd = Math.max(dataEnd, dataAt);
    }
    implicitBase = dataEnd;
  }
  return out;
}

/**
 * Walk the top-level boxes after `moov` and collect the audio track's
 * samples from every `moof`. Only box headers and the (small) moof boxes
 * are read; media payloads stay in the file.
 */
async function fragmentSamples(file, firstAt, id, defaults, signal) {
  const samples = [];
  const cursor = { time: 0 };
  let at = firstAt;
  for (let count = 0; count < 2_000_000 && at + 8 <= file.size; count++) {
    if (signal?.aborted) throw fail('ABORT_ERR', 'MP4 metadata read cancelled');
    const head = new Uint8Array(await file.slice(at, Math.min(file.size, at + 16)).arrayBuffer());
    if (head.length < 8) break;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = view.getUint32(0);
    const type = fourcc(head, 4);
    if (size === 1) {
      if (head.length < 16) break;
      size = Number(view.getBigUint64(8));
    } else if (size === 0) size = file.size - at;
    if (!Number.isSafeInteger(size) || size < 8) break;
    if (type === 'moof') {
      if (size > 16 * 1024 * 1024) break;
      const bytes = new Uint8Array(await file.slice(at, Math.min(file.size, at + size)).arrayBuffer());
      for (const sample of samplesFromMoof(bytes, at, id, defaults, cursor)) {
        // A truncated download: keep only packets whose bytes are present.
        if (sample.offset + sample.size <= file.size && sample.size > 0) samples.push(sample);
      }
    }
    at += size;
  }
  return samples;
}


/**
 * Unfinalized MP4/M4A recovery (BlackBox recordings killed before `moov`
 * was written): `ftyp` + `mdat` with a placeholder largesize, payload is
 * concatenated raw AAC-LC access units with no ADTS sync or lengths.
 *
 * Frame boundaries are recovered by dynamic programming over candidate
 * single-channel-element starts. A candidate scores for the SCE header
 * shape this encoder family emits (element id 0, even global-gain byte,
 * ics_info byte) and, strongest, for the preceding byte: a finished frame
 * ends with the END element (111) plus zero byte-alignment, so the byte
 * before a true boundary is one of a small set of shifted-111 patterns.
 * On a finalized sibling recording this recovers 12,829/12,830 boundaries.
 * The synthesized ASC is AAC-LC 16 kHz mono, matching that recorder family
 * (avg ~256 B/frame = 32 kbps at 16 kHz); other rates would mislabel pitch
 * and duration, so recovery only fires on a strong pattern match and the
 * decoder stream tolerates the rare mis-segmented packet (silence gap)
 * instead of failing the whole ingest.
 */
const AAC_TAIL_SCORE = new Map([
  [0x07, 3], [0x0e, 3], [0x1c, 3], [0x38, 3], [0x70, 3], [0xe0, 3], [0xc0, 3],
  [0xf8, 2], [0xf0, 2], [0xb8, 2], [0x78, 2],
  [0x9c, 1], [0x5c, 1], [0x87, 1], [0xbc, 1], [0x7c, 1],
]);
const AAC_ICS_BYTES = new Set([0x35, 0x9f, 0x55, 0xf5, 0x9e, 0x22]);

export function segmentRawAacFrames(buf, start, end) {
  if (!buf || end - start < 8 * 64) return null;
  const candidates = [start];
  const scores = [10];
  for (let at = start + 64; at + 3 < end; at++) {
    if (buf[at] > 1 || (buf[at + 1] & 1) !== 0 || buf[at + 1] > 0x70) continue;
    if (!AAC_ICS_BYTES.has(buf[at + 2])) continue;
    let score = 2 + (buf[at] === 1 ? 2 : 0) + (buf[at + 2] === 0x35 ? 3 : 1);
    score += AAC_TAIL_SCORE.get(buf[at - 1]) || 0;
    if (buf[at + 3] >= 0x90 && buf[at + 3] <= 0xbf) score += 1;
    candidates.push(at);
    scores.push(score);
  }
  candidates.push(end);
  scores.push(5);
  const n = candidates.length;
  const dp = new Float64Array(n).fill(-Infinity);
  const prev = new Int32Array(n).fill(-1);
  dp[0] = 0;
  let lo = 0;
  for (let i = 0; i < n; i++) {
    if (dp[i] === -Infinity) continue;
    if (lo < i + 1) lo = i + 1;
    while (lo < n && candidates[lo] - candidates[i] < 64) lo++;
    for (let j = lo; j < n && candidates[j] - candidates[i] <= 1024; j++) {
      const size = candidates[j] - candidates[i];
      const value = dp[i] + scores[j] - Math.abs(Math.log2(size / 256)) * 4;
      if (value > dp[j]) { dp[j] = value; prev[j] = i; }
    }
  }
  if (prev[n - 1] < 0) return null;
  const path = [];
  for (let i = n - 1; i > 0; i = prev[i]) path.push(candidates[i]);
  path.push(start);
  path.reverse();
  const frames = path.length - 1;
  if (frames < 8) return null;
  const avgSize = (end - start) / frames;
  // 32 kbps-class mono recorder: reject segmentations whose average frame
  // size is implausible for the synthesized 16 kHz mono ASC.
  if (avgSize < 96 || avgSize > 640) return null;
  return path;
}

async function parseUnfinalizedMp4Audio(file, options = {}) {
  const maxBytes = 64 * 1024 * 1024;
  if (!file?.size || file.size > maxBytes) return null;
  let at = 0;
  let payloadStart = null;
  for (let count = 0; count < 64 && at + 8 <= file.size; count++) {
    const head = new Uint8Array(await file.slice(at, Math.min(file.size, at + 16)).arrayBuffer());
    if (head.length < 8) return null;
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    let size = view.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1) {
      if (head.length < 16) return null;
      size = Number(view.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = file.size - at;
    }
    if (type === 'mdat') {
      // Placeholder largesize (0x3f3f... "????????") or a size past EOF:
      // the payload runs to EOF because moov was never written.
      payloadStart = at + header;
      break;
    }
    if (!Number.isSafeInteger(size) || size < header || at + size > file.size) return null;
    at += size;
  }
  if (payloadStart == null || file.size - payloadStart < 512) return null;
  if (options.signal?.aborted) throw fail('ABORT_ERR', 'MP4 metadata read cancelled');
  const buf = new Uint8Array(await file.slice(payloadStart, file.size).arrayBuffer());
  const path = segmentRawAacFrames(buf, 0, buf.length);
  if (!path) return null;
  const sampleRate = 16000;
  const samples = [];
  for (let i = 0; i + 1 < path.length; i++) {
    samples.push({
      offset: payloadStart + path[i],
      size: path[i + 1] - path[i],
      time: i * 1024,
      duration: 1024,
    });
  }
  return {
    codec: 'mp4a.40.2',
    sampleRate,
    channels: 1,
    // AudioSpecificConfig: AAC-LC (2), 16 kHz (index 8), mono (1) = 0x1408.
    description: new Uint8Array([0x14, 0x08]),
    timescale: sampleRate,
    samples,
    recovered: 'no-moov-raw-aac',
  };
}

/** @returns {Promise<{codec:string, sampleRate:number, channels:number, description:Uint8Array|null, timescale:number, samples:object[]}|null>} */
export async function parseMp4Audio(file, options = {}) {
  if (options.signal?.aborted) throw fail('ABORT_ERR', 'MP4 metadata read cancelled');
  const boxes = [];
  let at = 0;
  let moovBuf = null;
  let moovEnd = 0;
  while (at + 8 <= file.size && boxes.length < 64) {
    const headBuf = await file.slice(at, Math.min(file.size, at + 16)).arrayBuffer();
    const head = new Uint8Array(headBuf);
    const view = new DataView(headBuf);
    let size = view.getUint32(0);
    const type = fourcc(head, 4);
    let header = 8;
    if (size === 1 && head.length >= 16) {
      size = Number(view.getBigUint64(8));
      header = 16;
    } else if (size === 0) size = file.size - at;
    if (!Number.isFinite(size) || size < header) break;
    boxes.push(type);
    if (type === 'moov') {
      moovBuf = new Uint8Array(await file.slice(at, at + size).arrayBuffer());
      moovEnd = at + size;
      break;
    }
    at += size;
  }
  if (!moovBuf) return parseUnfinalizedMp4Audio(file, options);
  const moov = findChild(moovBuf, 0, moovBuf.length, 'moov');
  if (!moov) return null;
  let audio = null;
  let samples = null;
  let timescale = null;
  let tracks = 0;
  let soundTracks = 0;
  let unknownTracks = 0;
  for (const trak of walkBoxes(moovBuf, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    tracks += 1;
    const mdia = findChild(moovBuf, trak.start, trak.end, 'mdia');
    if (!mdia) { unknownTracks += 1; continue; }
    const handler = trackHandler(moovBuf, mdia);
    if (handler === 'soun') soundTracks += 1;
    else if (!handler) unknownTracks += 1;
    const mdhd = findChild(moovBuf, mdia.start, mdia.end, 'mdhd');
    const minf = findChild(moovBuf, mdia.start, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findChild(moovBuf, minf.start, minf.end, 'stbl');
    if (!stbl) continue;
    const stsd = findChild(moovBuf, stbl.start, stbl.end, 'stsd');
    const parsed = stsd ? parseStsd(moovBuf, stsd) : null;
    if (!parsed) continue;
    audio = parsed;
    timescale = mdhd ? parseMdhdTimescale(moovBuf, mdhd) : parsed.sampleRate;
    samples = parseSampleTable(moovBuf, stbl);
    if (!samples?.length) {
      // Fragmented MP4 (moov + moof/mdat pairs): the moov sample table is
      // empty and each moof carries its own run of samples.
      const id = trackId(moovBuf, trak);
      const defaults = id != null ? trackExtends(moovBuf, moov, id) : null;
      if (id != null && defaults) {
        samples = await fragmentSamples(file, moovEnd, id, defaults, options.signal);
        if (samples.length) audio.fragmented = true;
      }
    }
    const edits = parseElstEntries(moovBuf, trak);
    const mediaTime = edits?.find((entry) => entry.mediaTime > 0)?.mediaTime || 0;
    const scale = timescale || parsed.sampleRate || 1;
    audio.primingFrames = Math.max(0, Math.round(mediaTime * parsed.sampleRate / scale));
    audio.editPlaybackFrames = editPlaybackFrames(edits, parseMovieTimescale(moovBuf, moov), parsed.sampleRate);
    break;
  }
  // Video-only only when every track declares a handler and none is sound;
  // a track we cannot classify is left to the browser decoder.
  if (!audio && tracks > 0 && soundTracks === 0 && unknownTracks === 0) {
    throw fail('NO_AUDIO_TRACK', `[VIP][FileIngestion] “${file.name || 'file'}” has no audio track (video only), so there is nothing to isolate. The file was not modified.`);
  }
  if (!audio || !samples?.length) return null;
  return { ...audio, timescale: timescale || audio.sampleRate, samples };
}

function mp3FrameLayout(header) {
  const version = (header >>> 19) & 3;
  const layer = (header >>> 17) & 3;
  const bitrateIndex = (header >>> 12) & 0xf;
  const rateIndex = (header >>> 10) & 3;
  const padding = (header >>> 9) & 1;
  if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;
  const mpeg1 = version === 3;
  const bitrates = mpeg1
    ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
    : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const rates = mpeg1
    ? [44100, 48000, 32000]
    : version === 2
      ? [22050, 24000, 16000]
      : [11025, 12000, 8000];
  const sampleRate = rates[rateIndex];
  const samplesPerFrame = mpeg1 ? 1152 : 576;
  const byteLength = Math.floor(((samplesPerFrame / 8) * bitrates[bitrateIndex] * 1000) / sampleRate) + padding;
  if (byteLength < 5) return null;
  return {
    byteLength,
    sampleRate,
    samplesPerFrame,
    channels: ((header >>> 6) & 3) === 3 ? 1 : 2,
  };
}

/** Scan MPEG-1 Layer III frames. Returns null if none. Channel mode comes from the header (mono is mode 3). */
export async function parseMp3Frames(file, options = {}) {
  const signal = options.signal || null;
  if (signal?.aborted) throw fail('ABORT_ERR', 'MP3 metadata read cancelled');
  const take = Math.min(file.size, 1024 * 1024);
  const buf = new Uint8Array(await file.slice(0, take).arrayBuffer());
  let at = 0;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33 && buf.length >= 10) {
    const size = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f);
    at = 10 + size;
  }
  const frames = [];
  let guard = 0;
  while (at + 4 <= buf.length && guard < 8) {
    const header = (buf[at] << 24) | (buf[at + 1] << 16) | (buf[at + 2] << 8) | buf[at + 3];
    const layout = mp3FrameLayout(header >>> 0);
    const len = layout?.byteLength || 0;
    if ((header >>> 21) === 0x7ff && len > 4) {
      frames.push({ offset: at, size: len });
      break;
    }
    at += 1;
    guard += 1;
  }
  if (!frames.length) return null;
  // Continue across the whole file using the first header's frame length pattern.
  const first = frames[0];
  const head = new DataView(buf.buffer, buf.byteOffset + first.offset, 4).getUint32(0);
  const firstLayout = mp3FrameLayout(head);
  if (!firstLayout) return null;
  const sampleRate = firstLayout.sampleRate;
  const channels = firstLayout.channels;
  const hop = firstLayout.samplesPerFrame;
  let cursor = first.offset;
  const all = [];
  let time = 0;
  let windowBuf = buf;
  let windowStart = 0;
  while (cursor + 4 <= file.size && all.length < 2_000_000) {
    if (signal?.aborted) throw fail('ABORT_ERR', 'MP3 metadata read cancelled');
    if (cursor < windowStart || cursor + 4 > windowStart + windowBuf.length) {
      windowStart = cursor;
      const take = Math.min(file.size - cursor, 256 * 1024);
      windowBuf = new Uint8Array(await file.slice(cursor, cursor + take).arrayBuffer());
      if (windowBuf.length < 4) break;
    }
    const o = cursor - windowStart;
    const header = (windowBuf[o] << 24) | (windowBuf[o + 1] << 16) | (windowBuf[o + 2] << 8) | windowBuf[o + 3];
    const len = mp3FrameLayout(header >>> 0)?.byteLength || 0;
    if (!len || cursor + len > file.size) break;
    all.push({ offset: cursor, size: len, time, duration: hop });
    cursor += len;
    time += hop;
  }
  if (all.length < 2) return null;
  return { codec: 'mp3', sampleRate, channels, description: null, timescale: sampleRate, samples: all };
}

function codecString(info) {
  if (info.codec === 'mp3') return 'mp3';
  if (info.description && info.description.length >= 2) {
    const objectType = (info.description[0] >> 3) & 0x1f;
    const freqIndex = ((info.description[0] & 0x07) << 1) | (info.description[1] >> 7);
    const freq = ['96000', '88200', '64000', '48000', '44100', '32000', '24000', '22050', '16000', '12000', '11025', '8000', '7350'][freqIndex];
    if (objectType === 2 && freq) return `mp4a.40.2`;
  }
  return info.codec || 'mp4a.40.2';
}

async function openDecoderStream(file, info) {
  if (typeof AudioDecoder === 'undefined' || typeof EncodedAudioChunk === 'undefined') return null;
  const pending = [];
  let failed = null;
  let decoder;
  const makeDecoder = () => new AudioDecoder({
    output: (data) => pending.push(data),
    error: (error) => { failed = error; },
  });
  decoder = makeDecoder();
  const config = {
    codec: codecString(info),
    sampleRate: info.sampleRate,
    numberOfChannels: Math.min(MAX_CHANNELS, info.channels || 1),
  };
  if (info.description) config.description = info.description;
  const support = await AudioDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
  if (!support?.supported) {
    decoder.close();
    return null;
  }
  decoder.configure(config);
  let sampleIndex = 0;
  const sourceRate = info.sampleRate;
  // decodedEnd is the absolute source frame just past the last kept sample.
  // baseFrame is the absolute source frame of kept[0][0][0].
  let decodedEnd = 0;
  let baseFrame = 0;
  let primingLeft = Math.max(0, info.primingFrames || 0);
  let flushed = false;
  const kept = Array.from({ length: config.numberOfChannels }, () => []);
  const timescale = info.timescale || sourceRate;

  function drain() {
    while (pending.length) {
      const data = pending.shift();
      const frames = data.numberOfFrames;
      const ch = Math.min(config.numberOfChannels, data.numberOfChannels);
      const skip = Math.min(primingLeft, frames);
      primingLeft -= skip;
      const keep = frames - skip;
      if (keep > 0) {
        for (let c = 0; c < config.numberOfChannels; c++) {
          const plane = new Float32Array(keep);
          if (c < ch) {
            const full = new Float32Array(frames);
            data.copyTo(full, { planeIndex: c, format: 'f32-planar' });
            plane.set(full.subarray(skip));
          }
          kept[c].push(plane);
        }
        decodedEnd += keep;
      }
      data.close();
    }
  }

  function waitDrained() {
    return new Promise((resolve, reject) => {
      const step = () => {
        if (failed) { reject(failed); return; }
        drain();
        if ((decoder.decodeQueueSize || 0) === 0 && pending.length === 0) resolve();
        else setTimeout(step, 0);
      };
      step();
    });
  }

  // Recovered no-moov streams may contain a rare mis-segmented packet.
  // A WebCodecs error closes the decoder; recreate it, retry the batch
  // packet-by-packet, and silence only the packet that still fails so
  // timing stays aligned instead of failing the whole ingest.
  const tolerant = Boolean(info.recovered);
  let individualUntil = -1;
  async function pumpUntil(sourceFrame) {
    // Yield to rendering/input regularly: awaiting file.slice() only yields
    // microtasks, so a long chunked decode starved paint and taps on phones
    // (stems appeared frozen) even though decode itself was progressing.
    let lastYield = Date.now();
    while (decodedEnd < sourceFrame && sampleIndex < info.samples.length) {
      if (Date.now() - lastYield >= 12) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        lastYield = Date.now();
        drain();
      }
      if (failed && !tolerant) throw failed;
      const batchStart = sampleIndex;
      const snapshot = {
        lengths: kept.map((list) => list.length),
        decodedEnd,
        primingLeft,
      };
      // Size the batch to cover the rest of the requested window in one
      // contiguous file.slice(): on Android content-provider files each
      // slice cost ~1 s in Randy's Dec 20 log, so 16-packet batches meant
      // ~6 slices (~6 s) of decode gap per chunk. Cap bounds overshoot.
      const framesPerPacket = Math.max(1, ((info.samples[sampleIndex]?.duration || 1024) * sourceRate) / timescale);
      const batchSize = sampleIndex < individualUntil
        ? 1
        : Math.min(512, Math.max(16, Math.ceil((sourceFrame - decodedEnd) / framesPerPacket) + 2));
      const limit = Math.min(info.samples.length, sampleIndex + batchSize);
      try {
        // One slice for a contiguous batch: per-packet file.slice() on
        // Android content-provider files cost ~0.5 s/packet in Randy's
        // Dec 20 stems log (3 min to decode one 20 s chunk).
        let batchBytes = null;
        let batchBase = 0;
        {
          const first = info.samples[sampleIndex];
          const last = info.samples[limit - 1];
          let contiguous = Boolean(first && last);
          for (let i = sampleIndex + 1; contiguous && i < limit; i++) {
            const prev = info.samples[i - 1];
            if (info.samples[i].offset !== prev.offset + prev.size) contiguous = false;
          }
          if (contiguous && limit - sampleIndex > 1) {
            batchBase = first.offset;
            batchBytes = new Uint8Array(await file.slice(batchBase, last.offset + last.size).arrayBuffer());
          }
        }
        for (; sampleIndex < limit; sampleIndex++) {
          const sample = info.samples[sampleIndex];
          const bytes = batchBytes
            ? batchBytes.subarray(sample.offset - batchBase, sample.offset - batchBase + sample.size)
            : new Uint8Array(await file.slice(sample.offset, sample.offset + sample.size).arrayBuffer());
          decoder.decode(new EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round((sample.time / timescale) * 1e6),
            duration: Math.round((sample.duration / timescale) * 1e6),
            data: bytes,
          }));
        }
        if ((decoder.decodeQueueSize || 0) > 256 || tolerant) await waitDrained();
      } catch (error) {
        if (!tolerant) throw error;
        for (const data of pending.splice(0)) { try { data.close(); } catch { /* closed */ } }
        kept.forEach((list, c) => { list.length = snapshot.lengths[c]; });
        decodedEnd = snapshot.decodedEnd;
        primingLeft = snapshot.primingLeft;
        failed = null;
        try { decoder.close(); } catch { /* already closed */ }
        decoder = makeDecoder();
        decoder.configure(config);
        if (limit - batchStart > 1) {
          individualUntil = limit;
          sampleIndex = batchStart;
        } else {
          // Single bad packet: one AAC frame of silence keeps alignment.
          for (const list of kept) list.push(new Float32Array(1024));
          decodedEnd += 1024;
          sampleIndex = batchStart + 1;
        }
      }
    }
    try {
      await waitDrained();
    } catch (error) {
      if (!tolerant) throw error;
      failed = null;
    }
    // Flush only after the last packet. Flushing mid-stream resets some decoders.
    if (!flushed && decodedEnd < sourceFrame && sampleIndex >= info.samples.length) {
      flushed = true;
      await decoder.flush().catch((error) => { failed = error; });
      if (failed && !tolerant) throw failed;
      failed = null;
      drain();
    }
  }

  function materialize(absStart, count) {
    const start = absStart - baseFrame;
    const out = kept.map(() => new Float32Array(count));
    if (start < 0) return out;
    const lengths = kept[0].map((p) => p.length);
    let offset = 0;
    let part = 0;
    while (part < lengths.length && offset + lengths[part] <= start) {
      offset += lengths[part];
      part += 1;
    }
    let dst = 0;
    while (dst < count && part < lengths.length) {
      const local = start + dst - offset;
      const take = Math.min(lengths[part] - Math.max(0, local), count - dst);
      if (take > 0) {
        for (let c = 0; c < out.length; c++) out[c].set(kept[c][part].subarray(Math.max(0, local), Math.max(0, local) + take), dst);
      }
      dst += Math.max(0, take);
      offset += lengths[part];
      part += 1;
    }
    return out;
  }

  function dropBefore(absFrame) {
    let drop = absFrame - baseFrame;
    if (drop <= 0) return;
    while (drop > 0 && kept[0].length && kept[0][0].length <= drop) {
      const n = kept[0][0].length;
      drop -= n;
      baseFrame += n;
      for (const list of kept) list.shift();
    }
    if (drop > 0 && kept[0].length && kept[0][0].length > drop) {
      for (let c = 0; c < kept.length; c++) kept[c][0] = kept[c][0].subarray(drop);
      baseFrame += drop;
    }
  }

  return {
    async read(canonStart, canonCount) {
      const span = sourceSpan(sourceRate, canonStart, canonCount);
      const srcStart = Math.max(0, span.srcStart);
      const srcEnd = Math.max(srcStart + 1, span.srcEnd);
      await pumpUntil(srcEnd);
      const src = materialize(srcStart, srcEnd - srcStart);
      const out = sourceRate === SAMPLE_RATE
        ? src.map((ch) => ch.subarray(0, canonCount))
        : resampleWindow(src, srcStart, sourceRate, canonStart, canonCount);
      dropBefore(Math.max(0, srcStart - sourceRate));
      return out;
    },
    close() {
      try { decoder.close(); } catch { /* already closed */ }
      for (const list of kept) list.length = 0;
    },
  };
}

async function parseCompressedInfo(file, options = {}) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  const kind = options.kind || '';
  if (kind === 'mp4' || type.includes('mp4') || type.includes('m4a') || type.includes('aac') || /\.(m4a|mp4|aac|mov|m4v)$/.test(name)) {
    return parseMp4Audio(file, options);
  }
  if (kind === 'mp3' || type.includes('mpeg') || type.includes('mp3') || name.endsWith('.mp3')) {
    return parseMp3Frames(file, options);
  }
  return null;
}

/**
 * Decode the first packet when WebCodecs is present. A missing decoder returns
 * null so the container sample table remains the PCM authority. Zero channels
 * from a real decoder is returned as measured, not replaced.
 * @returns {Promise<{numberOfChannels:number, packetFrames:number}|null>}
 */
export async function probeDecoderChannels(file, info) {
  if (typeof AudioDecoder === 'undefined' || typeof EncodedAudioChunk === 'undefined' || !info?.samples?.length) return null;
  const sample = info.samples[0];
  if (!sample?.size) return null;
  const pending = [];
  let failed = null;
  let decoder;
  const makeDecoder = () => new AudioDecoder({
    output: (data) => pending.push(data),
    error: (error) => { failed = error; },
  });
  decoder = makeDecoder();
  try {
    const channels = Math.min(MAX_CHANNELS, Math.max(1, info.channels || 1));
    const config = { codec: codecString(info), sampleRate: info.sampleRate, numberOfChannels: channels };
    if (info.description) config.description = info.description;
    const support = await AudioDecoder.isConfigSupported(config).catch(() => ({ supported: false }));
    if (!support?.supported) return null;
    decoder.configure(config);
    const bytes = new Uint8Array(await file.slice(sample.offset, sample.offset + sample.size).arrayBuffer());
    const timescale = info.timescale || info.sampleRate;
    decoder.decode(new EncodedAudioChunk({
      type: 'key',
      timestamp: Math.round(((sample.time || 0) / timescale) * 1e6),
      duration: Math.round(((sample.duration || 0) / timescale) * 1e6),
      data: bytes,
    }));
    await decoder.flush().catch((error) => { failed = error; });
    if (failed) return null;
    const data = pending[0];
    if (!data) return null;
    const measured = { numberOfChannels: data.numberOfChannels, packetFrames: data.numberOfFrames };
    return measured;
  } catch {
    return null;
  } finally {
    for (const data of pending) {
      try { data.close(); } catch { /* already closed */ }
    }
    try { decoder.close(); } catch { /* already closed */ }
  }
}

/**
 * Authoritative compressed layout: sample table plus a one-packet decoder
 * check when WebCodecs can run it. Null when the container has no PCM table.
 */
export async function readCompressedLayout(file, options = {}) {
  const info = await parseCompressedInfo(file, options);
  if (!info) return null;
  if (options.signal?.aborted) throw fail('ABORT_ERR', 'Compressed metadata read cancelled');
  const hinted = resolveMeasuredChannels({
    containerChannels: info.channels,
    ascChannels: aacChannelCount(info.description),
  });
  const probed = await probeDecoderChannels(file, hinted ? { ...info, channels: hinted } : info);
  if (probed && probed.numberOfChannels === 0) {
    throw fail('DECODE_METADATA_INVALID', `[VIP][FileIngestion] The ${info.codec} decoder reported 0 channels for “${file.name || 'file'}”. The file was not modified.`);
  }
  if (probed?.numberOfChannels > 0) info.decodedChannels = probed.numberOfChannels;
  return layoutFromParsedAudio(info);
}

/**
 * @param {Blob} file
 * @param {object} plan
 */
export async function openCompressedReader(file, plan) {
  let info = plan?.bitstream?.samples?.length ? plan.bitstream : null;
  if (!info) info = await parseCompressedInfo(file, { kind: plan?.metadataSource === 'mp3-frames' ? 'mp3' : plan?.metadataSource === 'mp4-sample-table' ? 'mp4' : '' });
  if (!info) {
    const name = (file.name || '').toLowerCase();
    const type = (file.type || '').toLowerCase();
    if (type.includes('mp4') || type.includes('m4a') || type.includes('aac') || /\.(m4a|mp4|aac)$/.test(name)) {
      info = await parseMp4Audio(file);
    } else if (type.includes('mpeg') || type.includes('mp3') || name.endsWith('.mp3')) {
      info = await parseMp3Frames(file);
    } else {
      info = await parseMp4Audio(file);
      if (!info) info = await parseMp3Frames(file);
    }
  }
  if (!info) {
    throw fail('CHUNK_DECODER_UNAVAILABLE', '[VIP][ChunkedExtraction] This container has no local chunk decoder (WAV, M4A/AAC, and MP3 are windowed). The file was not modified.');
  }
  const stream = await openDecoderStream(file, info);
  if (!stream) {
    throw fail('CHUNK_DECODER_UNAVAILABLE', `[VIP][ChunkedExtraction] ${info.codec} was recognized but WebCodecs cannot decode it on this device. The file was not modified.`);
  }
  return stream;
}
