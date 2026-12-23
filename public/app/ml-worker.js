// ─────────────────────────────────────────────────────────────────────────────
// ml-worker.js — VoiceIsolate Pro · Threads from Space v13
// Standard Web Worker (NOT AudioWorklet).
//
// Responsibilities:
//   1. Load ONNX models via onnxruntime-web (WebGPU → WASM fallback)
//   2. Poll SharedArrayBuffer for new magnitude frames from dsp-processor
//   3. Run inference pipeline to produce a combined soft mask
//   4. Write mask back to outputSAB for dsp-processor to apply in-band
//
// Tier gating:
//   Main thread passes allowedModels[] and allowedStages from auth.js getCaps()
//   so this worker never attempts to load models above the user's tier.
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_NUM_BINS = 2049; // (4096 / 2) + 1
const FLAG_SLOTS = 5;                                                // Bug #2 fix: 5 slots = 20 bytes, matches SharedRingBuffer header
const SAB_HEADER_BYTES = Int32Array.BYTES_PER_ELEMENT * FLAG_SLOTS; // 20
const NOISE_WARMUP_FRAMES = 90;
const FORENSIC_ALPHA_FLOOR_THRESHOLD = 0.005;
const ALPHA_CAP_DEFAULT = 2.0;
const ALPHA_CAP_FORENSIC = 3.0;
const SNR_MAX = 1e6;

const VAD_FALLBACK_RMS_BASELINE = 1e-4;
const VAD_FALLBACK_RMS_RANGE = 7e-4;
const VAD_FALLBACK_RATIO_BASELINE = 0.35;
const VAD_FALLBACK_RATIO_RANGE = 0.45;
const VAD_FALLBACK_BLEND_RMS = 0.45;
const VAD_FALLBACK_BLEND_RATIO = 0.55;
const NOISE_SEED_SCALE = 1.5;

// ORT is loaded lazily inside initialize() — not at module top level —
// so importScripts failures can be caught and reported gracefully.
let ort = null;

let inputView  = null; // Float32Array view of inputSAB payload: [mag | phase]
let outputView = null; // Float32Array view of outputSAB payload: [mask]
let pcmView    = null; // Float32Array view of inputSAB PCM region: [HOP_SIZE samples] (Bug #3)
let flagsIn    = null; // Int32Array: flagsIn[0]=frameCounter (incremented by worklet)
let flagsOut   = null; // Int32Array: flagsOut[0]=writeGen (incremented by ml-worker; Bug #1 fix)
let _lastPollFrame = 0;    // last frame counter value seen in pollOnce()
let _pollInFlight  = false; // in-flight guard — prevents overlapping async inference calls

let sessions      = {}; // { modelId: ort.InferenceSession }
let allowedModels = [];
let allowedStages = 8;
let pollTimer     = null;
let currentNumBins = DEFAULT_NUM_BINS;
let currentHalfN = DEFAULT_NUM_BINS;
let currentFFTSize = 4096;
let currentSampleRate = 48000;
let latestPcmChunk = null;
let vadModelMissing = false;
let vadMissingWarned = false;
let speechConfidence = 0;
let speechStreak = 0;
let _vadState = null; // silero VAD recurrent state [2, 1, 128]; _vadContext declared with SILERO_* consts below
let noiseProfile = null;
let noiseFrames = 0;
let warmupComplete = false;
let demucsPcmMissingWarned = false;
let _isAndroidWebView = false;

let runtimeParams = {
  spectralFloor: 0.005,
  noiseReduce: 0.7,
  forensicMode: false,
  nonVoiceSuppression: 2.0,
};

// ── Default models loaded on bare init (no payload) ──────────────────────────
// Demucs is optional / not shipped by default — do not block warmup on it.
const DEFAULT_MODELS = ['vad', 'rnnoise', 'bsrnn'];

// Compatibility aliases and pins are generated from src/core/ModelManifest.js.
// initialize() loads model-registry.generated.js; no hand-maintained model table.
function modelRegistry() {
  const registry = self.VIPModelRegistry;
  if (!registry?.models || !registry?.aliases) throw new Error('Generated model registry unavailable');
  return registry;
}
function resolveModelEntry(modelId, opts) {
  const explicit = !!(opts && opts.explicit);
  const registry = modelRegistry();
  const key = registry.aliases[modelId] || modelId;
  const entry = registry.models[key];
  if (!entry) return null;
  // Default warmup must not pull optional or unshipped graphs.
  if (!explicit && (entry.shipped === false || entry.optional === true)) return null;
  // An explicit request is allowed only when the file can be checksum-verified
  // (or the entry is a composite of pinned parts). Dead branches with no pin
  // stay rejected so the UI cannot claim they ran.
  if (explicit && entry.sha256 == null && entry.composite !== true && entry.shipped !== true) return null;
  return entry;
}

function explainModelRejection(modelId) {
  let registry;
  try { registry = modelRegistry(); }
  catch (err) { return `model registry unavailable (${err.message})`; }
  const key = registry.aliases[modelId] || modelId;
  const entry = registry.models[key];
  if (!entry) return `unknown model '${modelId}'`;
  if (entry.sha256 == null && entry.composite !== true && entry.shipped !== true) {
    return `${key} has no checksum and is not loadable`;
  }
  if (entry.optional === true || entry.shipped === false) {
    return `${key} is optional and was not explicitly requested`;
  }
  return `${key} was rejected`;
}

function loadVoiceprint() {
  if (self.VIPVoiceprint && typeof self.VIPVoiceprint.extractLocalVoiceprint === 'function') {
    return self.VIPVoiceprint;
  }
  try { importScripts('/app/voiceprint-mel.js'); }
  catch {
    try { importScripts('./voiceprint-mel.js'); }
    catch { return null; }
  }
  return (self.VIPVoiceprint && typeof self.VIPVoiceprint.extractLocalVoiceprint === 'function')
    ? self.VIPVoiceprint
    : null;
}

function frameMaxNormalize(magnitudes) {
  let peak = 0;
  const n = magnitudes.length;
  for (let k = 0; k < n; k++) if (magnitudes[k] > peak) peak = magnitudes[k];
  const scale = peak > 1e-8 ? peak : 1;
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) out[k] = magnitudes[k] / scale;
  return out;
}

function maskPow(value, exponent) {
  const v = value > 0 ? value : 0;
  if (exponent === 1) return v;
  if (exponent === 0.5) return Math.sqrt(v);
  return Math.pow(v, exponent);
}

function publishModelStatus(type, modelId, extra) {
  const payload = Object.assign({ type: type, model: modelId }, extra || {});
  try {
    if (typeof BroadcastChannel === 'function') {
      const ch = new BroadcastChannel('vip-model-progress');
      ch.postMessage(payload);
      ch.close();
    }
  } catch { /* workers without BroadcastChannel still postMessage */ }
  try {
    self.postMessage({
      type: type === 'fallback' ? 'model_fallback' : 'model_status',
      modelId: modelId,
      status: type,
      using: payload.using || null,
      reason: payload.reason || '',
    });
  } catch { /* teardown */ }
}

// Optional Object-URL overrides keyed by canonical alias. Set by the
// 'cacheModelPaths' message from pipeline-orchestrator.js when the IDB
// fetch-cache (ml-worker-fetch-cache.js) has already streamed the .onnx
// into memory. When set, takes precedence over the same-origin URL — the
// session loads directly from the in-memory ArrayBuffer / Blob URL with
// zero additional network or SW round-trip.
const MODEL_URL_OVERRIDES = {};

// ── ORT lazy initializer ──────────────────────────────────────────────────────
// Called at the start of every message handler that needs ORT.
// If self.ort is already populated (e.g. by a prior importScripts call or
// injected in tests), it is reused; otherwise importScripts loads the local
// vendored file (copied by scripts/setup-ort.js postinstall).
function initialize() {
  if (!self.VIPModelRegistry) importScripts('/app/model-registry.generated.js');
  modelRegistry();
  if (self.ort) {
    ort = self.ort;
  } else {
    // Load ORT from local vendored file (copied by scripts/setup-ort.js postinstall)
    importScripts('/lib/ort.min.js');
    ort = self.ort;
  }
  _isAndroidWebView = detectAndroidWebView();
  configureWasmRuntime();
}

