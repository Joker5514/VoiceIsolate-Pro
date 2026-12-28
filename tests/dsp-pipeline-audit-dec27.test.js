/**
 * Dec 27 DSP / Pipeline Audit & Fix Regression Pack.
 *
 * Covers:
 *  1. EngineerSpectralControls narrowband lock fix (quiet/low-freq intro must
 *     not permanently lock out wideband processing).
 *  2. GTCRN per-bin attenuation floor (attenLimDb) + smooth Hermite retention
 *     blend (computeCascadeBlendWeight) + explicit Tensor.dispose() in _runPacked.
 *  3. MLWorker withTimeout sandbox safety, IDB/fetch timeout bounds, and
 *     explicit Tensor.dispose() in spectral-mask inference.
 *  4. StemSeparation worker recycle on clean user cancel and post-long-job
 *     (>= LONG_JOB_RECYCLE_SEC = 120 s), preserving short-job reuse.
 *  5. video-export OfflineAudioContext audio prep + document.hidden warning.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let Gtcrn;
let Stats;
let PresetCal;
let VideoExport;

beforeAll(async () => {
  Gtcrn = await import('../src/core/GtcrnEnhancer.js');
  Stats = await import('../src/core/SessionStats.js');
  PresetCal = await import('../src/core/PresetCalibration.js');
  VideoExport = await import('../src/pipeline/video-export.js');
});

describe('1. EngineerSpectralControls narrowband lock fix', () => {
  function makeProcessor() {
    const src = fs.readFileSync(
      path.join(__dirname, '../src/workers/EngineerSpectralControls.js'), 'utf8',
    );
    const sb = { self: {}, Math, Float32Array, Float64Array, Uint32Array, Object, Number, Array, console };
    vm.createContext(sb);
    vm.runInContext(src, sb);
    const cfg = PresetCal.buildStandardProcessingConfig();
    return sb.self.createEngineerFrameProcessor(cfg, {
      bins: 2049, fftSize: 4096, hop: 1024, sampleRate: 48000,
    });
  }

  test('wideband energy after a 25-frame low-freq intro clears narrowband lock', () => {
    const proc = makeProcessor();
    const re = new Float32Array(4096);
    const im = new Float32Array(4096);
    const srcMag = new Float32Array(2049);
    const binHz = 48000 / 4096;
    for (let f = 0; f < 60; f++) {
      re.fill(0); im.fill(0); srcMag.fill(0);
      for (let k = 1; k < 2049; k++) {
        const hz = k * binHz;
        if (hz >= 300 && hz <= 1500) { re[k] = 5; srcMag[k] = 5; }
        if (f >= 25 && hz >= 4000 && hz <= 12000) { re[k] = 3; srcMag[k] = 3; }
      }
      proc.applyFrame(re, im, srcMag, 0, false);
    }
    expect(proc.getGuardDiagnostics().narrowband).toBe(0);
  });

  test('true narrowband (<4 kHz) source still detects narrowband at frame 20', () => {
    const proc = makeProcessor();
    const re = new Float32Array(4096);
    const im = new Float32Array(4096);
    const srcMag = new Float32Array(2049);
    const binHz = 48000 / 4096;
    for (let f = 0; f < 25; f++) {
      re.fill(0); im.fill(0); srcMag.fill(0);
      for (let k = 1; k < 2049; k++) {
        const hz = k * binHz;
        if (hz >= 300 && hz <= 3400) { re[k] = 5; srcMag[k] = 5; }
      }
      proc.applyFrame(re, im, srcMag, 0, false);
    }
    expect(proc.getGuardDiagnostics().narrowband).toBe(1);
  });
});

describe('2. GTCRN per-bin attenuation floor, smooth retention blend & Tensor.dispose()', () => {
  test('computeCascadeBlendWeight is C1-smooth and monotonic with no binary cliff', () => {
    expect(Gtcrn.computeCascadeBlendWeight(0)).toBe(0);
    expect(Gtcrn.computeCascadeBlendWeight(55)).toBe(0);
    expect(Gtcrn.computeCascadeBlendWeight(70)).toBeCloseTo(0.5, 5);
    expect(Gtcrn.computeCascadeBlendWeight(85)).toBe(1);
    expect(Gtcrn.computeCascadeBlendWeight(100)).toBe(1);
    // Smoothness around the old 70% cliff: 69.5% vs 70.5% differ by < 0.06, not 1.0.
    const lo = Gtcrn.computeCascadeBlendWeight(69.5);
    const hi = Gtcrn.computeCascadeBlendWeight(70.5);
    expect(hi).toBeGreaterThan(lo);
    expect(hi - lo).toBeLessThan(0.06);
  });

  test('attenLimDb floors over-suppressed bins and improves -41 dBFS faint-speech retention', async () => {
    const SR = 16000;
    const n = SR * 2;
    const targetAmp = Math.pow(10, -41 / 20);
    const clean = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const inBurst = (t % 0.8) > 0.1 && (t % 0.8) < 0.65;
      const isFaint = t >= 1.0;
      const env = inBurst ? (isFaint ? 0.25 : 1.0) : 0;
      clean[i] = env * targetAmp * 1.4 * (
        0.5 * Math.sin(2 * Math.PI * 440 * t)
        + 0.35 * Math.sin(2 * Math.PI * 1200 * t)
        + 0.25 * Math.sin(2 * Math.PI * 2500 * t)
      );
    }
    let disposedCount = 0;
    const mockOrt = {
      Tensor: class {
        constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
        dispose() { disposedCount++; }
      },
    };
    let frameNum = 0;
    const harshSession = {
      async run(feeds) {
        const inp = feeds.mix.data;
        const out = new Float32Array(inp.length);
        // Crush faint second-half frames (t >= 1.0 s -> frame >= 62) to 0.005 (-46 dB),
        // keep loud first-half frames at 0.9.
        const g = (frameNum++ % 126) >= 62 ? 0.005 : 0.9;
        for (let i = 0; i < inp.length; i++) out[i] = inp[i] * g;
        return {
          enh: new mockOrt.Tensor('float32', out, [1, 257, 1, 2]),
          conv_cache_out: new mockOrt.Tensor('float32', new Float32Array(feeds.conv_cache.data.length), [2, 1, 16, 16, 33]),
          tra_cache_out: new mockOrt.Tensor('float32', new Float32Array(feeds.tra_cache.data.length), [2, 3, 1, 1, 16]),
          inter_cache_out: new mockOrt.Tensor('float32', new Float32Array(feeds.inter_cache.data.length), [2, 1, 33, 16]),
        };
      },
    };
    const withoutFloor = new Gtcrn.GtcrnEnhancer({
      ort: mockOrt, session: harshSession, mix: 1, targetRms: 0.1, attenLimDb: 0,
    });
    const withFloor = new Gtcrn.GtcrnEnhancer({
      ort: mockOrt, session: harshSession, mix: 1, targetRms: 0.1, attenLimDb: 15,
    });
    const outNoFloor = await withoutFloor.enhance(clean, { sampleRate: SR });
    const outWithFloor = await withFloor.enhance(clean, { sampleRate: SR });

    // Measure faint second half (t >= 1.0 s) RMS
    const halfRms = (x) => {
      let s = 0;
      for (let i = SR; i < x.length; i++) s += x[i] * x[i];
      return Math.sqrt(s / (x.length - SR));
    };
    const inFaintRms = halfRms(clean);
    const noFloorFaintRms = halfRms(outNoFloor);
    const floorFaintRms = halfRms(outWithFloor);
    expect(floorFaintRms).toBeGreaterThan(noFloorFaintRms * 10);
    // Floor at -15 dB => ~0.178 of input RMS (well above 0.12)
    expect(floorFaintRms / inFaintRms).toBeGreaterThan(0.12);
    // Explicit Tensor.dispose() fired for input + output tensors on every frame
    expect(disposedCount).toBeGreaterThan(100);
  });
});

describe('3. MLWorker timeouts & explicit Tensor.dispose()', () => {
  test('MLWorker bounds IndexedDB and model fetch with timeouts and disposes spectral-mask tensors', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/workers/MLWorker.js'), 'utf8');
    expect(src).toContain('IDB_TIMEOUT_MS');
    expect(src).toContain('MODEL_FETCH_TIMEOUT_MS');
    expect(src).toContain('function disposeTensors(');
    expect(src).toContain('disposeTensors(input)');
    expect(src).toContain('for (const bag of outputBags) disposeTensors(bag)');
    expect(src).toContain('computeCascadeBlendWeight');
    expect(src).toContain('attenLimDb: cascadeDefaults.attenLimDb');
  });

  test('runSpectralMask disposes input and output tensors after fusion', async () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/workers/MLWorker.js'), 'utf8');
    let inputDisposed = 0;
    let outputDisposed = 0;
    const sandbox = {
      importScripts: () => {},
      console,
      Math,
      self: { postMessage: () => {}, navigator: { hardwareConcurrency: 1 } },
      ort: {
        Tensor: class Tensor {
          constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
          dispose() { inputDisposed++; }
        },
      },
      Float32Array,
      Uint32Array,
      Uint8Array,
      Object,
      Promise,
      Error,
    };
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox, { filename: 'MLWorker.js' });
    const runSpectralMask = vm.runInContext('runSpectralMask', sandbox);
    const session = {
      run: async (feeds) => {
        const inp = feeds.input;
        const out = new Float32Array(inp.data.length).fill(1);
        return { output: { data: out, dispose: () => { outputDisposed++; } } };
      },
    };
    const entry = {
      id: 'test-dispose', strategy: 'spectral-mask',
      fftSize: 4096, hopSize: 1024, bins: 2049, maxBatchFrames: 8,
      io: { input: 'input', output: 'output' },
    };
    const x = new Float32Array(4096);
    for (let i = 0; i < x.length; i++) x[i] = Math.sin(i * 0.05);
    const y = await runSpectralMask(entry, session, x, () => {});
    expect(y.length).toBe(x.length);
    expect(inputDisposed).toBeGreaterThan(0);
    expect(outputDisposed).toBe(inputDisposed);
  });
});

describe('4. StemSeparation worker recycle on cancel & long jobs', () => {
  const origWorker = global.Worker;

  afterEach(() => {
    global.Worker = origWorker;
  });

  function installMockWorkers() {
    const workers = [];
    global.Worker = class MockWorker {
      constructor() {
        this._listeners = { message: [], error: [], messageerror: [] };
        this.terminate = jest.fn();
        this.postMessage = jest.fn((msg) => {
          if (msg?.type === 'init') {
            queueMicrotask(() => this.dispatch('message', { data: { type: 'ready', backend: 'wasm' } }));
          }
        });
        workers.push(this);
      }
      addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); }
      removeEventListener(t, fn) {
        this._listeners[t] = (this._listeners[t] || []).filter((f) => f !== fn);
      }
      dispatch(t, ev) { for (const fn of [...(this._listeners[t] || [])]) fn(ev); }
    };
    return workers;
  }

  test('clean cancelled ack recycles the worker to reclaim WASM heap', async () => {
    const workers = installMockWorkers();
    jest.resetModules();
    const StemSep = await import('../src/pipeline/StemSeparation.js');
    StemSep.resetStemSeparation();
    const p = StemSep.separateStems([new Float32Array(1024)], 48000, {
      transferOwned: true, skipCache: true, sourceName: 'cancel-recycle.wav',
    });
    await new Promise((r) => setTimeout(r, 15));
    const w = workers[0];
    const reqId = w.postMessage.mock.calls.find((c) => c[0]?.type === 'process')[0].requestId;
    StemSep.cancelStemSeparation(reqId);
    w.dispatch('message', { data: { type: 'cancelled', requestId: reqId } });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(w.terminate).toHaveBeenCalledTimes(1);
  });

  test('long job (>= LONG_JOB_RECYCLE_SEC) recycles idle worker; short job reuses it', async () => {
    const workers = installMockWorkers();
    jest.resetModules();
    const StemSep = await import('../src/pipeline/StemSeparation.js');
    StemSep.resetStemSeparation();

    // Short job: 1 s -> worker kept alive
    const pShort = StemSep.separateStems([new Float32Array(48000)], 48000, {
      transferOwned: true, skipCache: true, sourceName: 'short.wav',
    });
    await new Promise((r) => setTimeout(r, 15));
    const w1 = workers[0];
    const req1 = w1.postMessage.mock.calls.find((c) => c[0]?.type === 'process')[0].requestId;
    w1.dispatch('message', {
      data: { type: 'stems', requestId: req1, clean: [new Float32Array(48000)], noise: [new Float32Array(48000)], sampleRate: 48000 },
    });
    await pShort;
    expect(w1.terminate).not.toHaveBeenCalled();

    // Long job: 120 s @ 8 kHz = 960,000 samples -> recycled after resolve
    const longFrames = StemSep.LONG_JOB_RECYCLE_SEC * 8000;
    const pLong = StemSep.separateStems([new Float32Array(longFrames)], 8000, {
      transferOwned: true, skipCache: true, sourceName: 'long.wav',
    });
    await new Promise((r) => setTimeout(r, 15));
    const req2 = w1.postMessage.mock.calls.filter((c) => c[0]?.type === 'process').pop()[0].requestId;
    w1.dispatch('message', {
      data: { type: 'stems', requestId: req2, clean: [new Float32Array(longFrames)], noise: [new Float32Array(longFrames)], sampleRate: 8000 },
    });
    await pLong;
    expect(w1.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('5. video-export OfflineAudioContext prep & document.hidden warning', () => {
  const origOffline = global.OfflineAudioContext;

  afterEach(() => {
    global.OfflineAudioContext = origOffline;
  });

  test('prepareExportAudioBuffer uses OfflineAudioContext when sample rates differ', async () => {
    const startRendering = jest.fn(async () => ({
      sampleRate: 44100, length: 44100, duration: 1, numberOfChannels: 1,
      getChannelData: () => new Float32Array(44100),
    }));
    const startSpy = jest.fn();
    global.OfflineAudioContext = jest.fn().mockImplementation((ch, len, sr) => ({
      sampleRate: sr,
      destination: {},
      createBufferSource: () => ({ connect: jest.fn(), start: startSpy, buffer: null }),
      startRendering,
    }));
    const fakeCtx = { sampleRate: 44100, createBuffer: jest.fn() };
    const fakeBuf = {
      sampleRate: 48000, length: 96000, duration: 2, numberOfChannels: 1,
      getChannelData: () => new Float32Array(96000),
    };
    const out = await VideoExport.prepareExportAudioBuffer(fakeCtx, fakeBuf, 0.5, 1.5);
    expect(global.OfflineAudioContext).toHaveBeenCalledWith(1, 44100, 44100);
    expect(startSpy).toHaveBeenCalledWith(0, 0.5, 1);
    expect(out.sampleRate).toBe(44100);
  });

  test('video-export wires document.hidden warning and cleans up visibilitychange listener', () => {
    const src = fs.readFileSync(path.join(__dirname, '../src/pipeline/video-export.js'), 'utf8');
    expect(src).toContain('background-tab-warning');
    expect(src).toContain("addEventListener('visibilitychange'");
    expect(src).toContain("removeEventListener('visibilitychange'");
    expect(src).toContain("opts.onWarning?.('tab-hidden'");
  });
});
