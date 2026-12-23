'use strict';
/**
 * ASR spike (2026-12-23): flag/manifest/fail-closed loader, vip-model-cache
 * adapter semantics, transcript export. No model bytes are hosted or
 * bundled: Tiny/Base stay pinned-not-hosted, flag default off. Synthetic
 * pinned files exercise the per-file loader without flipping the gate.
 */
const crypto = require('crypto');
const {
  ASR_MANIFEST, DEFAULT_ASR_MODEL, ASR_OPT_IN_KEY, asrEnabled, asrFileUrl,
  manifestTotalBytes, loadAsrModelFiles, loadAsrModelFileBytes,
  verifyAsrFileBytes, createAsrEngine, createMoonshineTokenizer,
  chunkSegmentsForAsr, mergeBranchTranscripts, installAsrWorker, asrCacheKey,
} = require('../src/core/AsrWorkerCore.js');
const {
  createVipModelCacheAdapter, pruneStaleAsrCache,
} = require('../src/core/AsrModelCache.js');
const {
  formatTranscriptTxt, formatTranscriptSrt, formatTranscriptJson,
  formatSrtTime, transcriptSrtFilename, APPROXIMATE_TIMES_NOTE,
} = require('../src/core/AsrTranscriptExport.js');

const sha256 = (buf) => crypto.createHash('sha256').update(Buffer.from(buf)).digest('hex');
function syntheticFile(bytes, filename = 'encoder_model_quantized.onnx') {
  const buf = Uint8Array.from(bytes).buffer;
  return { file: { role: 'encoder', filename, sizeBytes: buf.byteLength, sha256: sha256(buf) }, buf };
}
function memoryCache(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    get: async (k) => map.get(k) || null,
    put: async (k, v) => { map.set(k, v); },
    delete: async (k) => { map.delete(k); },
    keys: async () => [...map.keys()],
  };
}
const okResponse = (buf) => ({ ok: true, status: 200, arrayBuffer: async () => buf.slice(0) });

