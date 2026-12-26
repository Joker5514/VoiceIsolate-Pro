/**
 * VoiceIsolate Pro — Universal Source Matrix Worker (Layer 2)
 *
 * Runs classical separateUniversal off the main thread so Analyze/Process
 * never freeze the Engineer UI. Message protocol:
 *   { type: 'separate', requestId, samples: Float32Array, sampleRate, config? }
 *   → { type: 'heartbeat'|'progress', requestId, percent, stage }
 *   → { type: 'result', requestId, result }  (stems transferred)
 *   → { type: 'error', requestId, message }
 *
 * Live-Mix contract: this worker is NEVER invoked from slider/mute/solo.
 */
'use strict';

import { separateUniversalChunked, planUsmSeparation } from '../core/UniversalSourceMatrix.js';

self.onmessage = (event) => {
  const msg = event.data || {};
  if (msg.type !== 'separate') return;
  const requestId = msg.requestId;
  let heartbeat = null;
  const clearHeartbeat = () => {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };
  try {
    const post = (type, extra = {}) => {
      self.postMessage({ type, requestId, ...extra });
    };
    post('progress', { percent: 5, stage: 'prepare' });
    // Heartbeat while classical NMF runs (sync) so host can show "not stuck".
    let tick = 8;
    heartbeat = setInterval(() => {
      tick = Math.min(88, tick + 4);
      post('heartbeat', { percent: tick, stage: 'nmf' });
    }, 400);

    let samples = msg.samples;
    if (!(samples instanceof Float32Array)) {
      samples = new Float32Array(samples || []);
    }
    if (!samples.length) {
      throw new Error('No samples for USM separation');
    }
    const sampleRate = msg.sampleRate || 48000;
    const config = msg.config || { mode: 'auto', numSources: 6 };

    post('progress', { percent: 15, stage: 'stft-nmf' });
    // Chunked: inputs past the single-pass memory budget (~124 s @48 kHz)
    // window automatically with per-chunk progress instead of refusing.
    // The preflight plan is reported so hosts can show the split.
    const plan = planUsmSeparation(samples.length, sampleRate, config);
    if (plan.needsChunking) {
      post('progress', {
        percent: 16,
        stage: 'usm-chunked',
        chunks: plan.chunks.length,
        chunkSec: Math.round(plan.chunkSamples / sampleRate),
        durationSec: Math.round(plan.durationSec),
      });
    }
    const result = separateUniversalChunked(samples, sampleRate, config, {
      onProgress: (fraction, chunk, chunks) => {
        post('progress', {
          percent: 15 + Math.round(fraction * 75),
          stage: chunks > 1 ? `usm-chunk-${chunk}-of-${chunks}` : 'stft-nmf',
          chunk,
          chunks,
        });
      },
    });
    clearHeartbeat();
    post('progress', { percent: 95, stage: 'pack' });

    // Transfer PCM + masks to avoid structured-clone cost on large stems.
    const transfer = [];
    const sources = (result.sources || []).map((s) => {
      const pcm = s.pcm instanceof Float32Array ? s.pcm : new Float32Array(s.pcm || []);
      const mask = s.mask instanceof Float32Array ? s.mask : null;
      if (pcm.buffer) transfer.push(pcm.buffer);
      if (mask?.buffer) transfer.push(mask.buffer);
      return {
        id: s.id,
        label: s.label,
        pcm,
        mask,
        confidence: s.confidence,
        quality: s.quality,
        method: s.method,
      };
    });

    self.postMessage(
      {
        type: 'result',
        requestId,
        result: {
          sources,
          shape: result.shape,
          method: result.method,
          chunked: Boolean(result.chunked),
          chunks: result.chunks || 1,
          // stft dropped — large; stems already rendered
        },
      },
      transfer,
    );
  } catch (err) {
    self.postMessage({
      type: 'error',
      requestId,
      message: err && err.message ? err.message : String(err),
    });
  } finally {
    // Always clear heartbeat for success, failure, and unexpected throws.
    clearHeartbeat();
  }
};
