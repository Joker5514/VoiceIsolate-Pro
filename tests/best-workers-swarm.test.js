'use strict';
/** Best-workers swarm 2026-12-22: ina gate, GTCRN, HTD core, VAD/ASR, manifest pins. */
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const { aggregatePosteriors, decideGate } = require('../src/core/InaSegmenter.js');
const { stft, istft, GTCRN } = require('../src/core/GtcrnEnhancer.js');
const { chunkPlan, HTD11K_CORE } = require('../src/core/Htd11kWorkerCore.js');
const { assertSameOriginModelUrl } = require('../src/core/Htd11kModelLoader.js');
const { probsToSegments, mergeSegments } = require('../src/core/SileroVadTrim.js');
const { ASR_MANIFEST, manifestTotalBytes, mergeBranchTranscripts } = require('../src/core/AsrWorkerCore.js');
const { MODEL_MANIFEST } = require('../src/core/ModelManifest.js');

test('ina gate: music allow, speech/noise veto, silence abstain', () => {
  const post = (cls, n) => { const p = new Float32Array(n * 3).fill(0.05);
    const idx = { speech: 0, music: 1, noise: 2 }[cls];
    for (let i = 0; i < n; i++) p[i * 3 + idx] = 0.9; return p; };
  const energy = new Uint8Array(100).fill(1);
  expect(decideGate(aggregatePosteriors(post('music', 100), energy)).htdGate).toBe('allow');
  expect(decideGate(aggregatePosteriors(post('speech', 100), energy)).htdGate).toBe('veto');
  expect(decideGate(aggregatePosteriors(post('music', 100), new Uint8Array(100))).htdGate).toBe('abstain');
});
test('gtcrn STFT round-trip', () => {
  const x = Float32Array.from({ length: 16000 }, (_, i) => 0.2 * Math.sin(i / 7));
  const s = stft(x); const y = istft(s.re, s.im, s.frames, x.length);
  let max = 0; for (let i = 1000; i < 15000; i++) max = Math.max(max, Math.abs(y[i] - x[i]));
  expect(max).toBeLessThan(1e-4); expect(GTCRN.sampleRate).toBe(16000);
});
test('htd chunk plan + same-origin guard', () => {
  expect(chunkPlan(HTD11K_CORE.chunkSamples * 2 + 10)).toHaveLength(3);
  expect(() => assertSameOriginModelUrl('https://huggingface.co/x.onnx')).toThrow();
  expect(assertSameOriginModelUrl('/app/models/htd_11k_fp16.onnx')).toBeTruthy();
});
test('vad segments + asr dual-branch merge keeps residual-only flagged', () => {
  const probs = new Float32Array(100); probs.fill(0.9, 10, 40);
  expect(probsToSegments(probs).length).toBeGreaterThan(0);
  expect(mergeSegments([{ startSample: 0, endSample: 1000 }, { startSample: 1200, endSample: 2000 }], 500, 10000)).toHaveLength(1);
  const merged = mergeBranchTranscripts({
    vocals: [{ startSec: 0, endSec: 2, text: 'hello there' }],
    residual: [{ startSec: 3, endSec: 5, text: 'whispered secret' }],
  });
  expect(merged.some((s) => /whispered/.test(s.text))).toBe(true);
  expect(manifestTotalBytes(ASR_MANIFEST['moonshine-tiny-en'])).toBeGreaterThan(40e6);
});
test('manifest pins match vendored ina/gtcrn/htd bytes; HTD shipped lazy-optin', () => {
  for (const id of ['ina_smn', 'gtcrn', 'htd_11k']) {
    const e = MODEL_MANIFEST[id];
    const file = path.join(__dirname, '..', 'public', e.url);
    const bytes = fs.readFileSync(file);
    expect(bytes.length).toBe(e.sizeBytes);
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(e.sha256);
    expect(e.shipped).toBe(true);
  }
  expect(MODEL_MANIFEST.htd_11k.optional).toBe(true);
  expect(MODEL_MANIFEST.htd_11k.delivery).toBe('lazy-optin');
  expect(MODEL_MANIFEST.htd_11k.sha256).toMatch(/^[0-9a-f]{64}$/);
});