describe('flag + manifest gate (default off, not hosted)', () => {
  test('flag only enables on exact "1"', () => {
    const env = (v) => ({ localStorage: { getItem: (k) => (k === ASR_OPT_IN_KEY ? v : null) } });
    expect(ASR_OPT_IN_KEY).toBe('vip-asr-transcription');
    expect(asrEnabled(env(null))).toBe(false);
    expect(asrEnabled(env('0'))).toBe(false);
    expect(asrEnabled(env('true'))).toBe(false);
    expect(asrEnabled(env('1'))).toBe(true);
    expect(asrEnabled({})).toBe(false);
    expect(asrEnabled({ localStorage: { getItem() { throw new Error('denied'); } } })).toBe(false);
  });

  test('Tiny/Base pinned totals, hosted false, deferred entries fileless', () => {
    expect(DEFAULT_ASR_MODEL).toBe('moonshine-tiny-en');
    expect(manifestTotalBytes(ASR_MANIFEST['moonshine-tiny-en'])).toBe(50251653);
    expect(manifestTotalBytes(ASR_MANIFEST['moonshine-base-en'])).toBe(105259269);
    for (const id of ['moonshine-tiny-en', 'moonshine-base-en']) {
      const e = ASR_MANIFEST[id];
      expect(e.status).toBe('pinned-not-hosted');
      expect(e.hosted).toBe(false);
      expect(e.shipped).toBe(false);
      expect(e.license).toBe('MIT');
      for (const f of e.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const id of ['moonshine-v2-small-en', 'whisper-tiny-en', 'whisper-small-en']) {
      expect(ASR_MANIFEST[id].status).toBe('deferred');
      expect(ASR_MANIFEST[id].files).toHaveLength(0);
    }
  });

  test('same-origin URLs only; cross-origin base refused', () => {
    const f = ASR_MANIFEST['moonshine-tiny-en'].files[0];
    expect(asrFileUrl('moonshine-tiny-en', f))
      .toBe('/app/models/asr/moonshine-tiny-en/encoder_model_quantized.onnx');
    expect(() => asrFileUrl('moonshine-tiny-en', f, 'https://huggingface.co/x')).toThrow(/same-origin/);
    expect(() => asrFileUrl('moonshine-tiny-en', f, '//evil.example/x')).toThrow(/same-origin/);
  });

  test('loader gate: pinned-not-hosted throws ASR_DEFERRED with zero fetches', async () => {
    let fetches = 0;
    await expect(loadAsrModelFiles('moonshine-tiny-en', {
      fetchFn: async () => { fetches++; throw new Error('must not fetch'); },
    })).rejects.toMatchObject({ code: 'ASR_DEFERRED' });
    expect(fetches).toBe(0);
    await expect(loadAsrModelFiles('nope')).rejects.toThrow(/Unknown ASR model/);
  });

  test('engine: disabled by default, enabled-but-not-hosted unavailable, zero fetches', async () => {
    let fetches = 0;
    const fetchFn = async () => { fetches++; throw new Error('must not fetch'); };
    const off = createAsrEngine({ ort: { InferenceSession: {} }, fetchFn });
    expect((await off.init()).status).toBe('disabled');
    const on = createAsrEngine({ ort: { InferenceSession: {} }, fetchFn, enabled: true });
    const st = await on.init();
    expect(st.status).toBe('unavailable');
    expect(st.code).toBe('ASR_DEFERRED');
    expect(st.reason).toMatch(/pinned-not-hosted/);
    expect(st.totalBytes).toBe(50251653);
    const out = await on.transcribeDualBranch({ vocals: new Float32Array(16000), sampleRate: 16000 });
    expect(out).toMatchObject({ status: 'unavailable', segments: [], text: '' });
    expect(fetches).toBe(0);
  });
});

describe('per-file loader fail-closed + cache (HTD semantics)', () => {
  test('verified fetch is cached under asr:<model>:<sha256>; second load is cache-only', async () => {
    const { file, buf } = syntheticFile([1, 2, 3, 4, 5]);
    const cache = memoryCache();
    let fetches = 0;
    const fetchFn = async (url) => {
      fetches++;
      expect(url).toBe('/app/models/asr/moonshine-tiny-en/encoder_model_quantized.onnx');
      return okResponse(buf);
    };
    const first = await loadAsrModelFileBytes('moonshine-tiny-en', file, { fetchFn, cache });
    expect(first.source).toBe('network');
    expect([...new Uint8Array(first.bytes)]).toEqual([1, 2, 3, 4, 5]);
    expect(cache.map.has(asrCacheKey('moonshine-tiny-en', file))).toBe(true);
    const second = await loadAsrModelFileBytes('moonshine-tiny-en', file, {
      fetchFn: async () => { throw new Error('must not fetch'); }, cache,
    });
    expect(second.source).toBe('cache');
    expect(fetches).toBe(1);
  });

  test('corrupt cache is evicted, reported, and refetched', async () => {
    const { file, buf } = syntheticFile([9, 9, 9]);
    const key = asrCacheKey('moonshine-tiny-en', file);
    const cache = memoryCache({ [key]: Uint8Array.from([0, 0, 0]).buffer });
    const events = [];
    const out = await loadAsrModelFileBytes('moonshine-tiny-en', file, {
      fetchFn: async () => okResponse(buf), cache, onProgress: (p) => events.push(p),
    });
    expect(out.source).toBe('network');
    expect(events.some((p) => p.source === 'cache-invalid')).toBe(true);
    expect(sha256(cache.map.get(key))).toBe(file.sha256);
  });

  test('size mismatch, hash mismatch, unpinned, and missing file all fail closed', async () => {
    const { file, buf } = syntheticFile([1, 2, 3]);
    await expect(loadAsrModelFileBytes('m', file, {
      fetchFn: async () => okResponse(Uint8Array.from([1, 2]).buffer),
    })).rejects.toMatchObject({ code: 'ASR_INTEGRITY' });
    await expect(loadAsrModelFileBytes('m', file, {
      fetchFn: async () => okResponse(Uint8Array.from([3, 2, 1]).buffer),
    })).rejects.toMatchObject({ code: 'ASR_INTEGRITY' });
    await expect(verifyAsrFileBytes({ filename: 'x.onnx', sizeBytes: 3, sha256: null }, buf))
      .rejects.toMatchObject({ code: 'ASR_INTEGRITY' });
    await expect(loadAsrModelFileBytes('m', file, {
      fetchFn: async () => ({ ok: false, status: 404 }),
    })).rejects.toMatchObject({ code: 'ASR_MODEL_MISSING' });
  });

  test('streamed download exceeding the pin aborts', async () => {
    const { file } = syntheticFile([1, 2, 3]);
    const res = {
      ok: true, status: 200,
      body: {
        getReader: () => {
          let sent = false;
          return {
            read: async () => (sent
              ? { done: true }
              : ((sent = true), { done: false, value: Uint8Array.from([1, 2, 3, 4]) })),
            cancel: async () => {},
          };
        },
      },
    };
    await expect(loadAsrModelFileBytes('m', file, { fetchFn: async () => res }))
      .rejects.toMatchObject({ code: 'ASR_INTEGRITY' });
  });

  test('cache-write failure is surfaced, verified download still succeeds', async () => {
    const { file, buf } = syntheticFile([7, 7]);
    const events = [];
    const cache = {
      get: async () => null,
      put: async () => { throw new Error('quota'); },
      delete: async () => {},
    };
    const out = await loadAsrModelFileBytes('m', file, {
      fetchFn: async () => okResponse(buf), cache, onProgress: (p) => events.push(p),
    });
    expect(out.source).toBe('network');
    expect(events.some((p) => p.source === 'cache-write-failed' && /quota/.test(p.reason))).toBe(true);
  });

  test('pruneStaleAsrCache deletes only unpinned asr:* keys', async () => {
    const tiny = ASR_MANIFEST['moonshine-tiny-en'];
    const pinnedKey = asrCacheKey(tiny.id, tiny.files[0]);
    const cache = memoryCache({
      [pinnedKey]: new ArrayBuffer(1),
      [`asr:moonshine-tiny-en:${'0'.repeat(64)}`]: new ArrayBuffer(1),
      'htd_11k:abc': new ArrayBuffer(1),
    });
    const deleted = await pruneStaleAsrCache(cache, ASR_MANIFEST);
    expect(deleted).toEqual([`asr:moonshine-tiny-en:${'0'.repeat(64)}`]);
    expect(cache.map.has(pinnedKey)).toBe(true);
    expect(cache.map.has('htd_11k:abc')).toBe(true);
  });

  test('IDB adapter rejects cleanly when IndexedDB is unavailable', async () => {
    const adapter = createVipModelCacheAdapter({ indexedDB: undefined });
    await expect(adapter.get('asr:x:y')).rejects.toThrow(/IndexedDB unavailable/);
  });
});

describe('tokenizer, chunking, dual-branch merge', () => {
  test('tokenizer decode: word markers, specials and unknown ids skipped', () => {
    const tok = createMoonshineTokenizer({
      model: { vocab: { '▁hello': 3, '▁world': 4, '!': 5 } },
      added_tokens: [
        { id: 1, content: '<s>', special: true },
        { id: 2, content: '</s>', special: true },
      ],
    });
    expect(tok.decode([1, 3, 4, 5, 999, 2])).toBe('hello world!');
    expect(() => createMoonshineTokenizer({})).toThrow(/vocab missing/);
  });

  test('chunking merges short gaps and splits over-long segments', () => {
    const sr = 16000;
    const chunks = chunkSegmentsForAsr([
      { startSample: 0, endSample: 2 * sr },
      { startSample: Math.round(2.5 * sr), endSample: 4 * sr },
      { startSample: 10 * sr, endSample: 55 * sr },
    ]);
    expect(chunks[0]).toMatchObject({ startSec: 0, endSec: 4 });
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.endSec - c.startSec).toBeLessThanOrEqual(20.001);
  });

  test('merge dedupes same speech, keeps residual-only flagged, flags overlap', () => {
    const merged = mergeBranchTranscripts({
      vocals: [
        { startSec: 0, endSec: 2, text: 'hello there friend', confidence: 0.9 },
        { startSec: 10, endSec: 12, text: 'vocals line', confidence: 0.8 },
      ],
      residual: [
        { startSec: 0, endSec: 2, text: 'hello there friend', confidence: 0.4 },
        { startSec: 5, endSec: 7, text: 'whispered secret', confidence: 0.6 },
        { startSec: 10, endSec: 12, text: 'different words entirely now', confidence: 0.7 },
        { startSec: 20, endSec: 21, text: '   ', confidence: 0.9 },
      ],
    });
    expect(merged.map((s) => s.text)).toEqual([
      'hello there friend', 'whispered secret', 'vocals line', 'different words entirely now',
    ]);
    expect(merged[0].alsoHeardIn).toContain('residual');
    expect(merged[1].source).toBe('residual');
    expect(merged[2].overlap).toBe(true);
    expect(merged[3].overlap).toBe(true);
  });
});

