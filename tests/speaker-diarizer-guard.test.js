'use strict';

/**
 * Cooperative abort/budget guard for the ONNX diarizer.
 *
 * The original crash: two passes shared ORT sessions, the second run()
 * threw "Session already started", then an ORT internal null read. Passes
 * are serialised in SpeakerDetection, but a superseded or over-budget pass
 * must also stop promptly WITHOUT being abandoned mid-run() — a
 * Promise.race timeout would release the queue while run() is still in
 * flight and recreate the shared-session crash. The guard is therefore
 * checked between VAD chunks / segmentation windows / embeddings.
 */

const { SpeakerDiarizer, createDiarizeGuard } = require('../public/app/speaker-diarizer.js');

function fakeOrt() {
  return {
    Tensor: class Tensor {
      constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
    },
  };
}

function vadSession(onRun) {
  return {
    inputNames: ['input', 'state', 'sr'],
    outputNames: ['output', 'stateN'],
    run: jest.fn(async () => {
      if (onRun) onRun();
      return {
        output: { data: new Float32Array([0.9]) },
        stateN: { data: new Float32Array(2 * 128) },
      };
    }),
  };
}

const dummy = { inputNames: ['x'], outputNames: ['y'], run: jest.fn(async () => ({ y: { data: new Float32Array(7), dims: [1, 1, 7] } })) };

beforeEach(() => { globalThis.ort = fakeOrt(); });
afterEach(() => { delete globalThis.ort; });

describe('createDiarizeGuard', () => {
  test('aborted signal throws AbortError', () => {
    const ac = new AbortController();
    const guard = createDiarizeGuard({ signal: ac.signal });
    guard.check();
    ac.abort();
    expect(() => guard.check()).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });

  test('exceeded budget throws onnx-diarization-timeout', async () => {
    const guard = createDiarizeGuard({ budgetMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    expect(() => guard.check()).toThrow(expect.objectContaining({ code: 'onnx-diarization-timeout' }));
  });

  test('no signal and no budget never throws', () => {
    expect(() => createDiarizeGuard().check()).not.toThrow();
  });
});

describe('SpeakerDiarizer guard integration', () => {
  test('abort during VAD stops between chunks, not after the whole file', async () => {
    const ac = new AbortController();
    let runs = 0;
    const vad = vadSession(() => { runs += 1; if (runs === 10) ac.abort(); });
    const diarizer = new SpeakerDiarizer(dummy, dummy, vad, 16000);
    // 10 s of PCM = 313 VAD chunks; abort must land far before the end.
    const pcm = new Float32Array(16000 * 10);
    await expect(diarizer._runVAD(pcm, createDiarizeGuard({ signal: ac.signal })))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(runs).toBeLessThan(313);
  });

  test('budget during VAD throws the timeout code for k-means fallback', async () => {
    const vad = vadSession();
    const diarizer = new SpeakerDiarizer(dummy, dummy, vad, 16000);
    const pcm = new Float32Array(16000 * 10);
    await expect(diarizer._runVAD(pcm, createDiarizeGuard({ budgetMs: -1 })))
      .rejects.toMatchObject({ code: 'onnx-diarization-timeout' });
  });

  test('diarize() with a pre-aborted signal never touches a session', async () => {
    const vad = vadSession();
    const diarizer = new SpeakerDiarizer(dummy, dummy, vad, 16000);
    const ac = new AbortController();
    ac.abort();
    const x = new Float32Array(16000);
    const buf = {
      sampleRate: 16000, numberOfChannels: 1, length: x.length,
      duration: 1, getChannelData: () => x,
    };
    await expect(diarizer.diarize(buf, { signal: ac.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(vad.run).not.toHaveBeenCalled();
  });
});

describe('SpeakerDetection opt-in and #1029 guard invariants', () => {
  const fs = require('fs');
  const path = require('path');

  test('ONNX diarizer remains opt-in (default OFF) until a real device pass succeeds', async () => {
    const prevFlag = globalThis.VIP_ONNX_DIARIZATION;
    const prevStorage = globalThis.localStorage;
    try {
      delete globalThis.VIP_ONNX_DIARIZATION;
      delete globalThis.localStorage;
      const { onnxDiarizationEnabled } = await import('../src/pipeline/SpeakerDetection.js');
      expect(onnxDiarizationEnabled()).toBe(false);
      globalThis.VIP_ONNX_DIARIZATION = true;
      expect(onnxDiarizationEnabled()).toBe(true);
    } finally {
      if (prevFlag === undefined) delete globalThis.VIP_ONNX_DIARIZATION;
      else globalThis.VIP_ONNX_DIARIZATION = prevFlag;
      if (prevStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = prevStorage;
    }
  });

  test('SpeakerDetection keeps 90s cooperative budget and poisoned-session invalidation', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'pipeline', 'SpeakerDetection.js'),
      'utf8',
    );
    expect(src).toMatch(/const\s+ONNX_BUDGET_MS\s*=\s*90000\s*;/);
    expect(src).toContain('diarizer.diarize(buf, { signal, budgetMs: ONNX_BUDGET_MS })');
    expect(src).toContain("err?.name !== 'AbortError' && err?.code !== 'onnx-diarization-timeout'");
    expect(src).toContain('invalidateOnnxSessions()');
  });
});