function detectAndroidWebView() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
  if (!/Android/i.test(ua)) return false;
  return /\bwv\b|; wv\)|Version\/[\d.]+.*Chrome\//i.test(ua);
}

function detectWasmSimdSupport() {
  // Probe for WebAssembly SIMD (v128) support by validating a minimal module
  // that uses the v128.const opcode. WebAssembly.validate() returns false
  // (without throwing) when the engine lacks SIMD, so this is a safe,
  // synchronous probe that correctly handles older Android WebViews where
  // WebAssembly is available but SIMD is not.
  try {
    return typeof WebAssembly !== 'undefined' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(new Uint8Array([
        0x00, 0x61, 0x73, 0x6d, // magic: \0asm
        0x01, 0x00, 0x00, 0x00, // version: 1
        0x01, 0x05, 0x01,       // type section: 1 entry
        0x60, 0x00, 0x01, 0x7b, // func type: () -> v128
        0x03, 0x02, 0x01, 0x00, // function section: func[0] = type[0]
        0x0a, 0x16, 0x01,       // code section: 1 body
        0x14, 0x00,             // body: 20 bytes, 0 locals
        0xfd, 0x0c,             // v128.const opcode
        0x00, 0x00, 0x00, 0x00, // 16-byte immediate (zero vector)
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00,
        0x0b                    // end
      ]));
  } catch (_) {
    return false;
  }
}

function configureWasmRuntime() {
  if (!ort || !ort.env || !ort.env.wasm) return;
  ort.env.wasm.wasmPaths = '/lib/';
  ort.env.wasm.proxy = true;
  ort.env.wasm.numThreads = Math.min(navigator.hardwareConcurrency ?? 4, 4);
  ort.env.wasm.simd = detectWasmSimdSupport();
}


// ── Diarization / isolation runtime state ──────────────────────────────────
let _speakerVolumeMap = {};

/**
 * Compute a 3-element feature vector [rms, spectralCentroid, zcr] for a PCM frame.
 * Used for speaker clustering without requiring a neural model.
 */
function _frameFeatures(frame, sampleRate) {
  const n = frame.length;
  if (n === 0) return [0, 0, 0];

  // RMS energy
  let sumSq = 0;
  for (let i = 0; i < n; i++) sumSq += frame[i] * frame[i];
  const rms = Math.sqrt(sumSq / n);

  // Spectral centroid via zero-crossing approximation (cheap, no FFT)
  let zcr = 0;
  for (let i = 1; i < n; i++) {
    if ((frame[i] >= 0) !== (frame[i - 1] >= 0)) zcr++;
  }
  zcr = zcr / (2 * n / sampleRate); // crossings per second → approx Hz

  // Short-term spectral flatness via ratio of arithmetic to geometric mean of |x|
  let sumAbs = 0, logSum = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(frame[i]) + 1e-9;
    sumAbs += a;
    logSum += Math.log(a);
  }
  const flatness = Math.exp(logSum / n) / (sumAbs / n);

  return [rms, zcr / sampleRate, flatness]; // normalise zcr to [0,1] range
}

/**
 * Simple online k-means clustering (k=2..4) on feature vectors.
 * Returns cluster ID (0-indexed) for each frame index.
 */
function _kMeans(features, k, maxIter = 20) {
  if (features.length === 0) return [];
  const dim  = features[0].length;
  const n    = features.length;

  // Initialise centroids by spreading across the feature array
  const centroids = Array.from({ length: k }, (_, ci) => {
    const fi = Math.floor((ci / k) * n);
    return features[fi].slice();
  });

  let labels = new Int32Array(n);

  for (let iter = 0; iter < maxIter; iter++) {
    // Assign
    let changed = false;
    for (let i = 0; i < n; i++) {
      let best = 0, bestDist = Infinity;
      for (let c = 0; c < k; c++) {
        let d = 0;
        for (let d2 = 0; d2 < dim; d2++) {
          const diff = features[i][d2] - centroids[c][d2];
          d += diff * diff;
        }
        if (d < bestDist) { bestDist = d; best = c; }
      }
      if (labels[i] !== best) { labels[i] = best; changed = true; }
    }
    if (!changed) break;

    // Recompute centroids
    const sums   = Array.from({ length: k }, () => new Float64Array(dim));
    const counts = new Int32Array(k);
    for (let i = 0; i < n; i++) {
      const c = labels[i];
      counts[c]++;
      for (let d2 = 0; d2 < dim; d2++) sums[c][d2] += features[i][d2];
    }
    for (let c = 0; c < k; c++) {
      if (counts[c] > 0) {
        for (let d2 = 0; d2 < dim; d2++) centroids[c][d2] = sums[c][d2] / counts[c];
      }
    }
  }

  return labels;
}

/**
 * runDiarization — multi-speaker segmentation using spectral features + k-means.
 * Uses RMS, zero-crossing rate, and spectral flatness across 200ms windows.
 * Falls back gracefully to energy-only if audio is very short.
 * @param {Float32Array} pcm
 * @param {number} sampleRate
 * @returns {Promise<Array<{speakerId,label,start,end,confidence}>>}
 */
async function runDiarization(pcm, sampleRate) {
  const winSamp     = Math.round(0.2 * sampleRate); // 200ms windows
  const hopSamp     = Math.round(0.1 * sampleRate); // 100ms hop
  const silThresh   = 0.003;                        // RMS below this = silence
  const palette     = ['S1','S2','S3','S4','S5','S6','S7','S8'];

  // Extract features for every hop
  const features = [];
  const frameStarts = [];
  for (let i = 0; i + winSamp <= pcm.length; i += hopSamp) {
    const frame = pcm.subarray(i, i + winSamp);
    features.push(_frameFeatures(frame, sampleRate));
    frameStarts.push(i);
  }

  if (features.length === 0) return [];

  // Determine number of clusters (2–4) based on audio length
  const durSec = pcm.length / sampleRate;
  const k = durSec < 10 ? 2 : durSec < 30 ? 3 : 4;

  // Normalise features to [0,1] per dimension for balanced clustering
  const dim = features[0].length;
  const fMin = new Float64Array(dim).fill(Infinity);
  const fMax = new Float64Array(dim).fill(-Infinity);
  for (const f of features) {
    for (let d = 0; d < dim; d++) {
      if (f[d] < fMin[d]) fMin[d] = f[d];
      if (f[d] > fMax[d]) fMax[d] = f[d];
    }
  }
  const normed = features.map(f =>
    f.map((v, d) => fMax[d] > fMin[d] ? (v - fMin[d]) / (fMax[d] - fMin[d]) : 0)
  );

  const labels = _kMeans(normed, k);

  // Build segments: merge adjacent frames with same label
  const segments = [];
  let segLabel = null, segStart = 0;
  const isSilent = (fi) => features[fi][0] < silThresh;

  for (let fi = 0; fi < frameStarts.length; fi++) {
    const spk = isSilent(fi) ? null : palette[labels[fi]];
    if (spk !== segLabel) {
      if (segLabel !== null) {
        const endSamp = frameStarts[fi];
        const conf    = 0.68 + normed[fi][0] * 0.29; // energy-weighted confidence
        segments.push({
          speakerId:  segLabel,
          label:      'Speaker ' + segLabel,
          start:      segStart / sampleRate,
          end:        endSamp / sampleRate,
          confidence: Math.min(0.97, conf),
        });
      }
      segStart = frameStarts[fi];
      segLabel = spk;
    }
  }
  // Close last segment
  if (segLabel !== null) {
    segments.push({
      speakerId:  segLabel,
      label:      'Speaker ' + segLabel,
      start:      segStart / sampleRate,
      end:        pcm.length / sampleRate,
      confidence: 0.72,
    });
  }

  // Filter out very short segments (< 300ms)
  return segments.filter(s => s.speakerId !== null && (s.end - s.start) >= 0.3);
}

