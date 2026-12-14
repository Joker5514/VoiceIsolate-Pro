/**
 * Stems-page "stops at 6%" on phones (round 18): when decodeAudioData refuses
 * an MP4/M4A (common on Android), decode must go through the local demuxer +
 * WebCodecs reader, not straight to the real-time media-element capture that
 * crawled through the 2–12% decode band for the file's whole duration.
 */
'use strict';

const FRAMES = 3 * 48000 + 123;
const reads = [];
let readerClosed = 0;

jest.unstable_mockModule('../src/pipeline/CompressedAudioReader.js', () => ({
  readCompressedLayout: jest.fn(async () => ({ frames: FRAMES, sampleRate: 48000, channels: 2, source: 'mp4-sample-table', bitstream: {} })),
  openCompressedReader: jest.fn(async () => ({
    async read(start, count) {
      reads.push([start, count]);
      return [0, 1].map((ch) => {
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) out[i] = ((start + i) % 1000) / 1000 * (ch ? -1 : 1);
        return out;
      });
    },
    close() { readerClosed += 1; },
  })),
}));

class FakeAudioBuffer {
  constructor({ numberOfChannels, length, sampleRate }) {
    this.numberOfChannels = numberOfChannels; this.length = length; this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this._ch = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(c) { return this._ch[c]; }
  copyToChannel(src, c, offset) { this._ch[c].set(src, offset); }
}

let decodeBlobToAudioBuffer;
let disposeSharedDecodeContexts;
const originals = new Map();
function replaceGlobal(name, value) {
  if (!originals.has(name)) originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

beforeAll(async () => {
  ({ decodeBlobToAudioBuffer, disposeSharedDecodeContexts } = await import('../src/pipeline/media-decode.js'));
});

beforeEach(() => {
  reads.length = 0; readerClosed = 0;
  const context = {
    state: 'running',
    decodeAudioData: jest.fn((buf, ok, err) => {
      const e = new Error('Unable to decode audio data');
      if (err) setTimeout(() => err(e), 0);
      return Promise.reject(e);
    }),
    close: jest.fn().mockResolvedValue(undefined),
  };
  replaceGlobal('AudioContext', jest.fn(() => context));
  replaceGlobal('AudioBuffer', FakeAudioBuffer);
  replaceGlobal('AudioDecoder', class {});
  replaceGlobal('EncodedAudioChunk', class {});
  // A document exists, so the old path would start a real-time capture.
  replaceGlobal('document', {
    body: { appendChild: jest.fn() },
    createElement: jest.fn(() => { throw new Error('real-time media-element capture started'); }),
  });
});

afterEach(() => {
  disposeSharedDecodeContexts();
  for (const [name, d] of originals) { if (d) Object.defineProperty(globalThis, name, d); else delete globalThis[name]; }
  originals.clear();
});

function phoneFile(name, type) {
  const blob = new Blob([new Uint8Array(4096)], { type });
  Object.defineProperty(blob, 'name', { configurable: true, value: name });
  return blob;
}

test.each([
  ['phone video MP4', 'VID_20261213.mp4', 'video/mp4'],
  ['voice memo M4A', 'Recording.m4a', 'audio/mp4'],
])('%s: decodeAudioData refusal decodes through WebCodecs, never the real-time capture', async (_label, name, type) => {
  const progress = [];
  const out = await decodeBlobToAudioBuffer(phoneFile(name, type), { onProgress: (p) => progress.push(p) });
  expect(globalThis.document.createElement).not.toHaveBeenCalled();
  expect(out.length).toBe(FRAMES);
  expect(out.sampleRate).toBe(48000);
  expect(out.numberOfChannels).toBe(2);
  // Windows cover the file exactly, in order.
  let next = 0;
  for (const [start, count] of reads) { expect(start).toBe(next); next += count; }
  expect(next).toBe(FRAMES);
  // Every frame is where the reader put it.
  for (const i of [0, 47999, 48000, FRAMES - 1]) expect(out.getChannelData(0)[i]).toBeCloseTo((i % 1000) / 1000, 6);
  expect(out.getChannelData(1)[FRAMES - 1]).toBeCloseTo(-((FRAMES - 1) % 1000) / 1000, 6);
  expect(readerClosed).toBe(1);
  // Progress never steps back after the failed decodeAudioData attempt and reaches 99.
  for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
  expect(progress[progress.length - 1]).toBe(99);
});

test('without WebCodecs the media-element fallback still runs (no behaviour change there)', async () => {
  delete globalThis.AudioDecoder;
  await expect(decodeBlobToAudioBuffer(phoneFile('clip.mp4', 'video/mp4'), {})).rejects.toThrow(/real-time media-element capture started|Could not decode/);
  expect(globalThis.document.createElement).toHaveBeenCalled();
  expect(reads).toHaveLength(0);
});
