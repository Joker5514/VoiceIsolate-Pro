/**
 * VoiceIsolate Pro — Video export (Layer 3: Pipeline)
 *
 * Remuxes processed audio onto the original video picture using browser APIs
 * only (no cloud, no ffmpeg dependency). Strategy:
 *   1. <video>.captureStream() for the picture track(s)
 *   2. AudioBufferSourceNode → MediaStreamDestination for the new audio
 *   3. MediaRecorder on the combined stream
 *
 * Falls back with a clear error so callers can offer WAV instead.
 */
'use strict';

import { isVideoSource } from '../core/media-types.js';

export { isVideoSource };

/**
 * Pick a MediaRecorder MIME type the browser can actually record.
 * @returns {string}
 */
export function pickVideoRecorderMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/mp4',
  ];
  for (const type of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(type)) return type;
    } catch { /* ignore */ }
  }
  return '';
}

/**
 * @param {string} mime
 * @returns {string} file extension without the leading dot
 */
export function extensionForVideoMime(mime) {
  if ((mime || '').includes('mp4')) return 'mp4';
  return 'webm';
}

/**
 * Build a download filename: "clip.mp4" + processed → "clip-processed.webm".
 * @param {string} [sourceName]
 * @param {string} ext
 * @param {string} [suffix='processed']
 */
export function processedVideoFilename(sourceName, ext, suffix = 'processed') {
  const base = String(sourceName || 'export')
    .replace(/\.[^.]+$/, '')
    .replace(/[^\w.\- ()[\]]+/g, '_')
    .slice(0, 80) || 'export';
  return `${base}-${suffix}.${ext}`;
}

/**
 * Trigger a browser download (or return the blob for desktop save).
 * @param {Blob} blob
 * @param {string} filename
 */
export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  // Keep the URL alive for a minute: a Save-As dialog or Chrome's "download
  // multiple files" prompt can hold the download open well past 4 s, and a
  // revoked blob URL fails the download with no file (round 10, item 5).
  setTimeout(() => {
    try { a.remove(); } catch { /* ignore */ }
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
  }, DOWNLOAD_URL_TTL_MS);
}

/** How long an automatic download keeps its blob URL (ms). */
export const DOWNLOAD_URL_TTL_MS = 60000;

/**
 * Bound on AudioContext.resume() during video export. A fresh context
 * created long after the click gesture (after the processed mix renders)
 * can start suspended and resume() without a gesture may pend forever in
 * Chrome — that froze export at exactly 8% with no error and the caller's
 * WAV fallback (catch-only) never reached. Racing a 3 s timeout turns the
 * stall into a thrown, coded error the caller can fall back from.
 */
export const VIDEO_EXPORT_RESUME_TIMEOUT_MS = 3000;

/**
 * Resume an AudioContext, bounded. Resolves immediately when already
 * running; rejects with code 'VIDEO_EXPORT_AUDIO_RESUME_TIMEOUT' when
 * resume() does not settle in time, and propagates a resume() rejection.
 * @param {AudioContext} ctx
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
export async function resumeAudioContextWithTimeout(ctx, timeoutMs = VIDEO_EXPORT_RESUME_TIMEOUT_MS) {
  if (!ctx || typeof ctx.resume !== 'function') {
    throw new TypeError('[VIP][video-export] AudioContext with resume() is required.');
  }
  if (ctx.state === 'running') return;
  let timer = null;
  try {
    await Promise.race([
      Promise.resolve().then(() => ctx.resume()),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(
            `[VIP][video-export] AudioContext.resume() timed out after ${timeoutMs}ms `
            + '(autoplay policy — no user gesture); falling back to WAV.',
          );
          err.code = 'VIDEO_EXPORT_AUDIO_RESUME_TIMEOUT';
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
  if (ctx.state && ctx.state !== 'running') {
    const err = new Error(
      `[VIP][video-export] AudioContext is '${ctx.state}' after resume(); falling back to WAV.`,
    );
    err.code = 'VIDEO_EXPORT_AUDIO_RESUME_TIMEOUT';
    throw err;
  }
}

let _fallbackUrl = null;

/**
 * Show (or, with a null blob, hide) the Save section's "Download WAV" link for
 * the finished export, in case the automatic download did not start. The link
 * owns its own object URL until the next export or a new file.
 * @param {Blob|null} blob
 * @param {string} [filename]
 * @returns {string|null} the link URL
 */