describe('transcript export (approximate segment times)', () => {
  const segs = [
    { startSec: 65.25, endSec: 68.5, text: 'second line', source: 'residual', confidence: 0.5 },
    { startSec: 1, endSec: 3.5, text: 'first   line', source: 'vocals', confidence: 0.9 },
    { startSec: 9, endSec: 9, text: '   ' },
  ];

  test('TXT plain and timed (timed carries the approximate note)', () => {
    expect(formatTranscriptTxt(segs)).toBe('first line\nsecond line\n');
    const timed = formatTranscriptTxt(segs, { withTimes: true });
    expect(timed).toContain(APPROXIMATE_TIMES_NOTE);
    expect(timed).toContain('[00:01–00:03] first line');
    expect(timed).toContain('[01:05–01:08] second line');
    expect(formatTranscriptTxt([])).toBe('');
  });

  test('SRT cues are VAD segments; filename discloses approximate times', () => {
    expect(formatSrtTime(3661.007)).toBe('01:01:01,007');
    const srt = formatTranscriptSrt(segs);
    expect(srt).toContain('1\n00:00:01,000 --> 00:00:03,500\nfirst line');
    expect(srt).toContain('2\n00:01:05,250 --> 00:01:08,500\nsecond line');
    expect(transcriptSrtFilename('my song.srt')).toBe('my-song-approx-times.srt');
    // zero-length cue widened so players accept it
    expect(formatTranscriptSrt([{ startSec: 2, endSec: 2, text: 'x' }]))
      .toContain('00:00:02,000 --> 00:00:02,500');
  });

  test('JSON carries provenance + honesty labels, no word-timestamp claim', () => {
    const parsed = JSON.parse(formatTranscriptJson(segs, {
      modelId: 'moonshine-tiny-en', sourceRevision: 'a6da1241',
    }));
    expect(parsed).toMatchObject({
      kind: 'voiceisolate-transcript', draft: true, timesApproximate: true,
      modelId: 'moonshine-tiny-en', text: 'first line second line',
    });
    expect(parsed.timesNote).toMatch(/no word timestamps/);
    expect(parsed.confidenceNote).toMatch(/not a calibrated probability/);
    expect(parsed.segments[1]).toMatchObject({ source: 'residual', overlap: false });
  });
});