// ── Inference timeout helper — prevents a hung ONNX session from blocking the worker indefinitely ──
const INFERENCE_TIMEOUT_MS = 30000;
function _runWithTimeout(session, feeds) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Inference timed out after ' + INFERENCE_TIMEOUT_MS + 'ms')),
      INFERENCE_TIMEOUT_MS
    );
  });
  return Promise.race([session.run(feeds), timeoutPromise]).finally(() => clearTimeout(timer));
}

// ── 1. Message dispatcher ─────────────────────────────────────────────────────
self.onmessage = async (ev) => {
  const { type, payload, models: msgModels } = ev.data || {};

  switch (type) {

    // ── init: full SAB + model init (called by app-init.js) ───────────────────
    case 'init': {
      try {
        initialize();
      } catch (err) {
        self.postMessage({ type: 'error', msg: err.message });
        return;
      }

      if (payload) {
        const {
          inputSAB,
          outputSAB,
          pcmChunk,
          fftSize             = 4096,
          halfN               = Math.floor(fftSize / 2) + 1,
          sampleRate          = 48000,
          // Default to the absolute /app/models/ path so the SW intercepts
          // the fetch and serves from the vip-models-v1 Cache populated by
          // the same-origin model loader.
          modelBasePath: _rawBasePath = '/app/models/',
          preferredProviders  = ['webgpu', 'wasm'],
          allowedModels: am   = DEFAULT_MODELS,
          allowedStages: as_  = 8,
          params              = null,
        } = payload;

        // Reject caller-supplied base paths that could redirect model fetches
        // off-origin. Only same-origin model paths are accepted.
        const _safePath = (p) => typeof p === 'string' && !p.includes('..') &&
          (p.startsWith('./models/') || p.startsWith('/app/models/') || p.startsWith('/models/'));
        const modelBasePath = _safePath(_rawBasePath) ? _rawBasePath : '/app/models/';

        allowedModels = am;
        allowedStages = as_;
        currentFFTSize = fftSize;
        currentHalfN = halfN;
        currentNumBins = halfN;
        currentSampleRate = sampleRate;
        if (params && typeof params === 'object') {
          runtimeParams = { ...runtimeParams, ...params };
        }
        if (pcmChunk) {
          latestPcmChunk = pcmChunk instanceof Float32Array ? pcmChunk : new Float32Array(pcmChunk);
        }

        if (inputSAB && outputSAB) {
          const inputPayloadFloats = currentHalfN * 2;
          const outputPayloadFloats = currentHalfN;
          const pcmFloats = 1024; // HOP_SIZE
          const inputBytes = SAB_HEADER_BYTES + Float32Array.BYTES_PER_ELEMENT * (inputPayloadFloats + pcmFloats);
          const outputBytes = SAB_HEADER_BYTES + Float32Array.BYTES_PER_ELEMENT * outputPayloadFloats;
          if (inputSAB.byteLength < inputBytes || outputSAB.byteLength < outputBytes) {
            // Guard: do not create typed-array views on an undersized SAB — the views
            // would throw RangeError or silently alias into adjacent memory.
            console.error('[ml-worker] SAB size mismatch — SAB views not created', {
              expectedInputBytes: inputBytes,
              actualInputBytes: inputSAB.byteLength,
              expectedOutputBytes: outputBytes,
              actualOutputBytes: outputSAB.byteLength,
            });
          } else {
            console.info('[ml-worker] SAB payload sizes verified', {
              halfN: currentHalfN,
              inputBytes,
              outputBytes,
            });
            flagsIn    = new Int32Array(inputSAB, 0, FLAG_SLOTS);
            flagsOut   = new Int32Array(outputSAB, 0, FLAG_SLOTS);
            inputView  = new Float32Array(inputSAB, SAB_HEADER_BYTES, inputPayloadFloats);
            outputView = new Float32Array(outputSAB, SAB_HEADER_BYTES, outputPayloadFloats);
            // PCM region immediately after mag+pha payload
            const pcmByteOffset = SAB_HEADER_BYTES + Float32Array.BYTES_PER_ELEMENT * inputPayloadFloats;
            pcmView = inputSAB.byteLength >= pcmByteOffset + pcmFloats * Float32Array.BYTES_PER_ELEMENT
              ? new Float32Array(inputSAB, pcmByteOffset, pcmFloats)
              : null;
            startPollLoop();
          }
        }

        const modelStatus = await loadModels(modelBasePath, preferredProviders, allowedModels);
        vadModelMissing = !modelStatus.vad && !modelStatus['silero-vad'];
        if (vadModelMissing) {
          const msg = 'Silero VAD unavailable, using fallback VAD';
          console.warn('[ml-worker] ' + msg);
          self.postMessage({ type: 'log', level: 'warn', msg });
          self.postMessage({ type: 'vad_status', vadModelMissing: true });
        } else {
          self.postMessage({ type: 'vad_status', vadModelMissing: false });
        }
        self.postMessage({ type: 'ready', models: modelStatus });
      } else {
        // Bare init (no payload — used in tests and simple invocations)
        const modelStatus = await loadModels('/app/models/', ['webgpu', 'wasm'], DEFAULT_MODELS);
        vadModelMissing = !modelStatus.vad && !modelStatus['silero-vad'];
        self.postMessage({ type: 'ready', models: modelStatus });
      }
      break;
    }

    // ── loadModel: load a specific set of models and report status ─────────────
    case 'loadModel': {
      try {
        initialize();
      } catch (err) {
        self.postMessage({ type: 'error', msg: err.message });
        return;
      }

      const modelList   = msgModels || DEFAULT_MODELS;
      const modelStatus = await loadModels('/app/models/', ['webgpu', 'wasm'], modelList);
      vadModelMissing = !modelStatus.vad && !modelStatus['silero-vad'];
      self.postMessage({ type: 'ready', models: modelStatus });
      break;
    }

    // ── process: run inference on a single frame of magnitude data ─────────────
    case 'process': {
      if (!ort || (!inputView && !(payload && payload.magnitudes))) return;

      const magnitudes = payload && payload.magnitudes
        ? new Float32Array(payload.magnitudes)
        : new Float32Array(inputView.subarray(0, currentNumBins));
      const pcmChunk = payload && payload.pcmChunk
        ? (payload.pcmChunk instanceof Float32Array ? payload.pcmChunk : new Float32Array(payload.pcmChunk))
        : latestPcmChunk;
      const mask       = await buildMask(magnitudes, pcmChunk);

      const output = new Float32Array(mask);
      self.postMessage({ type: 'processed', output }, [output.buffer]);
      break;
    }

    // ── bsrnnComplex: offline 4D complex-spectrogram BSRNN inference ──────────
    // Input  payload:
    //   {
    //     id:        string,                // correlation id
    //     halfBins:  number,                 // freq bins (must be 1025 for the
    //                                        // pretrained crlandsc model)
    //     timeFrames:number,                 // T  (dynamic axis)
    //     channels:  Float32Array,           // packed real/imag, length
    //                                        // = 4 * halfBins * timeFrames
    //                                        // layout per the model:
    //                                        //   [ch0_re, ch0_im, ch1_re, ch1_im]
    //                                        // each plane is [freq][time] row-major.
    //   }
    //
    // Output payload:
    //   { type: 'bsrnnComplexResult', id, separated: Float32Array, halfBins, timeFrames }
    //   `separated` mirrors the input layout but contains the separated
    //   vocals only. On failure: { type: 'bsrnnComplexResult', id, error }.
    case 'bsrnnComplex': {
      const reqId = payload && payload.id;
      const fail = (msg) => self.postMessage({
        type: 'bsrnnComplexResult', id: reqId, error: msg,
      });
      try {
        initialize();
      } catch (err) { fail(err.message); break; }
      const session = sessions['bsrnn_complex'] || sessions['bsrnn_vocals_complex'];
      if (!session) { fail('bsrnn_complex model not loaded'); break; }
      const halfBins = payload && payload.halfBins | 0;
      const timeFrames = payload && payload.timeFrames | 0;
      const flat = payload && payload.channels;
      const expected = 4 * halfBins * timeFrames;
      if (!flat || flat.length !== expected) {
        fail(`bsrnnComplex: payload size ${flat?.length} != expected ${expected}`);
        break;
      }
      try {
        const tensor = new ort.Tensor('float32', flat, [1, 4, halfBins, timeFrames]);
        const result = await _runWithTimeout(session, { input: tensor });
        const out = result.output?.data || result[Object.keys(result)[0]]?.data;
        if (!out || out.length !== expected) {
          fail(`bsrnnComplex: output size ${out?.length} != expected ${expected}`);
          break;
        }
        // Copy into a fresh Float32Array so we can transfer the underlying buffer.
        const separated = new Float32Array(out);
        self.postMessage(
          { type: 'bsrnnComplexResult', id: reqId, separated, halfBins, timeFrames },
          [separated.buffer],
        );
      } catch (err) {
        const errMsg = (err && err.message) ? err.message : String(err);
        if (errMsg.startsWith('Inference timed out')) {
          delete sessions['bsrnn_complex'];
          delete sessions['bsrnn_vocals_complex'];
        }
        fail(`bsrnnComplex: ${errMsg}`);
      }
      break;
    }

    // ── reset: clear inference sessions and polling state ─────────────────────
    case 'reset': {
      clearInterval(pollTimer);
      sessions  = {};
      pollTimer = null;
      noiseProfile = null;
      noiseFrames = 0;
      warmupComplete = false;
      speechConfidence = 0;
      speechStreak = 0;
      latestPcmChunk = null;
      _vadState = null; _vadContext = new Float32Array(SILERO_CONTEXT);
      demucsPcmMissingWarned = false;
      _lastPollFrame = 0;
      _pollInFlight  = false;
      self.postMessage({ type: 'reset_done' });
      break;
    }

    // ── unload: full cleanup ───────────────────────────────────────────────────
    case 'unload': {
      clearInterval(pollTimer);
      sessions = {};
      latestPcmChunk = null;
      demucsPcmMissingWarned = false;
      self.postMessage({ type: 'unloaded' });
      break;
    }

    // ── update_params: adjust tier caps at runtime ─────────────────────────────
    case 'update_params': {
      if (payload && payload.allowedModels) allowedModels = payload.allowedModels;
      if (payload && payload.allowedStages) allowedStages = payload.allowedStages;
      break;
    }

    case 'setParams': {
      if (payload && typeof payload === 'object') {
        runtimeParams = { ...runtimeParams, ...payload };
      }
      break;
    }

    case 'pcmChunk': {
      const chunk = payload && payload.pcmChunk;
      if (chunk) {
        latestPcmChunk = chunk instanceof Float32Array ? chunk : new Float32Array(chunk);
      }
      break;
    }

    // ── setIsolationConfig: diarization/isolation UI runtime controls ──────────
    case 'setIsolationConfig': {
      if (payload && typeof payload.isolationMethod === 'string') {
        self._isolationMethod = payload.isolationMethod;
      }
      if (payload && typeof payload.ecapaSimilarityThreshold === 'number') {
        self._ecapaSimilarityThreshold = payload.ecapaSimilarityThreshold;
      }
      if (payload && typeof payload.backgroundVolume === 'number') {
        self._backgroundVolume = payload.backgroundVolume;
      }
      if (payload && typeof payload.maskRefinement === 'boolean') {
        self._maskRefinement = payload.maskRefinement;
      }
      break;
    }

    // ── multi_separate: multi-speaker stream separation ────────────────────────
    case 'multi_separate': {
      await handleMultiSeparate(payload && payload.streams);
      break;
    }

    // ── diarize ────────────────────────────────────────────────────────────────
    case 'diarize': {
      try {
        const { signal, sampleRate = 48000 } = payload || {};
        if (!signal) { self.postMessage({ type: 'error', msg: 'diarize: no signal' }); return; }
        const pcm      = signal instanceof Float32Array ? signal : new Float32Array(signal);
        const segments = await runDiarization(pcm, sampleRate);
        self.postMessage({
          type:         'diarization',
          segments,
          duration:     pcm.length / sampleRate,
          speakerCount: new Set(segments.map(s => s.speakerId)).size,
        });
      } catch(err) {
        self.postMessage({ type: 'error', msg: 'diarize: ' + err.message });
      }
      break;
    }

    // ── speakerVolumes ─────────────────────────────────────────────────────────
    case 'speakerVolumes': {
      _speakerVolumeMap = payload || {};
      break;
    }

    // ── setSoundMutes: background sound categories the user wants suppressed ──
    case 'setSoundMutes': {
      self._soundMutes = (payload && typeof payload === 'object') ? payload : {};
      break;
    }

    // ── enrollVoiceprint ───────────────────────────────────────────────────────
    case 'enrollVoiceprint': {
      try {
        const { signal, pcm: rawPcm, speakerId = 'manual', sampleRate = 48000, mode = 'mel' } = payload || {};
        if (mode === 'ecapa') {
          const loaded = !!(sessions && (sessions.ecapa_tdnn || sessions.ecapa));
          if (!loaded) {
            self.postMessage({
              type: 'voiceprintUnavailable',
              payload: {
                speakerId,
                status: 'unavailable',
                model: 'ecapa_tdnn',
                reason: 'ECAPA-TDNN is not loaded. Mel enrollment was not reported as ECAPA.',
              },
            });
            publishModelStatus('fallback', 'ecapa_tdnn', {
              using: '24-D mel voiceprint',
              reason: 'ECAPA-TDNN unavailable',
            });
            break;
          }
        }
        const source = signal || rawPcm;
        if (!source) {
          self.postMessage({ type: 'error', msg: 'enrollVoiceprint: no signal' });
          break;
        }
        const pcm = source instanceof Float32Array ? source : new Float32Array(source);
        if (!pcm.length) {
          self.postMessage({ type: 'error', msg: 'enrollVoiceprint: empty signal' });
          break;
        }
        let hasFiniteSample = false;
        for (let i = 0; i < pcm.length; i++) {
          if (Number.isFinite(pcm[i])) { hasFiniteSample = true; break; }
        }
        if (!hasFiniteSample) {
          self.postMessage({ type: 'error', msg: 'enrollVoiceprint: invalid signal' });
          break;
        }
        const api = loadVoiceprint();
        if (!api) {
          self.postMessage({
            type: 'voiceprintUnavailable',
            payload: { speakerId, status: 'unavailable', reason: 'mel voiceprint module is not loaded' },
          });
          break;
        }
        const gate = api.validateEnrollment(pcm, sampleRate);
        if (!gate.ok) {
          self.postMessage({ type: 'error', msg: 'enrollVoiceprint: ' + gate.reason });
          break;
        }
        const embedding = api.extractLocalVoiceprint(pcm, sampleRate);
        if (!embedding || embedding.length !== api.BANDS || !embedding.every((v) => Number.isFinite(v))) {
          self.postMessage({ type: 'error', msg: 'enrollVoiceprint: invalid embedding' });
          break;
        }
        if (!self.__vipVoiceprints) self.__vipVoiceprints = new Map();
        const stored = new Float32Array(embedding);
        self.__vipVoiceprints.set(String(speakerId), stored);
        self.postMessage({
          type: 'voiceprintEnrolled',
          payload: {
            speakerId,
            status: 'enrolled',
            method: 'mel-24',
            dims: stored.length,
            embedding: Array.from(stored),
          },
        });
      } catch (err) {
        self.postMessage({ type: 'error', msg: 'enrollVoiceprint: ' + err.message });
      }
      break;
    }

    // ── enrollFromDiarization ──────────────────────────────────────────────────
    case 'enrollFromDiarization': {
      try {
        const { speakerId, signal, pcm: rawPcm, sampleRate = 48000, segments } = payload || {};
        const source = signal || rawPcm;
        const api = loadVoiceprint();
        if (!api) {
          self.postMessage({
            type: 'voiceprintUnavailable',
            payload: { speakerId, status: 'unavailable', reason: 'mel voiceprint module is not loaded' },
          });
          break;
        }
        if (!source) {
          self.postMessage({ type: 'error', msg: 'enrollFromDiarization: no signal' });
          break;
        }
        const pcm = source instanceof Float32Array ? source : new Float32Array(source);
        let slice = pcm;
        if (Array.isArray(segments) && segments.length && speakerId != null) {
          const sr = sampleRate || 48000;
          const parts = [];
          let total = 0;
          for (const seg of segments) {
            if (seg.speakerId != null && String(seg.speakerId) !== String(speakerId)) continue;
            const a = Math.max(0, Math.floor((seg.start || 0) * sr));
            const b = Math.min(pcm.length, Math.ceil((seg.end || 0) * sr));
            if (b > a) { parts.push(pcm.subarray(a, b)); total += b - a; }
          }
          if (!total) {
            self.postMessage({ type: 'error', msg: 'enrollFromDiarization: no samples for speaker' });
            break;
          }
          slice = new Float32Array(total);
          let o = 0;
          for (const part of parts) { slice.set(part, o); o += part.length; }
        }
        const gate = api.validateEnrollment(slice, sampleRate);
        if (!gate.ok) {
          self.postMessage({ type: 'error', msg: 'enrollFromDiarization: ' + gate.reason });
          break;
        }
        const embedding = api.extractLocalVoiceprint(slice, sampleRate);
        if (!embedding || embedding.length !== api.BANDS) {
          self.postMessage({ type: 'error', msg: 'enrollFromDiarization: invalid embedding' });
          break;
        }
        if (!self.__vipVoiceprints) self.__vipVoiceprints = new Map();
        const stored = new Float32Array(embedding);
        self.__vipVoiceprints.set(String(speakerId), stored);
        self.postMessage({
          type: 'voiceprintEnrolled',
          payload: { speakerId, status: 'enrolled', method: 'mel-24', dims: stored.length, embedding: Array.from(stored) },
        });
      } catch (err) {
        self.postMessage({ type: 'error', msg: 'enrollFromDiarization: ' + err.message });
      }
      break;
    }

    case 'getVoiceprint': {
      const speakerId = payload && payload.speakerId;
      const stored = self.__vipVoiceprints && self.__vipVoiceprints.get(String(speakerId));
      if (!stored) {
        self.postMessage({ type: 'error', msg: 'getVoiceprint: not enrolled' });
        break;
      }
      self.postMessage({
        type: 'voiceprint',
        payload: { speakerId, dims: stored.length, embedding: Array.from(stored), method: 'mel-24' },
      });
      break;
    }

    // ── clearVoiceprint ────────────────────────────────────────────────────────
    case 'clearVoiceprint': {
      if (self.__vipVoiceprints) {
        if (payload && payload.speakerId != null) self.__vipVoiceprints.delete(String(payload.speakerId));
        else self.__vipVoiceprints.clear();
      }
      self.postMessage({ type: 'voiceprintCleared' });
      break;
    }

    // ── cacheModelPaths: accept Object-URL overrides from fetch-cache ─────────
    // Pipeline-orchestrator forwards URLs of models that ml-worker-fetch-cache.js
    // has already streamed into IndexedDB and converted to blob: Object URLs.
    // When a subsequent loadModels() call resolves a canonical alias to one of
    // these overrides, ort.InferenceSession.create() loads from the in-memory
    // ArrayBuffer with zero additional network or SW round-trip.
    //
    // Security: we only accept blob: URLs (created from in-memory ArrayBuffers
    // via URL.createObjectURL) — never absolute http(s):// URLs that could
    // redirect inference off-origin.
    case 'cacheModelPaths': {
      const paths = ev.data && ev.data.modelPaths;
      if (!paths || typeof paths !== 'object') break;
      let accepted = 0;
      for (const k of Object.keys(paths)) {
        const v = paths[k];
        if (typeof v === 'string' && v.startsWith('blob:')) {
          MODEL_URL_OVERRIDES[k] = v;
          accepted++;
        }
      }
      if (accepted > 0) {
        console.info(`[ml-worker] cacheModelPaths accepted ${accepted} blob URL override(s)`);
      }
      break;
    }

    // ── initRingBuffers: wire up SAB views posted by PipelineOrchestrator ────────
    case 'initRingBuffers': {
      const { inputRing, maskRing, halfN: h, ringCapacity, quantumSize } = ev.data || {};
      if (!inputRing || !maskRing) {
        console.warn('[ml-worker] initRingBuffers: missing inputRing or maskRing');
        break;
      }
      if (h) {
        currentHalfN   = h;
        currentNumBins = h;
      }
      const inputPayloadFloats = currentHalfN * 2;
      const pcmFloats = 1024; // HOP_SIZE
      const pcmByteOffset = SAB_HEADER_BYTES + Float32Array.BYTES_PER_ELEMENT * inputPayloadFloats;
      flagsIn    = new Int32Array(inputRing, 0, FLAG_SLOTS);
      flagsOut   = new Int32Array(maskRing,  0, FLAG_SLOTS);
      inputView  = new Float32Array(inputRing, SAB_HEADER_BYTES, inputPayloadFloats);
      outputView = new Float32Array(maskRing,  SAB_HEADER_BYTES, currentHalfN);
      // Bug #3: PCM region after mag+pha payload
      pcmView = inputRing.byteLength >= pcmByteOffset + pcmFloats * Float32Array.BYTES_PER_ELEMENT
        ? new Float32Array(inputRing, pcmByteOffset, pcmFloats)
        : null;
      if (!pollTimer) startPollLoop();
      console.info('[ml-worker] initRingBuffers: SAB views wired', {
        halfN: currentHalfN, ringCapacity, quantumSize,
      });
      break;
    }

    // ── infer: single-frame inference via explicit postMessage protocol ──────────
    // IN:  { type: 'infer', model: 'demucs'|'bsrnn', mag: Float32Array }
    // OUT: { type: 'mask',  model: 'demucs'|'bsrnn', mask: Float32Array }
    // OUT: { type: 'error', message: string }
    // This is a simpler, worker-native alternative to the SAB polling path.
    case 'infer': {
      const modelKey  = ev.data && ev.data.model;
      const inferId   = ev.data && ev.data.id;
      const magRaw    = ev.data && ev.data.mag;
      if (!modelKey || !magRaw) {
        self.postMessage({ type: 'error', id: inferId, message: 'infer: missing model or mag' });
        break;
      }
      const mag = magRaw instanceof Float32Array ? magRaw : new Float32Array(magRaw);

      try {
        initialize();
      } catch (err) {
        self.postMessage({ type: 'error', message: err.message });
        break;
      }

      // Resolve session — support both short ('demucs','bsrnn') and long aliases
      const sess = sessions[modelKey] || sessions[modelKey + '-v4'] || sessions[modelKey + '_vocals'];
      if (!sess) {
        // Model not yet loaded: attempt load then re-infer
        try {
          const statusMap = await loadModels('/app/models/', ['webgpu', 'wasm'], [modelKey]);
          if (!statusMap[modelKey]) throw new Error(`Model '${modelKey}' could not be loaded`);
        } catch (loadErr) {
          self.postMessage({ type: 'error', message: loadErr.message });
          break;
        }
      }

      try {
        const session = sessions[modelKey] || sessions[modelKey + '-v4'] || sessions[modelKey + '_vocals'];
        const numBins = mag.length;

        let maskData;
        if (modelKey === 'demucs' || modelKey.startsWith('demucs')) {
          // Demucs operates on PCM; fall back to magnitude-based proxy mask
          const tensor = new ort.Tensor('float32', mag, [1, 1, numBins]);
          const result = await _runWithTimeout(session, { input: tensor });
          maskData = result.vocal_mask?.data || result.output?.data || null;
        } else {
          // BSRNN and others accept [1, numBins] magnitude input
          const tensor = new ort.Tensor('float32', mag, [1, numBins]);
          const result = await _runWithTimeout(session, { input: tensor });
          maskData = result.vocal_mask?.data || result.output?.data || null;
        }

        if (!maskData || maskData.length < numBins) {
          // Unity mask fallback — audio passes through unmodified
          maskData = new Float32Array(numBins).fill(1.0);
        }

        // Apply Demucs/BSRNN blend weights from runtimeParams
        const demucsW = modelKey === 'demucs'
          ? Math.max(0, Math.min(1, (runtimeParams.demucsWeight ?? 50) / 100))
          : 0;
        const bsrnnW = modelKey === 'bsrnn'
          ? Math.max(0, Math.min(1, (runtimeParams.bsrnnWeight ?? 50) / 100))
          : 0;
        const blendW = demucsW || bsrnnW || 1.0;

        const outMask = new Float32Array(numBins);
        for (let i = 0; i < numBins; i++) {
          const v = Number(maskData[i]);
          outMask[i] = Math.max(0, Math.min(1, Number.isFinite(v) ? v * blendW : 1));
        }

        self.postMessage({ type: 'mask', id: inferId, model: modelKey, mask: outMask }, [outMask.buffer]);
      } catch (inferErr) {
        const inferErrMsg = (inferErr && inferErr.message) ? inferErr.message : String(inferErr);
        if (inferErrMsg.startsWith('Inference timed out')) {
          delete sessions[modelKey];
          delete sessions[modelKey + '-v4'];
          delete sessions[modelKey + '_vocals'];
        }
        self.postMessage({ type: 'error', id: inferId, message: `infer(${modelKey}): ${inferErrMsg}` });
      }
      break;
    }

    default:
      console.warn('[ml-worker] unknown message type:', type);
  }

};

