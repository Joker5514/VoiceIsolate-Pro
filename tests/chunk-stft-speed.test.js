'use strict';

// Speed lane 4 (chunk/STFT): every optimization here must be bit-identical
// to the per-sample code it replaced. These tests pin that equivalence.

let chunked;
let stft;

beforeAll(async () => {
  chunked = await import('../src/pipeline/ChunkedExtraction.js');
  stft = await import('../src/core/stft-math.js');
});

function expectBitIdentical(actual, expected) {
  expect(actual.length).toBe(expected.length);
  for (let c = 0; c < actual.length; c++) {
    expect(actual[c].length).toBe(expected[c].length);
    for (let i = 0; i < actual[c].length; i++) {
      if (!Object.is(actual[c][i], expected[c][i])) {
        throw new Error(`channel ${c} sample ${i}: ${actual[c][i]} !== ${expected[c][i]}`);
      }
    }
  }
}

describe('decodeInterleavedPcm fast paths', () => {
  const frames = 5000;

  test('int16 stereo matches DataView reference, incl. extremes', () => {
    const src = new Int16Array(frames * 2);
    for (let i = 0; i < src.length; i++) src[i] = ((i * 2654435761) % 65536) - 32768;
    src[0] = -32768; src[1] = 32767; src[2] = 0;
    const out = chunked.decodeInterleavedPcm(
      new DataView(src.buffer), frames, { channels: 2, blockAlign: 4, format: 1, bitDepth: 16 });
    const expected = [new Float32Array(frames), new Float32Array(frames)];
    for (let i = 0; i < frames; i++) {
      expected[0][i] = src[i * 2] / 32768;
      expected[1][i] = src[i * 2 + 1] / 32768;
    }
    expectBitIdentical(out, expected);
  });

  test('int16 mono and float32 stereo/mono match reference', () => {
    const mono = new Int16Array(frames);
    for (let i = 0; i < frames; i++) mono[i] = Math.sin(i * 0.01) * 32767;
    const outMono = chunked.decodeInterleavedPcm(
      new DataView(mono.buffer), frames, { channels: 1, blockAlign: 2, format: 1, bitDepth: 16 });
    expectBitIdentical(outMono, [Float32Array.from(mono, (v) => v / 32768)]);

    const f = new Float32Array(frames * 2);
    for (let i = 0; i < f.length; i++) f[i] = Math.sin(i * 0.003) * 0.9;
    const outF = chunked.decodeInterleavedPcm(
      new DataView(f.buffer), frames, { channels: 2, blockAlign: 8, format: 3, bitDepth: 32 });
    const expectedF = [new Float32Array(frames), new Float32Array(frames)];
    for (let i = 0; i < frames; i++) { expectedF[0][i] = f[i * 2]; expectedF[1][i] = f[i * 2 + 1]; }
    expectBitIdentical(outF, expectedF);
  });

  test('int32 matches reference; unaligned view falls back correctly', () => {
    const src = new Int32Array(frames);
    for (let i = 0; i < frames; i++) src[i] = Math.sin(i * 0.01) * 2147483647;
    const out = chunked.decodeInterleavedPcm(
      new DataView(src.buffer), frames, { channels: 1, blockAlign: 4, format: 1, bitDepth: 32 });
    expectBitIdentical(out, [Float32Array.from(src, (v) => v / 2147483648)]);

    // Odd byteOffset cannot take the typed-array view; DataView path must
    // still produce the same samples.
    const padded = new Uint8Array(frames * 2 + 1);
    padded.set(new Uint8Array(src.buffer.slice(0, frames * 2)), 1);
    const view = new DataView(padded.buffer, 1, frames * 2);
    const outUnaligned = chunked.decodeInterleavedPcm(
      view, frames, { channels: 1, blockAlign: 2, format: 1, bitDepth: 16 });
    const ref = new DataView(padded.buffer, 1, frames * 2);
    const expected = [new Float32Array(frames)];
    for (let i = 0; i < frames; i++) expected[0][i] = ref.getInt16(i * 2, true) / 32768;
    expectBitIdentical(outUnaligned, expected);
  });

  test('unsupported container still throws CHUNK_CODEC', () => {
    const buf = new ArrayBuffer(frames * 2);
    expect(() => chunked.decodeInterleavedPcm(
      new DataView(buf), frames, { channels: 1, blockAlign: 2, format: 6, bitDepth: 8 }))
      .toThrow(/cannot be read in windows/);
  });
});