describe('worker protocol (flag off = no download)', () => {
  test('init disabled, status, cancel ack; transcribe before init errors honestly', async () => {
    const posted = [];
    let handler;
    const scope = {
      addEventListener: (type, fn) => { expect(type).toBe('message'); handler = fn; },
      postMessage: (m) => posted.push(m),
    };
    let fetches = 0;
    installAsrWorker(scope, {
      ort: { InferenceSession: {} },
      fetchFn: async () => { fetches++; throw new Error('must not fetch'); },
    });
    await handler({ data: { type: 'asr:transcribe', id: 1, vocals: new Float32Array(4).buffer, sampleRate: 16000 } });
    expect(posted.at(-1)).toMatchObject({ type: 'asr:error', id: 1 });
    await handler({ data: { type: 'asr:init', enabled: false } });
    expect(posted.at(-1)).toMatchObject({ type: 'asr:status', status: { status: 'disabled' } });
    await handler({ data: { type: 'asr:cancel', id: 2 } });
    expect(posted.at(-1)).toMatchObject({ type: 'asr:cancelled', id: 2 });
    await handler({ data: { type: 'asr:init', enabled: true } });
    expect(posted.at(-1).status).toMatchObject({ status: 'unavailable', code: 'ASR_DEFERRED' });
    expect(fetches).toBe(0);
  });
});