// ── 2. Multi-speaker separation ───────────────────────────────────────────────
async function handleMultiSeparate(streams) {
  if (!streams || !streams.length) {
    self.postMessage({ type: 'multi_done', streams: [] });
    return;
  }

  // Apply per-speaker volume from the current speakerVolumeMap.
  // A volume of 0 silences the stream (muted, or not the solo/isolated speaker).
  // _speakerVolumeMap keys may be strings or numbers; check both.
  streams.forEach(s => {
    if (!s || !s.data) return;
    const id = s.speakerId;
    const vol = id in _speakerVolumeMap ? _speakerVolumeMap[id]
              : String(id) in _speakerVolumeMap ? _speakerVolumeMap[String(id)]
              : 1;
    if (vol === 0) {
      s.data.fill(0);
    } else if (vol !== 1) {
      for (let i = 0; i < s.data.length; i++) s.data[i] *= vol;
    }
  });

  // Null-guard: filter out invalid stream entries before extracting buffers
  const transferables = streams
    .map(s => s && s.data && s.data.buffer)
    .filter(Boolean);

  self.postMessage({ type: 'multi_done', streams }, transferables);
}

// ── 3. Model loader ───────────────────────────────────────────────────────────
async function loadModels(basePath, providers, modelList) {
  const modelStatus = {};

  for (const modelId of modelList) {
    const entry = resolveModelEntry(modelId, { explicit: true });
    if (!entry) {
      modelStatus[modelId] = false;
      const reason = explainModelRejection(modelId);
      self.postMessage({ type: 'log', level: 'warn', msg: reason });
      publishModelStatus(reason.includes('checksum') ? 'unsupported' : 'unavailable', modelId, { reason: reason });
      continue;
    }

    // Prefer an in-memory blob: URL from the local fetch-cache when available —
    // this skips both network and SW Cache. Otherwise load the same-origin
    // /app/models/<file> URL only.
    const file = entry.filename;
    const overrideUrl = MODEL_URL_OVERRIDES[modelId] || MODEL_URL_OVERRIDES[file];
    const modelUrl    = overrideUrl || (basePath + file);
    const eps         = await resolveProviders(providers);
    const expectedSha256 = entry.sha256 || '';

    try {
      const { session, provider } = await createSessionWithFallback(modelUrl, expectedSha256, eps);
      await warmupSession(modelId, session);
      sessions[modelId] = session;
      modelStatus[modelId] = true;
      self.postMessage({ type: 'model_loaded', modelId, provider, providers: [provider] });
      console.info(`[ml-worker] ${modelId} loaded via ${provider || eps.join(',')} (${overrideUrl ? 'blob-cache' : 'same-origin'})`);
    } catch (err) {
      modelStatus[modelId] = false;
      const errMsg = modelId === 'vad'
        ? `VAD unavailable: ${err.message}`
        : `Failed to load ${modelId}: ${err.message}`;
      self.postMessage({ type: 'log', level: 'warn', msg: errMsg });
      console.warn(`[ml-worker] ${errMsg}`);
      const corrupt = /SHA-256 mismatch|No SHA-256 pin/i.test(errMsg);
      const missing = /HTTP \d+|SHA-256 verification unavailable|Failed to fetch|not found/i.test(errMsg);
      const kind = corrupt ? 'unsupported' : missing ? 'unavailable' : 'fallback';
      publishModelStatus(kind, modelId, {
        using: kind === 'fallback' ? (entry.fallback || 'classical DSP') : null,
        reason: errMsg,
      });
    }
  }

  return modelStatus;
}