/**
 * Prepare the cropped [startSec, endSec] AudioBuffer for video remuxing.
 * When the source AudioBuffer's sample rate differs from the recording
 * AudioContext's sample rate and OfflineAudioContext is available, renders
 * the exact window offline at audioCtx.sampleRate so real-time MediaRecorder
 * capture does not depend on live SRC. Falls back cleanly to chunked slicing.
 */
export async function prepareExportAudioBuffer(audioCtx, audioBuffer, startSec, endSec, opts = {}) {
  const signal = opts.signal || null;
  const targetRate = Number(audioCtx?.sampleRate) || audioBuffer.sampleRate;
  const srcRate = audioBuffer.sampleRate;
  const channels = Math.max(1, audioBuffer.numberOfChannels || 1);
  const OfflineCtx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (typeof OfflineCtx === 'function' && targetRate > 0 && targetRate !== srcRate) {
    const duration = Math.max(0.05, Math.min(audioBuffer.duration, endSec) - Math.max(0, startSec));
    const frameCount = Math.max(1, Math.round(duration * targetRate));
    try {
      const offline = new OfflineCtx(channels, frameCount, targetRate);
      const src = offline.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(offline.destination);
      src.start(0, Math.max(0, startSec), duration);
      const rendered = await offline.startRendering();
      if (signal?.aborted) {
        const err = new Error('Cancelled');
        err.name = 'CancellationError';
        err.code = 'CANCELLED';
        throw err;
      }
      if (rendered && rendered.length > 0) return rendered;
    } catch (err) {
      if (err?.code === 'CANCELLED' || err?.name === 'CancellationError') throw err;
      console.warn('[VIP][video-export] OfflineAudioContext prep failed; falling back to chunked slice:', err?.message || err);
    }
  }
  return sliceAudioBufferWindowChunked(audioCtx, audioBuffer, startSec, endSec, opts);
}

export function offerDownloadLink(blob, filename) {
  if (typeof document === 'undefined') return null;
  const wrap = document.getElementById('procDownloadFallback');
  const link = document.getElementById('procDownloadFallbackLink');
  if (_fallbackUrl) {
    try { URL.revokeObjectURL(_fallbackUrl); } catch { /* ignore */ }
    _fallbackUrl = null;
  }
  if (!wrap || !link) return null;
  if (!blob) {
    wrap.hidden = true;
    link.setAttribute('href', '#');
    link.removeAttribute('download');
    return null;
  }
  _fallbackUrl = URL.createObjectURL(blob);
  link.setAttribute('href', _fallbackUrl);
  link.setAttribute('download', filename || 'processed.wav');
  link.textContent = `Download ${filename || 'processed.wav'}`;
  wrap.hidden = false;
  // The link lives inside a collapsible Save section and the user is
  // usually scrolled elsewhere after a long export: unhiding alone left
  // the fallback unreachable ("no download" reports). Open every collapsed
  // <details> ancestor, bring the link into view and focus it.
  try {
    let node = wrap.parentElement;
    while (node) {
      if (node.tagName === 'DETAILS') node.open = true;
      node = node.parentElement;
    }
    const reduceMotion = typeof matchMedia === 'function'
      && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const reserve = (() => {
      if (typeof getComputedStyle !== 'function') return 16;
      const transport = document.getElementById('section-transport');
      const nav = document.getElementById('psFieldNav');
      let px = 16;
      for (const el of [transport, nav]) {
        if (!el || typeof el.getBoundingClientRect !== 'function') continue;
        const cs = getComputedStyle(el);
        if (cs.position === 'fixed' && cs.display !== 'none') {
          px += Math.ceil(el.getBoundingClientRect().height);
        }
      }
      return px;
    })();
    if (link.style) link.style.scrollMarginBottom = `${reserve}px`;
    if (wrap.style) wrap.style.scrollMarginBottom = `${reserve}px`;
    link.scrollIntoView?.({
      block: 'center',
      inline: 'nearest',
      behavior: reduceMotion ? 'auto' : 'smooth',
    });
    link.focus?.({ preventScroll: true });
  } catch { /* visibility nicety must never break the export */ }
  return _fallbackUrl;
}

