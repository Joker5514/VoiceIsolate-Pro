/**
 * VoiceIsolate Pro — per-file speaker detection state (Layer 3: Pipeline).
 *
 * Runs speaker detection once per Process on the clean stem and holds the
 * labeled result. Each run() or reset() supersedes earlier runs, so a result
 * that resolves after the file changed is discarded instead of overwriting
 * the current file's state.
 */
'use strict';

const defaultDetect = async (clean, sampleRate, opts) => {
  const { detectSpeakers } = await import('./SpeakerDetection.js');
  return detectSpeakers(clean, sampleRate, opts);
};

function fingerprint(channel, sampleRate) {
  if (!channel?.length) return null;
  let h = channel.length ^ sampleRate;
  const step = Math.max(1, Math.floor(channel.length / 1024));
  for (let i = 0; i < channel.length; i += step) h = ((h * 31) ^ (channel[i] * 1e6 | 0)) >>> 0;
  return `${channel.length}:${sampleRate}:${h}`;
}

export class SpeakerDetectionSession {
  /**
   * @param {{ detect?: Function, onChange?: (session: SpeakerDetectionSession) => void }} [opts]
   */
  constructor({ detect = defaultDetect, onChange = null } = {}) {
    this._detect = detect;
    this._onChange = onChange;
    this._seq = 0;
    this._cache = null;
    this._clear(null);
  }

  _clear(state) {
    /** @type {null|'running'|'done'|'error'} */
    this.state = state;
    this.segments = [];
    this.speakers = [];
    this.method = null;
    this.error = null;
  }

  _emit() {
    try { this._onChange?.(this); } catch (err) {
      console.warn('[VIP][SpeakerDetectionSession] onChange failed:', err);
    }
  }

  /** Abort the in-flight detector so a superseded run stops burning CPU. */
  _abortInFlight() {
    try { this._abort?.abort(); } catch { /* already aborted */ }
    this._abort = null;
  }

  /** Drop results and invalidate any in-flight run (file changed or cleared). */
  reset() {
    this._cache = null;
    this._seq++;
    this._abortInFlight();
    this._clear(null);
    this._emit();
  }

  /**
   * Detect and label speakers on a mono clean-stem channel.
   * @param {Float32Array} channel
   * @param {number} sampleRate
   * @returns {Promise<boolean>} true when this run's result was applied
   */
  async run(channel, sampleRate) {
    const onnxOptIn = globalThis.VIP_ONNX_DIARIZATION === true ||
      (typeof localStorage !== 'undefined' && localStorage.getItem('vip-onnx-diarization') === '1');
    const fp = fingerprint(channel, sampleRate);
    const key = fp ? `${fp}:${onnxOptIn ? 'onnx' : 'kmeans'}` : null;
    if (key && this._cache?.key === key) {
      this._seq++;
      this._abortInFlight();
      this.segments = this._cache.segments; this.speakers = this._cache.speakers;
      this.method = this._cache.method; this.state = 'done'; this.error = null;
      this._emit();
      return true;
    }
    const seq = ++this._seq;
    this._abortInFlight();
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    this._abort = abort;
    this._clear('running');
    this._emit();
    try {
      if (!channel?.length) throw new Error('no clean stem');
      const { segments, speakers, method } = await this._detect([channel], sampleRate, { signal: abort?.signal });
      if (seq !== this._seq) return false;
      this.segments = segments || [];
      this.speakers = speakers || [];
      this.method = method || null;
      this.state = 'done';
      if (key) this._cache = { key, segments: this.segments, speakers: this.speakers, method: this.method };
    } catch (err) {
      if (seq !== this._seq) return false;
      this.state = 'error';
      this.error = err;
      console.warn('[VIP][SpeakerDetectionSession] speaker detection failed:', err?.message || err);
    }
    if (this._abort === abort) this._abort = null;
    this._emit();
    return this.state === 'done';
  }
}

export default SpeakerDetectionSession;