async function resolveProviders(providers) {
  if (_isAndroidWebView) return ['wasm'];
  const eps = [];
  for (const p of providers) {
    if (p === 'webgpu') {
      try {
        const adapter = await navigator?.gpu?.requestAdapter();
        if (adapter) eps.push('webgpu');
      } catch { /* WebGPU unavailable */ }
    } else if (p === 'wasm') {
      eps.push('wasm');
    }
  }
  if (eps.length === 0) eps.push('wasm');
  return eps;
}

async function createSessionWithFallback(modelUrl, expectedSha256, executionProviders = ['webgpu', 'wasm']) {
  // A pinned model is never compiled from an unverified URL. Infrastructure
  // failure is a load failure (optional-stage fallback), not an integrity bypass.
  let modelData = null;
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256)) throw new Error(`No SHA-256 pin for ${modelUrl}`);
  if (typeof fetch === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error(`SHA-256 verification unavailable for ${modelUrl}`);
  }
  const resp = await fetch(modelUrl);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${modelUrl}`);
  const buffer = await resp.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const actual = Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
  if (actual !== expectedSha256.toLowerCase()) throw new Error(`SHA-256 mismatch for ${modelUrl}: expected ${expectedSha256}, got ${actual}`);
  modelData = buffer;

  const source = modelData !== null ? modelData : modelUrl;
  const canUseWebGpu = Array.isArray(executionProviders) && executionProviders.includes('webgpu');
  if (canUseWebGpu) {
    try {
      // WebGPU alone. A combined provider list can succeed on WASM and still
      // look like a GPU session. Local inference only, no cloud.
      const session = await ort.InferenceSession.create(source, {
        executionProviders: ['webgpu'],
        graphOptimizationLevel: 'all',
      });
      return { session, provider: 'webgpu' };
    } catch (err) {
      console.warn('[ml-worker] WebGPU session creation failed, falling back to WASM:', err?.message || err);
    }
  }

  {
    // EP: WebGPU primary, WASM fallback — local inference only, no cloud.
    const session = await ort.InferenceSession.create(source, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    return { session, provider: 'wasm' };
  }
}

async function warmupSession(modelId, session) {
  if (!session || typeof session.run !== 'function') return;
  if (modelId === 'demucs' || modelId === 'demucs-v4') return;

  // Bug #7 fix: bsrnn_complex expects [1, 4, halfBins, timeFrames] — generic [1, numBins] throws
  if (modelId === 'bsrnn_complex' || modelId === 'bsrnn_vocals_complex') {
    const halfBins   = currentHalfN;
    const timeFrames = 32;
    const dummyInput = new ort.Tensor('float32',
      new Float32Array(4 * halfBins * timeFrames),
      [1, 4, halfBins, timeFrames]
    );
    try {
      await session.run({ input: dummyInput });
    } catch (e) {
      console.warn('[ml-worker] bsrnn_complex warmup failed:', e.message);
    }
    return;
  }

  try {
    const size = currentNumBins;
    const dims = [1, currentNumBins];
    const input = new ort.Tensor('float32', new Float32Array(size), dims);
    await session.run({ input });
  } catch (err) {
    console.warn('[ml-worker] warm-up skipped', {
      modelId,
      reason: String(err && err.message ? err.message : err),
    });
  }
}

// ── 4. SAB polling loop (50 Hz) ───────────────────────────────────────────────
function startPollLoop() {
  pollTimer = setInterval(pollOnce, 20);
}

async function pollOnce() {
  if (!flagsIn || !flagsOut) return;
  // In-flight guard: setInterval does not await async callbacks, so multiple
  // pollOnce() calls can overlap when ONNX inference takes >20 ms. Without this
  // guard, a slow inference round could overwrite a newer mask with a stale one.
  if (_pollInFlight) return;

  // SAB protocol: flagsIn[0] = frame counter incremented by worklet via Atomics.add.
  // Worklet checks flagsOut[0] (writeGen) != flagsOut[1] (readGen) to detect a new mask.
  const currentFrame = Atomics.load(flagsIn, 0);
  if (currentFrame === _lastPollFrame) return; // no new frame
  _lastPollFrame = currentFrame;

  // subarray() is a zero-copy view — copy out before any await.
  const magnitudes = new Float32Array(inputView.subarray(0, currentNumBins));
  // Prefer live SAB PCM region written by worklet; fall back to last postMessage chunk
  const pcmChunk = pcmView ? new Float32Array(pcmView) : latestPcmChunk;

  _pollInFlight = true;
  try {
    const mask = await buildMask(magnitudes, pcmChunk);
    outputView.set(mask.subarray(0, currentNumBins));
    // Bug #1 fix: increment writeGen (slot[0]) — worklet detects mask by slot[0] != slot[1]
    Atomics.add(flagsOut, 0, 1);
  } catch (err) {
    // Don't poison the poll loop — log and let worklet fall back to bypass mag.
    console.warn('[ml-worker] pollOnce buildMask failed:', err?.message || err);
  } finally {
    _pollInFlight = false;
  }
}

// ── 5. Combined mask inference pipeline ──────────────────────────────────────
// Reusable mask buffer — avoids one Float32Array allocation per inference call.
let _maskBuffer = null;
// Reusable 3-bin smoothing scratch — avoids a full-spectrum Float32Array
// allocation per applyWienerFilter() call (~400KB/s GC churn at 50 Hz).
let _smoothBuffer = null;

const SILERO_SR    = 16000;
const SILERO_CHUNK = 512;
const SILERO_CONTEXT = 64;
let _vadContext = new Float32Array(SILERO_CONTEXT);

// Run silero_vad.onnx with correct inputs: raw PCM + recurrent state + sr.
// Silero VAD expects float32 PCM samples (not magnitudes). We downsample from
// the Web Audio context rate (typically 48 kHz) to 16 kHz via simple decimation,
// then pass a 512-sample window with the stateful h/c tensors from the previous call.
async function runSileroVAD(vadSess, pcmChunk, audioSrHz) {
  const step = Math.max(1, Math.round((audioSrHz || SILERO_SR) / SILERO_SR));
  const samples = new Float32Array(SILERO_CHUNK);
  if (pcmChunk && pcmChunk.length > 0) {
    // Bug #4 fix: 3-tap FIR low-pass [0.25, 0.5, 0.25] before decimation to attenuate
    // content above the new Nyquist (srcRate/2/step) that would alias into the baseband.
    // Skipped when step=1 (source already at 16 kHz) to avoid unnecessary smoothing.
    const take = Math.min(SILERO_CHUNK, Math.floor(pcmChunk.length / step));
    for (let i = 0; i < take; i++) {
      const j = i * step;
      if (step > 1) {
        const prev = j > 0 ? pcmChunk[j - 1] : pcmChunk[j];
        const next = j < pcmChunk.length - 1 ? pcmChunk[j + 1] : pcmChunk[j];
        samples[i] = 0.25 * prev + 0.5 * pcmChunk[j] + 0.25 * next;
      } else {
        samples[i] = pcmChunk[j];
      }
    }
  }
  if (!_vadState) _vadState = new Float32Array(2 * 1 * 128); // zero-init h,c
  const framed = new Float32Array(SILERO_CONTEXT + SILERO_CHUNK);
  framed.set(_vadContext, 0); framed.set(samples, SILERO_CONTEXT);
  _vadContext = samples.slice(SILERO_CHUNK - SILERO_CONTEXT);
  const inputTensor = new ort.Tensor('float32', framed, [1, SILERO_CONTEXT + SILERO_CHUNK]);
  const stateTensor = new ort.Tensor('float32', _vadState, [2, 1, 128]);
  // BigInt64Array for the sr scalar — required by silero_vad.onnx opset
  const srData   = typeof BigInt64Array !== 'undefined'
    ? BigInt64Array.from([BigInt(SILERO_SR)])
    : new Int32Array([SILERO_SR]);
  const srTensor = new ort.Tensor(typeof BigInt64Array !== 'undefined' ? 'int64' : 'int32', srData, []);
  const result = await vadSess.run({ input: inputTensor, state: stateTensor, sr: srTensor });
  // Keep state only when the model returns it (stubs / mocks may omit stateN)
  if (result.stateN && result.stateN.data) {
    _vadState = new Float32Array(result.stateN.data);
  }
  return Number(result.output.data[0]);
}

async function buildMask(magnitudes, pcmChunk = null) {
  const numBins = magnitudes.length;
  // Grow buffer only when numBins increases (rare); reuse otherwise.
  if (!_maskBuffer || _maskBuffer.length < numBins) {
    _maskBuffer = new Float32Array(numBins);
  }
  const mask = _maskBuffer.subarray(0, numBins);
  mask.fill(1.0);

  const fallbackVAD = runVADFallback(magnitudes);

  // VAD gate — silero_vad.onnx requires PCM samples + recurrent state + sr.
  // runSileroVAD() handles downsampling from the context rate to 16 kHz.
  const vadSess = sessions['vad'] || sessions['silero-vad'] || sessions['vad_int8'];
  let hasModelVAD = false;
  let isVoice = fallbackVAD.isVoice;
  if (vadSess && allowedStages >= 5) {
    try {
      const prob = await runSileroVAD(vadSess, pcmChunk, currentSampleRate);
      hasModelVAD = true;
      isVoice = prob >= 0.5;
      const gate = Math.max(0, prob * 2 - 0.5);
      for (let k = 0; k < numBins; k++) mask[k] *= gate;
    } catch (e) {
      console.warn('[ml-worker] vad error:', e.message);
    }
  }
  if (!hasModelVAD && vadModelMissing && !vadMissingWarned) {
    vadMissingWarned = true;
    console.warn('[ml-worker] Silero VAD unavailable, fallback VAD enabled');
  }
  if (!isVoice) {
    const nonVoiceMask = 1 / Math.max(1, Number(runtimeParams.nonVoiceSuppression) || 2);
    for (let k = 0; k < numBins; k++) mask[k] *= nonVoiceMask;
  }

  if (!warmupComplete) {
    updateNoiseProfile(magnitudes);
    // Ramp mask from near-silence up to full passthrough over the warmup
    // window instead of clamping to 0. Users previously heard ~1.8s of dead
    // silence before the noise profile was considered converged.
    const ramp = Math.min(1, noiseFrames / NOISE_WARMUP_FRAMES);
    const rampGain = 0.05 + 0.95 * ramp * ramp;
    for (let k = 0; k < numBins; k++) mask[k] *= rampGain;
    return mask;
  }

  applyWienerFilter(magnitudes, mask, isVoice);

  // Demucs v4 vocal separation mask
  const demucsSess = sessions['demucs'] || sessions['demucs-v4'];
  if (demucsSess && allowedStages >= 10 && pcmChunk && pcmChunk.length > 0) {
    try {
      const demucsIn = new ort.Tensor('float32', pcmChunk, [1, 1, pcmChunk.length]);
      const result = await demucsSess.run({ input: demucsIn });
      const vocalMask = result.vocal_mask?.data || result.output?.data || null;
      if (vocalMask) for (let k = 0; k < numBins; k++) {
        mask[k] = Math.min(mask[k], Math.max(0, vocalMask[k]));
      }
    } catch (e) {
      console.warn('[ml-worker] demucs error:', e.message);
    }
  } else if (demucsSess && allowedStages >= 10) {
    // Intentional no-op: never feed magnitude spectra to Demucs.
    // Unity mask is safer than invalid spectral approximation.
    if (!demucsPcmMissingWarned) {
      demucsPcmMissingWarned = true;
      console.warn('[ml-worker] Demucs skipped: PCM chunk unavailable; using unity fallback');
    }
  }

  // BSRNN band-split vocal separation mask.
  // Shipped spectral heads were trained on frame-max normalised magnitudes
  // and applied as mask^0.5 (ModelManifest). A following RNNoise head uses
  // chainMaskExponent 0.15 so the product does not erase fricatives.
  let bsrnnApplied = false;
  const bsrnnSess = sessions['bsrnn'] || sessions['bsrnn_vocals'];
  if (bsrnnSess && allowedStages >= 10) {
    try {
      const normMag = frameMaxNormalize(magnitudes);
      const bsrnnIn = new ort.Tensor('float32', normMag, [1, numBins]);
      const result = await bsrnnSess.run({ input: bsrnnIn });
      const vocalMask = result.vocal_mask?.data || result.output?.data || null;
      if (vocalMask && vocalMask.length >= numBins) {
        for (let k = 0; k < numBins; k++) {
          mask[k] = Math.min(mask[k], maskPow(vocalMask[k], 0.5));
        }
        bsrnnApplied = true;
      }
    } catch (e) {
      console.warn('[ml-worker] bsrnn error:', e.message);
      publishModelStatus('fallback', 'bsrnn_vocals', { using: 'classical DSP', reason: e.message });
    }
  }

  // RNNoise residual noise suppression
  if (sessions['rnnoise'] && allowedStages >= 8) {
    try {
      const normMag = frameMaxNormalize(magnitudes);
      const rnIn   = new ort.Tensor('float32', normMag, [1, numBins]);
      const result = await sessions['rnnoise'].run({ input: rnIn });
      const rnMask = result.output.data;
      const exponent = bsrnnApplied ? 0.15 : 0.5;
      for (let k = 0; k < numBins; k++) {
        mask[k] *= Math.max(0.01, maskPow(rnMask[k], exponent));
      }
    } catch (e) {
      console.warn('[ml-worker] rnnoise error:', e.message);
      publishModelStatus('fallback', 'rnnoise', { using: 'spectral cleanup', reason: e.message });
    }
  }

  // VoiceFixer harmonic restoration (ENTERPRISE only)
  if (sessions['voicefixer'] && allowedStages >= 14) {
    try {
      const vfIn   = new ort.Tensor('float32', magnitudes, [1, numBins]);
      const result = await sessions['voicefixer'].run({ input: vfIn });
      const vfGain = result.gain.data;
      for (let k = 0; k < numBins; k++) {
        mask[k] = mask[k] * (0.5 + 0.5 * Math.min(2, vfGain[k]));
      }
    } catch (e) {
      console.warn('[ml-worker] voicefixer error:', e.message);
    }
  }

  // Final safety pass: clamp all values to [0, 1]; replace NaN/Inf with 1 (passthrough)
  for (let k = 0; k < numBins; k++) {
    const v = mask[k];
    mask[k] = (Number.isFinite(v) && v >= 0) ? Math.min(v, 1) : 1;
  }

  return mask;
}

function runVADFallback(magnitudes) {
  let sum = 0;
  let voiceBand = 0;
  const voiceLo = Math.round((300 / (currentFFTSize / 2)) * (magnitudes.length - 1));
  const voiceHi = Math.round((3400 / (currentFFTSize / 2)) * (magnitudes.length - 1));
  for (let k = 0; k < magnitudes.length; k++) {
    const e = magnitudes[k] * magnitudes[k];
    sum += e;
    if (k >= voiceLo && k <= voiceHi) voiceBand += e;
  }
  const totalRMS = Math.sqrt(sum / Math.max(1, magnitudes.length));
  const energyRatio = voiceBand / Math.max(sum, 1e-9);
  const rmsScore = Math.max(0, Math.min(1, (totalRMS - VAD_FALLBACK_RMS_BASELINE) / VAD_FALLBACK_RMS_RANGE));
  const ratioScore = Math.max(0, Math.min(1, (energyRatio - VAD_FALLBACK_RATIO_BASELINE) / VAD_FALLBACK_RATIO_RANGE));
  const rawScore = VAD_FALLBACK_BLEND_RMS * rmsScore + VAD_FALLBACK_BLEND_RATIO * ratioScore;
  speechConfidence = speechConfidence * 0.85 + rawScore * 0.15;
  speechStreak = speechConfidence > 0.6 ? speechStreak + 1 : Math.max(0, speechStreak - 1);
  return { isVoice: speechStreak >= 3, speechConfidence };
}

function updateNoiseProfile(magnitudes) {
  if (!noiseProfile || noiseProfile.length !== magnitudes.length) {
    noiseProfile = new Float32Array(magnitudes.length);
    noiseFrames = 0;
    warmupComplete = false;
  }
  let sumSq = 0;
  for (let k = 0; k < magnitudes.length; k++) sumSq += magnitudes[k] * magnitudes[k];
  // Seed with a conservative broadband estimate so warmup starts suppressing
  // immediately instead of passing near-raw noise during early frames.
  const broadbandSeed = Math.sqrt(sumSq / Math.max(1, magnitudes.length)) * NOISE_SEED_SCALE + 1e-6;
  const alpha = noiseFrames < 5 ? 0.5 : 0.92;
  for (let k = 0; k < magnitudes.length; k++) {
    if (noiseFrames === 0) noiseProfile[k] = broadbandSeed;
    noiseProfile[k] = alpha * noiseProfile[k] + (1 - alpha) * magnitudes[k];
  }
  noiseFrames++;
  if (noiseFrames >= NOISE_WARMUP_FRAMES) warmupComplete = true;
}

function applyWienerFilter(magnitudes, mask, isVoice) {
  updateNoiseProfile(magnitudes);
  const spectralFloor = Math.max(0.001, Math.min(0.05, Number(runtimeParams.spectralFloor) || 0.005));
  const forensicMode = !!runtimeParams.forensicMode;
  const noiseReduce = Math.max(0, Math.min(1, Number(runtimeParams.noiseReduce) || 0.7));
  // For forensic mode with very low floor, allow stronger subtraction.
  // Otherwise keep alpha capped for voice quality to reduce musical noise.
  const alphaCap = (forensicMode && spectralFloor < FORENSIC_ALPHA_FLOOR_THRESHOLD)
    ? ALPHA_CAP_FORENSIC
    : ALPHA_CAP_DEFAULT;
  const alpha = Math.min(alphaCap, 1.0 + noiseReduce);

  for (let k = 0; k < magnitudes.length; k++) {
    const signalPow = magnitudes[k] * magnitudes[k];
    const noisePow = Math.max(1e-12, noiseProfile[k] * noiseProfile[k] * alpha);
    const snr = Math.min(SNR_MAX, signalPow / noisePow);
    const gain = snr / (snr + 1.0);
    mask[k] *= Math.max(spectralFloor, Math.min(1, gain));
  }

  // 3-bin moving-average smoothing reduces isolated spectral holes (musical noise).
  // Boundary-unrolled to avoid per-bin Math.max/Math.min; buffer is cached.
  const len = mask.length;
  if (!_smoothBuffer || _smoothBuffer.length < len) _smoothBuffer = new Float32Array(len);
  const smooth = _smoothBuffer;
  if (len > 0) {
    smooth[0] = len > 1 ? (mask[0] + mask[0] + mask[1]) / 3 : mask[0];
    const last = len - 1;
    for (let k = 1; k < last; k++) smooth[k] = (mask[k - 1] + mask[k] + mask[k + 1]) / 3;
    if (last > 0) smooth[last] = (mask[last - 1] + mask[last] + mask[last]) / 3;
  }
  const voiceFloor = isVoice ? spectralFloor : Math.min(1, spectralFloor * runtimeParams.nonVoiceSuppression);
  for (let k = 0; k < len; k++) {
    const s = smooth[k];
    mask[k] = s > 1 ? 1 : (s < voiceFloor ? voiceFloor : s);
  }
}
