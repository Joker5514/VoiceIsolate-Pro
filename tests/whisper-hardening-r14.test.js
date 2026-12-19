'use strict';
const fs = require('fs');
const path = require('path');
function loadHunter() {
  let src = fs.readFileSync(path.join(__dirname, '../public/app/whisper-hunter.js'), 'utf8');
  src = src.replace(/^export /gm, '');
  const fn = new Function('window', 'globalThis', `${src}\nreturn { WhisperHunterAI, mapWhisperUi, chunkedMaskInference, buildHeuristicMask };`);
  return fn({}, {});
}
const { WhisperHunterAI, buildHeuristicMask, chunkedMaskInference, mapWhisperUi } = loadHunter();
let whisperFrameConfidence; let detectWhisperRegions; let whisperProcessingPolicy;
beforeAll(async () => {
  const m = await import('../src/core/WhisperLogic.js');
  ({ whisperFrameConfidence, detectWhisperRegions, whisperProcessingPolicy } = m);
});

describe('whisper hardening', () => {
  test('mapWhisperUi survives NaN/Infinity', () => {
    expect(Number.isFinite(mapWhisperUi(NaN))).toBe(true);
    expect(mapWhisperUi(Infinity)).toBeGreaterThan(0.9);
    expect(mapWhisperUi(-Infinity)).toBeLessThan(0.1);
  });

  test('heuristic mask sanitizes env and size', () => {
    const m = buildHeuristicMask({ speechPresence: NaN, musicRatio: Infinity }, NaN);
    expect(m.length).toBe(2049);
    expect(m.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(true);
    expect(buildHeuristicMask(null, -5).length).toBe(1);
  });

  test('constructor normalizes non-power-of-two FFT and bad sample rate', () => {
    const h = new WhisperHunterAI(3000, NaN);
    expect(h.fftSize).toBe(4096);
    expect(h.sampleRate).toBe(48000);
    expect(h.halfBins).toBe(2049);
  });

  test('processFrame with NaN params/samples never emits NaN', () => {
    const h = new WhisperHunterAI(1024, 48000);
    const re = new Float32Array(h.halfBins).fill(0.01);
    const im = new Float32Array(h.halfBins).fill(0.01);
    re[10] = NaN; im[20] = Infinity;
    h.processFrame(re, im, { clarity: NaN, sensitivity: Infinity, threshold: 'x', harmonic: NaN });
    expect([...re, ...im].every(Number.isFinite)).toBe(true);
    expect(h.processFrame(null, null)).toBe(0);
    expect(h.processFrame(new Float32Array(4), new Float32Array(4))).toBe(0);
  });

  test('seedNoiseFromAudio ignores NaN energy', () => {
    const h = new WhisperHunterAI(1024, 48000);
    const data = new Float32Array(48000).fill(NaN);
    h.seedNoiseFromAudio(data, 48000);
    expect(Number.isFinite(h.noiseFloor)).toBe(true);
  });

  test('chunked inference sanitizes malformed worker mask', async () => {
    const listeners = {};
    const worker = {
      addEventListener: (t, fn) => { listeners[t] = fn; },
      removeEventListener: () => {},
      postMessage: (msg) => {
        const bad = new Float32Array([NaN, Infinity, 5, -2]);
        listeners.message({ data: { type: 'mask', id: msg.id, mask: bad } });
      },
    };
    const buf = { sampleRate: 48000, getChannelData: () => new Float32Array(8192).fill(0.01) };
    const masks = await chunkedMaskInference(buf, worker, { fftSize: 1024, maxChunks: 1 });
    expect(masks.length).toBe(513);
    expect(masks.every((v) => v >= 0 && v <= 1)).toBe(true);
  });

  test('chunked inference synchronous worker reply does not throw (timer race)', async () => {
    const listeners = {};
    const worker = {
      addEventListener: (t, fn) => { listeners[t] = fn; },
      removeEventListener: () => {},
      postMessage: (msg) => listeners.message({ data: { type: 'error', id: msg.id } }),
    };
    const buf = { sampleRate: 48000, getChannelData: () => new Float32Array(8192).fill(0.01) };
    const masks = await chunkedMaskInference(buf, worker, { fftSize: 1024, maxChunks: 1 });
    expect(masks.length).toBe(513);
    expect(masks.every((v) => v > 0 && v <= 1)).toBe(true);
  });

  test('WhisperLogic null/NaN safety', () => {
    expect(whisperFrameConfidence(null)).toBe(0);
    expect(whisperFrameConfidence({ rms: NaN, speechRatio: NaN })).toBe(0);
    expect(detectWhisperRegions(null).whisperRegions).toEqual([]);
    const policy = whisperProcessingPolicy(
      { whisperRegions: [{ confidence: Infinity }], difficultSpeechRegions: null },
      null,
    );
    expect(policy.confidence).toBeLessThanOrEqual(1);
    expect(policy.whisperLiftDb).toBeLessThanOrEqual(22);
  });
});