/**
 * Remux processed audio onto the original video picture.
 *
 * @param {File|Blob} sourceVideo
 * @param {AudioBuffer} audioBuffer  processed mix (mono or stereo)
 * @param {object} [opts]
 * @param {(pct: number, stage: string) => void} [opts.onProgress]
 * @param {number} [opts.startSec=0] crop in
 * @param {number} [opts.endSec] crop out (defaults to full audio)
 * @param {AudioContext} [opts.audioContext] the app's already-running
 *   context, reused (and NOT closed) instead of a fresh post-gesture one
 * @param {number} [opts.resumeTimeoutMs] bound on AudioContext.resume()
 * @returns {Promise<{ blob: Blob, filename: string, mime: string }>}
 */
export async function exportVideoWithProcessedAudio(sourceVideo, audioBuffer, opts = {}) {
  if (!(sourceVideo instanceof Blob)) {
    throw new TypeError('[VIP][video-export] sourceVideo must be a File or Blob.');
  }
  if (!audioBuffer || !audioBuffer.length || !audioBuffer.sampleRate) {
    throw new TypeError('[VIP][video-export] audioBuffer is required.');
  }
  if (typeof document === 'undefined' || !document.createElement) {
    throw new Error('[VIP][video-export] Browser document required for video export.');
  }
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('[VIP][video-export] MediaRecorder is not available in this browser.');
  }

  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const signal = opts.signal || null;
  const throwIfAborted = () => {
    if (signal?.aborted) {
      const err = new Error('Cancelled');
      err.name = 'CancellationError';
      err.code = 'CANCELLED';
      throw err;
    }
  };
  throwIfAborted();
  const startSec = Math.max(0, Number(opts.startSec) || 0);
  const endSec = Number.isFinite(opts.endSec)
    ? Math.max(startSec + 0.05, opts.endSec)
    : audioBuffer.duration;
  const exportDuration = Math.max(0.05, endSec - startSec);

  const mime = pickVideoRecorderMime();
  if (!mime) {
    throw new Error('[VIP][video-export] No supported video MediaRecorder MIME type.');
  }

  onProgress(2, 'loading-video');
  throwIfAborted();

  const objectUrl = URL.createObjectURL(sourceVideo);
  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true; // picture only — audio comes from the AudioBuffer
  video.preload = 'auto';
  video.crossOrigin = 'anonymous';
  video.style.cssText = 'position:fixed;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none';
  document.body.appendChild(video);
  video.src = objectUrl;

  let audioCtx = null;
  let ownsAudioCtx = false;
  let recorder = null;
  let removeVisibilityListener = null;

  try {
    await waitForVideoReady(video);
    throwIfAborted();
    onProgress(8, 'preparing');

    // Granular 9/10/11% between the steps that used to hide behind a
    // frozen 8%: seek, capture, context resume, slice copy. A stall now
    // names its step in the UI/diag instead of looking identical.
    onProgress(9, 'seeking');
    // Seek video to crop start before capturing the stream.
    try {
      video.currentTime = startSec;
      await waitForSeek(video);
    } catch { /* best-effort */ }
    throwIfAborted();

    onProgress(10, 'capturing');
    if (typeof video.captureStream !== 'function' && typeof video.mozCaptureStream !== 'function') {
      throw new Error('[VIP][video-export] Video captureStream() is not supported.');
    }
    const captureFn = video.captureStream || video.mozCaptureStream;
    /** @type {MediaStream} */
    const pictureStream = captureFn.call(video);

    const videoTracks = pictureStream.getVideoTracks();
    if (!videoTracks.length) {
      throw new Error('[VIP][video-export] No video track available to remux.');
    }

    // Prefer the app's already-running context (resumed inside the click
    // gesture); a fresh one created here is exactly what stalls suspended.
    // Either way resume() is bounded and a timeout throws so the caller
    // reaches its WAV fallback instead of freezing at 8–10%.
    if (opts.audioContext && typeof opts.audioContext.createMediaStreamDestination === 'function') {
      audioCtx = opts.audioContext;
    } else {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      audioCtx = new AudioCtx({ sampleRate: audioBuffer.sampleRate });
      ownsAudioCtx = true;
    }
    await resumeAudioContextWithTimeout(
      audioCtx,
      Number.isFinite(opts.resumeTimeoutMs) ? opts.resumeTimeoutMs : VIDEO_EXPORT_RESUME_TIMEOUT_MS,
    );
    throwIfAborted();

    onProgress(11, 'preparing-audio');
    const dest = audioCtx.createMediaStreamDestination();
    const sliced = await prepareExportAudioBuffer(audioCtx, audioBuffer, startSec, endSec, {
      signal,
    });
    const bufferSource = audioCtx.createBufferSource();
    bufferSource.buffer = sliced;
    bufferSource.connect(dest);

    const mixed = new MediaStream([
      ...videoTracks,
      ...dest.stream.getAudioTracks(),
    ]);

    const chunks = [];
    recorder = new MediaRecorder(mixed, {
      mimeType: mime,
      videoBitsPerSecond: 4_000_000,
      audioBitsPerSecond: 192_000,
    });

    const recorded = new Promise((resolve, reject) => {
      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onerror = () => reject(new Error('[VIP][video-export] MediaRecorder failed.'));
      recorder.onstop = () => {
        const blob = new Blob(chunks, { type: mime.split(';')[0] || 'video/webm' });
        if (!blob.size) {
          reject(new Error('[VIP][video-export] Recorded video is empty.'));
          return;
        }
        resolve(blob);
      };
    });

    let lastPct = 12;
    let hiddenWarned = false;
    const warnIfHidden = () => {
      if (hiddenWarned || !document.hidden) return;
      hiddenWarned = true;
      const msg = 'Keep this tab visible during video export — background tabs are throttled by the browser.';
      console.warn(`[VIP][video-export] ${msg}`);
      try { opts.onWarning?.('tab-hidden', msg); } catch { /* ignore */ }
      try { onProgress(lastPct, 'background-tab-warning'); } catch { /* ignore */ }
    };
    const onVisibilityChange = () => { warnIfHidden(); };
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
      removeVisibilityListener = () => {
        try { document.removeEventListener('visibilitychange', onVisibilityChange); } catch { /* ignore */ }
      };
    }
    warnIfHidden();

    onProgress(12, 'recording');
    recorder.start(250);

    // Start audio + picture together.
    const playPromise = video.play();
    bufferSource.start(0);
    if (playPromise && typeof playPromise.then === 'function') {
      await playPromise.catch(() => {
        /* muted autoplay should succeed; ignore if not */
      });
    }

    // Progress ticker while recording in (near) real time.
    const t0 = performance.now();
    await new Promise((resolve, reject) => {
      const tick = () => {
        if (signal?.aborted) {
          try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
          try { bufferSource.stop(); } catch { /* ignore */ }
          const err = new Error('Cancelled');
          err.name = 'CancellationError';
          err.code = 'CANCELLED';
          reject(err);
          return;
        }
        const elapsed = (performance.now() - t0) / 1000;
        const pct = Math.min(96, 12 + Math.round((elapsed / exportDuration) * 84));
        lastPct = pct;
        try { onProgress(pct, 'recording'); } catch (e) { reject(e); return; }
        if (elapsed >= exportDuration - 0.02) {
          resolve();
          return;
        }
        // Prefer requestVideoFrameCallback when available for smoother progress.
        if (typeof video.requestVideoFrameCallback === 'function') {
          video.requestVideoFrameCallback(() => tick());
        } else {
          setTimeout(tick, 100);
        }
      };
      setTimeout(tick, 50);
      setTimeout(resolve, Math.ceil(exportDuration * 1000) + 400);
    });

    try { video.pause(); } catch { /* ignore */ }
    try { bufferSource.stop(); } catch { /* ignore */ }
    if (recorder.state !== 'inactive') recorder.stop();

    const blob = await recorded;
    onProgress(100, 'complete');

    const ext = extensionForVideoMime(mime);
    const filename = processedVideoFilename(sourceVideo.name, ext);
    return { blob, filename, mime: blob.type || mime };
  } finally {
    if (removeVisibilityListener) removeVisibilityListener();
    try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ }
    try { video.pause(); } catch { /* ignore */ }
    try { video.removeAttribute('src'); video.load(); } catch { /* ignore */ }
    try { video.remove(); } catch { /* ignore */ }
    try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
    if (audioCtx && ownsAudioCtx) {
      // Bounded close: a wedged context must not hang the finally path
      // (and with it the caller's WAV fallback) after a resume timeout.
      try {
        await Promise.race([
          Promise.resolve().then(() => audioCtx.close()),
          new Promise((resolve) => { setTimeout(resolve, 1000); }),
        ]);
      } catch { /* ignore */ }
    }
  }
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function waitForVideoReady(video) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('[VIP][video-export] Timed out loading source video.'));
    }, 120_000);
    const done = () => {
      if (settled) return;
      if ((video.videoWidth || 0) <= 0 && (video.readyState || 0) < 1) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(video.error?.message || 'Source video failed to load.'));
    };
    video.addEventListener('loadeddata', done, { once: true });
    video.addEventListener('loadedmetadata', done, { once: true });
    video.addEventListener('error', fail, { once: true });
    if (video.readyState >= 2) done();
  });
}