describe('stitchEmit bulk copy', () => {
  test('matches per-sample crossfade reference', () => {
    for (const [n, fade, isLast] of [[10000, 1000, false], [10000, 1000, true], [500, 1000, false], [100, 1, false], [100, 0, true]]) {
      const core = [0, 1].map((c) => Float32Array.from({ length: n }, (_, i) => Math.sin(i * 0.01 + c)));
      const tail = [0, 1].map((c) => Float32Array.from({ length: fade }, (_, i) => Math.cos(i * 0.01 + c)));
      const { samples, emitted, tail: held } = chunked.stitchEmit(core, fade ? tail : null, fade, isLast);
      const overlap = fade ? Math.min(fade, n, fade) : 0;
      const hold = isLast ? 0 : Math.min(fade, Math.max(0, n - overlap));
      expect(emitted).toBe(n - hold);
      const expected = core.map((src, c) => {
        const dst = new Float32Array(n - hold);
        for (let i = 0; i < dst.length; i++) {
          if (i < overlap) {
            const t = overlap <= 1 ? 1 : i / (overlap - 1);
            dst[i] = tail[c][i] * (1 - t) + src[i] * t;
          } else dst[i] = src[i];
        }
        return dst;
      });
      expectBitIdentical(samples, expected);
      if (hold > 0) expectBitIdentical(held, core.map((ch) => ch.slice(n - hold)));
      else expect(held).toBeNull();
    }
  });
});

describe('periodicHannSq cache', () => {
  test('cached table is identical and equals w*w', () => {
    const a = stft.periodicHannSq(4096);
    const b = stft.periodicHannSq(4096);
    expect(b).toBe(a);
    const w = stft.periodicHann(4096);
    for (let i = 0; i < 4096; i++) expect(a[i]).toBe(Math.fround(w[i] * w[i]));
    expect(stft.periodicHannSq(2048)).not.toBe(a);
  });
});

describe('file sink skips noise work', () => {
  function tone(start, count, channels) {
    return Array.from({ length: channels }, (_, c) => {
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = Math.sin((start + i + c * 17) * 0.01) * 0.5;
      return out;
    });
  }
  const total = 30000;
  const plan = {
    chunk: { viable: true, coreFrames: 8192, contextFrames: 1024, fadeFrames: 512, strideFrames: 7680, modelId: 'bsrnn_vocals', peakBytes: 1024 },
    totalFrames: total, outputChannels: 2, canonicalBytes: total * 8,
    budgetBytes: 64 * 1024 * 1024, duration: total / 48000, sampleRate: 48000,
  };
  // Halving process; also scribbles over its input like a detaching worker.
  const processWindow = async (input) => {
    const out = input.map((ch) => Float32Array.from(ch, (v) => v * 0.5));
    input.forEach((ch) => ch.fill(999));
    return out;
  };

  test('file-sink clean equals memory-sink clean; noise is null', async () => {
    const memory = await chunked.runChunkedExtraction(null, plan, {
      sink: 'memory', readWindow: (s, n) => tone(s, n, 2), processWindow,
    });
    const file = await chunked.runChunkedExtraction(null, plan, {
      sink: 'file', readWindow: (s, n) => tone(s, n, 2), processWindow,
    });
    expect(file.noise).toBeNull();
    expect(file.frames).toBe(total);
    // Decode the float32 WAV blob payload and compare bit-for-bit.
    const budget = await import('../src/core/IngestionBudget.js');
    const bytes = Buffer.from(await file.file.arrayBuffer());
    const meta = budget.parseWavMetadata(bytes);
    const data = bytes.subarray(meta.dataOffset, meta.dataOffset + meta.dataBytes);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const planar = chunked.decodeInterleavedPcm(view, file.frames, meta);
    expectBitIdentical(planar, memory.clean);
    // Memory sink still derives noise = source - clean.
    const src = tone(0, total, 2);
    for (let c = 0; c < 2; c++) {
      for (let i = 0; i < total; i += 997) {
        expect(memory.noise[c][i]).toBeCloseTo(src[c][i] - memory.clean[c][i], 6);
      }
    }
  });
});