function waitForSeek(video) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    const onSeeked = () => {
      clearTimeout(timer);
      resolve();
    };
    video.addEventListener('seeked', onSeeked, { once: true });
  });
}

/** Samples copied per task by the chunked slice (~5.5 s @48 kHz). */
export const VIDEO_EXPORT_SLICE_CHUNK_SAMPLES = 262144;

function yieldToMainThread() {
  if (typeof globalThis.scheduler?.yield === 'function') return globalThis.scheduler.yield();
  return new Promise((resolve) => { setTimeout(resolve, 0); });
}

/**
 * Copy a time window of an AudioBuffer into a new buffer on the given
 * context, in chunks that yield to the main thread. The old single
 * synchronous copyToChannel of a long stereo stem blocked the tab inside
 * the 8→12% window and looked exactly like the resume() stall.
 * @param {AudioContext} ctx
 * @param {AudioBuffer} buffer
 * @param {number} startSec
 * @param {number} endSec
 * @param {{ signal?: AbortSignal|null, chunkSamples?: number,
 *   onChunk?: (fraction: number) => void }} [opts]
 * @returns {Promise<AudioBuffer>}
 */
export async function sliceAudioBufferWindowChunked(ctx, buffer, startSec, endSec, opts = {}) {
  const sr = buffer.sampleRate;
  const start = Math.max(0, Math.floor(startSec * sr));
  const end = Math.min(buffer.length, Math.ceil(endSec * sr));
  const length = Math.max(1, end - start);
  const channels = Math.min(2, buffer.numberOfChannels || 1);
  const chunkSamples = Math.max(1024, Math.floor(opts.chunkSamples) || VIDEO_EXPORT_SLICE_CHUNK_SAMPLES);
  const out = ctx.createBuffer(channels, length, sr);
  for (let offset = 0; offset < length; offset += chunkSamples) {
    if (opts.signal?.aborted) {
      const err = new Error('Cancelled');
      err.name = 'CancellationError';
      err.code = 'CANCELLED';
      throw err;
    }
    const n = Math.min(chunkSamples, length - offset);
    for (let ch = 0; ch < channels; ch++) {
      const src = buffer.getChannelData(Math.min(ch, buffer.numberOfChannels - 1));
      out.copyToChannel(src.subarray(start + offset, start + offset + n), ch, offset);
    }
    opts.onChunk?.(Math.min(1, (offset + n) / length));
    if (offset + n < length) await yieldToMainThread();
  }
  return out;
}

export default exportVideoWithProcessedAudio;
