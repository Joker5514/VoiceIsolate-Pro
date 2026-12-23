/**
 * ModelManifest.js - Single Source of Truth for ONNX Models
 *
 * This is the ONLY place where model URLs, hashes, and metadata should be defined.
 * Do NOT create duplicate model registries elsewhere.
 *
 * All workers (MLWorker.js, legacy ml-worker.js) should reference this manifest.
 *
 * VoiceIsolate Pro — Canonical ML Model Manifest (Layer 1: Core)
 *
 * Single source of truth for every ONNX model the pipeline may execute:
 * delivery URL, size, expected SHA-256 integrity hash, and I/O contract.
 *
 * MLWorker.js receives entries from this manifest via its `init` message
 * (classic workers cannot import ES modules) — never duplicate this data.
 *
 * Both shipped models are trained spectral-mask networks committed to the
 * repo under public/app/models/ (provenance and training notes live in
 * public/app/models/models-manifest.json). They share one inference
 * contract enforced by MLWorker's 'spectral-mask' strategy:
 *
 *   input  'input'  float32 [batch, 2049]  — STFT magnitude frames
 *                                            (fft 4096, hop 1024, Hann, 48 kHz)
 *   output 'output' float32 [batch, 2049]  — sigmoid mask in [0, 1],
 *                                            multiplied into the complex
 *                                            spectrum before the inverse STFT
 *
 * INTEGRITY: `sha256` is the lowercase hex digest of the .onnx file and is
 * verified by MLWorker before a session is created. Recompute when swapping
 * a binary:
 *   node -e "const c=require('crypto'),f=require('fs');console.log(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))" public/app/models/<file>.onnx
 * A `null` hash disables verification, logs a loud warning, and is tolerated
 * ONLY in development (see CLAUDE.md §3). Shipped entries must stay pinned.
 *
 * Pure data module: no DOM, no Web Audio, no I/O, no side effects.
 */
'use strict';

import { hashString128 } from './content-hash.js';

export const MODEL_MANIFEST = Object.freeze({
  // ── Voice Activity Detection ──────────────────────────────────────────
  vad: Object.freeze({
    id: 'vad',
    name: 'Silero VAD',
    task: 'voice-activity-detection',
    url: '/app/models/silero_vad.onnx',
    sizeBytes: 2327524,
    quantization: 'fp32',
    sha256: '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3',
    strategy: 'vad',
    sampleRate: 16000, // Silero VAD operates at 16kHz
    license: 'MIT',
    backend: 'onnxruntime-web (webgpu -> wasm)',
    fallback: 'SoftVad energy + zero-crossing classical detector',
    io: Object.freeze({
      input: 'input',
      output: 'output',
    }),
  }),

  vad_int8: Object.freeze({
    id: 'vad_int8',
    name: 'Silero VAD (INT8 Quantized)',
    task: 'voice-activity-detection',
    url: '/app/models/silero_vad_int8.onnx',
    sizeBytes: 2376297,
    quantization: 'int8',
    sha256: '16748abf8870b6e380fb3c56b662e2fd565504d28c30e6159a27017a569c8b05',
    strategy: 'vad',
    sampleRate: 16000,
    license: 'MIT',
    backend: 'onnxruntime-web (wasm-int8)',
    fallback: 'vad (fp32) or SoftVad classical detector',
    io: Object.freeze({
      input: 'input',
      output: 'output',
    }),
  }),

  // ── Noise Suppression ─────────────────────────────────────────────────
  rnnoise: Object.freeze({
    id: 'rnnoise',
    name: 'BiGRU Noise Suppressor',
    task: 'noise-suppression',
    url: '/app/models/rnnoise_suppressor.onnx',
    sizeBytes: 2027576,
    quantization: 'fp32',
    sha256: '0bc4319f433f9b19411cbc1727f0b6eab83b3ccb89825d8229cbb28ccc3b62b6',
    /**
     * Startup self-test pin (LM Arena fix session 3, LOCAL 2026-11-25).
     * Fixture: scripts/quality/model-self-test.cjs — white-5db (seed 41)
     * first 1 s (48000 samples) through the landing path; the pin is the
     * sha256 of the clean-output Float32Array bytes, measured in Node/WASM.
     * wasmMaxAbsDiff 0 = two runs bit-identical on this provider; re-measure
     * if the provider or threading changes. No webgpuMaxAbsDiff is pinned:
     * no WebGPU provider exists in this VM, so a WebGPU reference cannot be
     * measured here — do not invent one.
     */
    selfTest: Object.freeze({
      fixtureId: 'selftest-white-1s-v1',
      expectedOutputSha256: 'ad4b995122e7d7a137890c29ec9adb755d373810325adcff584ac30a2d1955a4',
      wasmMaxAbsDiff: 0,
    }),
    /**
     * In-worker startup self-test pin (ML-02, LOCAL 2026-11-25).
     * Fixture: MLWorker.workerSelfTestFixture — 1 s deterministic white
     * noise (mulberry32 seed 41, amplitude 0.1) through the worker's own
     * self-test path (hum filter + fused chain, processingConfig null).
     * The pin is the sha256 of the clean-output Float32Array bytes,
     * measured in Node/WASM (single thread) via the 'self-test' message;
     * two fresh workers produced bit-identical hashes. The S3 pin above
     * stays as the independent external check on a different fixture.
     * No WebGPU pin: WebGPU runs are not bit-pinned (see runWorkerSelfTest).
     */
    workerSelfTest: Object.freeze({
      fixtureId: 'worker-selftest-noise-1s-v1',
      expectedOutputSha256: '3149a069cf9fdd747aba7545ecd57ec266e1d3603145d52733294925beecd4e6',
    }),
    /** Inference strategy: STFT magnitude → mask → masked iSTFT overlap-add. */
    strategy: 'spectral-mask',
    fftSize: 4096,
    hopSize: 1024,
    bins: 2049,
    maxBatchFrames: 96,
    sampleRate: 48000,
    license: 'BSD-3-Clause-Derived (first-party spectral export)',
    backend: 'onnxruntime-web (webgpu -> wasm)',
    fallback: 'SpectralCleanup minimum-statistics classical noise reduction',
    /**
     * Inference calibration, measured by scripts/quality (docs/guides/AUDIO_QUALITY.md):
     * inputNormalization — the network was trained on magnitude frames scaled
     *   to a per-frame peak of 1 (scripts/export_onnx_models.py); feed the same.
     * maskExponent — the sigmoid mask is applied as mask^p. p = 0.5 halves the
     *   mask's attenuation in dB; on held-out recorded speech it raised SI-SDR
     *   in every tested condition, at the cost of less noise-only suppression.
     * chainMaskExponent — exponent when this head follows another head in a
     *   fused chain (Maximum Isolation: bsrnn_vocals → rnnoise). The product
     *   bsrnn^0.5 · rnnoise^0.5 cut fricatives ~31 dB and speech level 6–10 dB
     *   on the quality fixtures; rnnoise^0.15 raised SI-SDR, speech level and
     *   fricative level on every speech fixture (fricatives ≈ -12 dB) while
     *   noise-only suppression fell from 17.7 to 9.8 dB. Higher exponents
     *   (0.65) lowered every speech metric.
     */
    inputNormalization: 'frame-max',
    maskExponent: 0.5,
    chainMaskExponent: 0.15,
    io: Object.freeze({
      input: 'input',                // [batch, 2049] Float32 magnitudes
      output: 'output',              // [batch, 2049] Float32 mask (sigmoid)
    }),
  }),

  // ── Source Separation ─────────────────────────────────────────────────
  demucs: Object.freeze({
    id: 'demucs',
    name: 'Demucs v4 (Quantized)',
    task: 'source-separation',
    url: '/app/models/demucs_v4_quantized.onnx',
    sizeBytes: 148932181,
    quantization: 'int8',
    // Not shipped in the default git tree (~84–149 MB). Drop the ONNX under
    // public/app/models/ to enable. Engineer default chain uses BSRNN only.
    delivery: 'optional',
    optional: true,
    shipped: false,
    sha256: '19be0f2c8e617e5ee2da0c2861f2f96e1a7f656ebf4b696b485e16f64b3bdac2',
    strategy: 'waveform',
    sampleRate: 44100,
    segmentSamples: 344520,
    license: 'MIT',
    backend: 'onnxruntime-web (webgpu -> wasm)',
    fallback: 'bsrnn_vocals (shipped Band-Split RNN vocal separator)',
    /**
     * Machine-readable substitute for the human `fallback` string above.
     * CapabilityRegistry.resolveModelChain replaces an unavailable
     * 'demucs' with this id. The human string stays as the display text.
     */
    fallbackModelId: 'bsrnn_vocals',
    io: Object.freeze({
      input: 'input',
      output: 'output',
    }),
  }),

  bsrnn_vocals: Object.freeze({
    id: 'bsrnn_vocals',
    name: 'Band-Split RNN Vocal Extractor',
    task: 'vocal-separation',
    url: '/app/models/bsrnn_vocals.onnx',
    sizeBytes: 3870554,
    quantization: 'fp32',
    sha256: '7edd7c51962e21086841b6c65ec1304deed75555e1bb05d64ec7c134a39c8141',
    /**
     * Startup self-test pin (LM Arena fix session 3, LOCAL 2026-11-25).
     * Fixture: scripts/quality/model-self-test.cjs — white-5db (seed 41)
     * first 1 s (48000 samples) through the landing path; the pin is the
     * sha256 of the clean-output Float32Array bytes, measured in Node/WASM.
     * wasmMaxAbsDiff 0 = two runs bit-identical on this provider; re-measure
     * if the provider or threading changes. No webgpuMaxAbsDiff is pinned:
     * no WebGPU provider exists in this VM, so a WebGPU reference cannot be
     * measured here — do not invent one.
     */
    selfTest: Object.freeze({
      fixtureId: 'selftest-white-1s-v1',
      expectedOutputSha256: '1841bfe8fd443de18b863dc35e87aafec92aeb295875be61f07172c74f0c3f5d',
      wasmMaxAbsDiff: 0,
    }),
    /**
     * In-worker startup self-test pin (ML-02, LOCAL 2026-11-25).
     * Fixture: MLWorker.workerSelfTestFixture — 1 s deterministic white
     * noise (mulberry32 seed 41, amplitude 0.1) through the worker's own
     * self-test path (hum filter + fused chain, processingConfig null).
     * The pin is the sha256 of the clean-output Float32Array bytes,
     * measured in Node/WASM (single thread) via the 'self-test' message;
     * two fresh workers produced bit-identical hashes. The S3 pin above
     * stays as the independent external check on a different fixture.
     * No WebGPU pin: WebGPU runs are not bit-pinned (see runWorkerSelfTest).
     */
    workerSelfTest: Object.freeze({
      fixtureId: 'worker-selftest-noise-1s-v1',
      expectedOutputSha256: '5c96c051d7f64485e6efb1aa4ffd0c08aacdaac1969102c7eb04637b88a6465d',
    }),
    /** Inference strategy: STFT magnitude → mask → masked iSTFT overlap-add. */
    strategy: 'spectral-mask',
    fftSize: 4096,
    hopSize: 1024,
    bins: 2049,
    // Larger base batches cut session.run overhead (effectiveBatchFrames multiplies further).
    maxBatchFrames: 128,
    sampleRate: 48000,
    license: 'First-Party-Weights (Band-Split RNN spectral export)',
    backend: 'onnxruntime-web (webgpu -> wasm)',
    fallback: 'Engineer DSP fallback (dsp-worker.js spectral subtraction)',
    /**
     * Inference calibration, measured by scripts/quality (docs/guides/AUDIO_QUALITY.md):
     * inputNormalization — the network was trained on magnitude frames scaled
     *   to a per-frame peak of 1 (scripts/export_onnx_models.py); feed the same.
     * maskExponent — the sigmoid mask is applied as mask^p. p = 0.5 halves the
     *   mask's attenuation in dB; on held-out recorded speech it raised SI-SDR
     *   in every tested condition, at the cost of less noise-only suppression.
     */
    inputNormalization: 'frame-max',
    maskExponent: 0.5,
    io: Object.freeze({
      input: 'input',                // [batch, 2049] Float32 magnitudes
      output: 'output',              // [batch, 2049] Float32 vocal mask
    }),
  }),

  bsrnn_complex: Object.freeze({
    id: 'bsrnn_complex',
    name: 'Band-Split RNN Vocal Extractor (Complex Spectrogram)',
    task: 'vocal-separation',
    url: '/app/models/bsrnn_vocals_complex.onnx',
    sizeBytes: null, // TODO: measure actual file size when model is exported
    quantization: 'fp32',
    delivery: 'optional',
    optional: true,
    shipped: false,
    // TODO: Model file not yet available (future use for offline processing).
    // Export using scripts/export_bsrnn_onnx.py with complex spectrogram output, then compute hash:
    // node -e "const c=require('crypto'),f=require('fs');console.log(c.createHash('sha256').update(f.readFileSync(process.argv[1])).digest('hex'))" public/app/models/bsrnn_vocals_complex.onnx
    sha256: null,
    /** 4D complex-spectrogram BSRNN (pretrained crlandsc/bsrnn-vocals).
     * Offline-only: consumed by offline-processor.js. NOT loaded by the
     * real-time worklet path. Geometry follows scripts/export_bsrnn_onnx.py
     * (N_FFT 2048 → 1025 bins, hop 1024, 44.1 kHz), not the 4096-point
     * contract of the shipped spectral-mask models. */
    strategy: 'complex-spectrogram',
    fftSize: 2048,
    hopSize: 1024,
    bins: 1025,
    sampleRate: 44100,
    license: 'MIT (unshipped)',
    backend: 'onnxruntime-web (offline-only)',
    fallback: 'bsrnn_vocals (4096-point shipped spectral-mask model)',
    io: Object.freeze({
      input: 'input',   // 4D complex spectrogram tensor
      output: 'output', // 4D complex spectrogram tensor
    }),
  }),

  // ── Speech enhancement: DeepFilterNet3 (Schröter et al., MIT / Apache-2.0) ──
  // The upstream ONNX export is three graphs; each part is an ordinary pinned
  // file. Only the composite `deepfilternet3` entry is selectable in a chain.
  // Source: Rikorose/DeepFilterNet models/DeepFilterNet3_onnx.tar.gz.
  dfn3_enc: Object.freeze({
    id: 'dfn3_enc',
    name: 'DeepFilterNet3 encoder',
    task: 'speech-enhancement-part',
    url: '/app/models/dfn3_enc.onnx',
    sizeBytes: 1954042,
    quantization: 'fp32',
    sha256: '7c5399d3da8a50ebef1c1a0ae421b33376aa5e45d0e92df16da7e83c9c131916',
    strategy: 'deepfilternet-part',
    /** Named graph inputs / outputs (comma-separated); fed by DeepFilterNet.js. */
    io: Object.freeze({ input: 'feat_erb,feat_spec', output: 'e0,e1,e2,e3,emb,c0,lsnr' }),
    license: 'MIT OR Apache-2.0',
  }),
  dfn3_erb_dec: Object.freeze({
    id: 'dfn3_erb_dec',
    name: 'DeepFilterNet3 ERB decoder',
    task: 'speech-enhancement-part',
    url: '/app/models/dfn3_erb_dec.onnx',
    sizeBytes: 3292397,
    quantization: 'fp32',
    sha256: 'ab669a1d10afe20911728b33053a452071042317a90581092b325da7b2f9d895',
    strategy: 'deepfilternet-part',
    /** Named graph inputs / outputs (comma-separated); fed by DeepFilterNet.js. */
    io: Object.freeze({ input: 'emb,e3,e2,e1,e0', output: 'm' }),
    license: 'MIT OR Apache-2.0',
  }),
  dfn3_df_dec: Object.freeze({
    id: 'dfn3_df_dec',
    name: 'DeepFilterNet3 deep-filter decoder',
    task: 'speech-enhancement-part',
    url: '/app/models/dfn3_df_dec.onnx',
    sizeBytes: 3340803,
    quantization: 'fp32',
    sha256: '23114ce3b0f6464b763ee62f7bb8aab6b2a129a21eabd5bcfe59413db05f278a',
    strategy: 'deepfilternet-part',
    /** Named graph inputs / outputs (comma-separated); fed by DeepFilterNet.js. */
    io: Object.freeze({ input: 'emb,c0', output: 'coefs' }),
    license: 'MIT OR Apache-2.0',
  }),
  deepfilternet3: Object.freeze({
    id: 'deepfilternet3',
    name: 'DeepFilterNet3 Speech Enhancer',
    task: 'speech-enhancement',
    /**
     * Composite: no file of its own. MLWorker loads the three part sessions
     * and runs src/workers/DeepFilterNet.js (its own 960-point STFT/iSTFT,
     * a separate branch from the fused 4096-point spectral-mask chain).
     */
    composite: true,
    parts: Object.freeze({ enc: 'dfn3_enc', erb_dec: 'dfn3_erb_dec', df_dec: 'dfn3_df_dec' }),
    strategy: 'deepfilternet',
    fftSize: 960,
    hopSize: 480,
    sampleRate: 48000,
    license: 'MIT OR Apache-2.0',
    backend: 'onnxruntime-web (3-session composite, wasm/webgpu)',
    fallback: 'bsrnn_vocals spectral-mask chain (via EnhanceGuard)',
    /**
     * Startup self-test pin (LM Arena fix session 3, LOCAL 2026-11-25).
     * Same fixture as the spectral models; the pin is the sha256 of the
     * composite's clean output, measured in Node/WASM. The three part files
     * are hash-verified individually; this pin catches weight drift in the
     * assembled composite. wasmMaxAbsDiff 0 = two runs bit-identical.
     * No webgpuMaxAbsDiff is pinned (unmeasured — no WebGPU in this VM).
     */
    selfTest: Object.freeze({
      fixtureId: 'selftest-white-1s-v1',
      expectedOutputSha256: 'fa787daa4139857aa8a1c7173414a69060ca857f2915b69b0205103606c2ee52',
      wasmMaxAbsDiff: 0,
    }),
    /**
     * In-worker startup self-test pin (ML-02, LOCAL 2026-11-25).
     * Fixture: MLWorker.workerSelfTestFixture — 1 s deterministic white
     * noise (mulberry32 seed 41, amplitude 0.1) through the worker's own
     * self-test path (hum filter + assembled composite, processingConfig
     * null). The pin is the sha256 of the clean-output Float32Array bytes,
     * measured in Node/WASM (single thread) via the 'self-test' message;
     * two fresh workers produced bit-identical hashes. The S3 pin above
     * stays as the independent external check on a different fixture.
     * No WebGPU pin: WebGPU runs are not bit-pinned (see runWorkerSelfTest).
     */
    workerSelfTest: Object.freeze({
      fixtureId: 'worker-selftest-noise-1s-v1',
      expectedOutputSha256: 'e0975676404a8235e54bb9dcf6ea8520babdf06868ff4f6ae9e0d0a23a6bde82',
    }),
  }),


  // ── Best-workers swarm 2026-12-22 ─────────────────────────────────────
  ina_smn: Object.freeze({
    id: 'ina_smn', name: 'inaSpeechSegmenter SMN (router gate)',
    task: 'speech-music-noise-segmentation',
    url: '/app/models/ina_smn.onnx', sizeBytes: 3160252, quantization: 'fp32',
    sha256: '08ef663cf4164bce5018512df93acd564bb70dfeaa37995c09098cfcd214c8da',
    strategy: 'ina-segmenter', sampleRate: 16000, license: 'MIT', io: Object.freeze({ input: 'input', output: 'output' }),
    backend: 'onnxruntime-web (wasm)', delivery: 'repo_committed', shipped: true,
    fallback: 'HybridRoute spectral analysis (gate abstains)',
    source: 'https://github.com/ina-foss/inaSpeechSegmenter',
  }),
  gtcrn: Object.freeze({
    id: 'gtcrn', name: 'GTCRN cascade enhancer',
    task: 'speech-enhancement',
    url: '/app/models/gtcrn_simple.onnx', sizeBytes: 535190, quantization: 'fp32',
    sha256: 'b4718df6228e7bdf1a8a435cf98f838636eb2fd331acabf86ba87c5192ebcb87',
    strategy: 'gtcrn', sampleRate: 16000, license: 'MIT', io: Object.freeze({ input: 'mix', output: 'enh' }),
    backend: 'onnxruntime-web (wasm)', delivery: 'repo_committed', shipped: true,
    fallback: 'BSRNN stem unchanged (cascade passthrough, reported)',
    source: 'https://github.com/Xiaobin-Rong/gtcrn',
  }),
  htd_11k: Object.freeze({
    id: 'htd_11k', name: 'HTD_11k_Fast vocal separator (lazy opt-in)',
    task: 'vocal-separation',
    url: '/app/models/htd_11k_fp16.onnx', sizeBytes: 25962411,
    quantization: 'fp16-weights-fp32-io',
    sha256: '9e679e5b752f111ccb65410568702a594636b29575283d1d3bae9888abfa9902',
    strategy: 'htd11k', sampleRate: 44100, license: 'MIT', io: Object.freeze({ input: 'input', output: 'output' }), fftSize: 4096, hopSize: 1024, bins: 1024, segmentSamples: 343040, channels: 2,
    backend: 'onnxruntime-web (webgpu only; loud BSRNN fallback)',
    delivery: 'lazy-optin', optional: true, shipped: true,
    fallback: 'bsrnn_vocals (reported, never silent)',
    source: 'https://huggingface.co/KTibow/HTD_11k_Fast',
  }),

  // ── Speaker embedding (optional ECAPA) ────────────────────────────────
  // WeSpeaker voxceleb ECAPA-TDNN (C=512, 192-D, Apache-2.0), pinned to the
  // Hub commit below; the sha256 equals the Hub's own LFS digest. Not bundled
  // (25 MB): `pnpm models:fetch-ecapa` downloads and verifies it. When it is
  // absent or fails its pin, target-speaker enrollment uses the local mel
  // voiceprint (src/core/TargetSpeaker.js) instead.
  ecapa_tdnn: Object.freeze({
    id: 'ecapa_tdnn',
    name: 'ECAPA-TDNN Speaker Embedding (optional)',
    task: 'speaker-embedding',
    url: '/app/models/ecapa_tdnn.onnx',
    sizeBytes: 24861931,
    quantization: 'fp32',
    delivery: 'optional',
    optional: true,
    shipped: false,
    sha256: 'f901ae3571912bad4e11e157744cb8b7d77a0b46923b83c410bdbb6c77d69736',
    license: 'Apache-2.0',
    backend: 'onnxruntime-web (SpeakerEmbeddingWorker, wasm)',
    fallback: '24-D mel voiceprint (TargetSpeaker.js)',
    source: Object.freeze({
      repo: 'Wespeaker/wespeaker-voxceleb-ecapa-tdnn512',
      revision: '89426e111abc9ffcc40279baf808e087693c6e9b',
      file: 'voxceleb_ECAPA512.onnx',
    }),
    strategy: 'speaker-embedding',
    sampleRate: 16000,
    // Kaldi fbank: 80 mel bins, 25/10 ms, povey window, CMN per window.
    features: 'kaldi-fbank-80-cmn',
    embeddingDims: 192,
    io: Object.freeze({
      input: 'feats',       // [batch, frames, 80] Float32
      output: 'embs',       // [batch, 192] Float32
    }),
  }),

  // ── SAM-Audio ONNX (optional) — Android WebView / browser ORT path ─────
  // Place a verified SAM-Audio ONNX export at this path for on-device ORT.
  // Desktop prefers the Python local worker (real Meta weights). Without the
  // file, prompted isolation uses USM query priors (always local).
  sam_audio: Object.freeze({
    id: 'sam_audio',
    name: 'SAM-Audio (ONNX, optional)',
    task: 'prompted-source-separation',
    url: '/app/models/sam_audio.onnx',
    sizeBytes: null,
    quantization: 'fp16',
    delivery: 'optional',
    optional: true,
    shipped: false,
    sha256: null,
    strategy: 'sam-audio-onnx',
    sampleRate: 48000,
    license: 'SAM-License (unshipped)',
    backend: 'onnxruntime-web (or Electron Python SAM worker)',
    fallback: 'USM classical NMF + language-prior masks (UniversalSourceMatrix.js)',
    io: Object.freeze({
      input: 'input',
      output: 'output',
    }),
  }),

  // ── Universal / query-based source separation (optional AudioSep-class) ──
  // Weights are optional. When missing, USMNode falls back to classical NMF +
  // language-prior masks in src/core/UniversalSourceMatrix.js (always available).
  // Drop an ONNX export at the URL below and pin sha256 before shipping.
  universal_separator: Object.freeze({
    id: 'universal_separator',
    name: 'Universal Query Separator (AudioSep-class)',
    task: 'universal-source-separation',
    url: '/app/models/universal-separator.onnx',
    sizeBytes: null,
    quantization: 'fp32',
    delivery: 'optional',
    optional: true,
    shipped: false,
    sha256: null,
    strategy: 'universal-query',
    fftSize: 4096,
    hopSize: 1024,
    bins: 2049,
    maxBatchFrames: 64,
    sampleRate: 48000,
    license: 'Apache-2.0 (unshipped)',
    backend: 'onnxruntime-web (USMWorker, wasm)',
    fallback: 'USM classical NMF + language-prior masks (UniversalSourceMatrix.js)',
    io: Object.freeze({
      // Expected when a real AudioSep-class ONNX is provided:
      //   audio  float32 [1, T]  and/or  mag [batch, 2049]
      //   query  optional text embedding path handled inside the graph
      //   masks  float32 [K, frames, bins] or [K, T]
      input: 'input',
      output: 'output',
    }),
  }),
});

/**
 * Bump when MLWorker's reconstruction changes the stems produced from
 * unchanged model bytes (framing, padding, mask application). Stem caches key
 * on it, so a release that changes inference never replays old stems.
 */
export const INFERENCE_REVISION = 'ir3-mains-hum-notch';

/**
 * Identity of everything in a model chain that changes its stems: the ordered
 * ids, each model's pinned sha256 (or size when unpinned), its inference
 * calibration and {@link INFERENCE_REVISION}. Unknown ids are kept verbatim so
 * a typo still yields a distinct, stable key.
 * @param {string[]} modelIds
 * @returns {string}
 */
export function modelChainRevision(modelIds = []) {
  const parts = (modelIds || []).map((id) => {
    const e = MODEL_MANIFEST[id];
    if (!e) return `${id}:unknown`;
    return [
      id,
      e.parts
        ? Object.values(e.parts).map((p) => MODEL_MANIFEST[p]?.sha256 || `${p}-unpinned-${MODEL_MANIFEST[p]?.sizeBytes ?? 'na'}`).join('+')
        : (e.sha256 || `unpinned-${e.sizeBytes ?? 'na'}`),
      e.inputNormalization || 'raw',
      e.maskExponent ?? 1,
      e.chainMaskExponent ?? '',
      e.fftSize ?? '',
      e.hopSize ?? '',
      e.strategy || '',
      e.sampleRate ?? '',
      e.bins ?? '',
      e.segmentSamples ?? '',
    ].join(':');
  });
  return `${INFERENCE_REVISION}-${hashString128(parts.join('|')).slice(0, 16)}`;
}

/** Stable list of model ids. */
export const MODEL_IDS = Object.freeze(Object.keys(MODEL_MANIFEST));

/**
 * Look up a manifest entry, throwing on unknown ids so typos fail fast.
 * @param {string} id
 * @returns {(typeof MODEL_MANIFEST)[keyof typeof MODEL_MANIFEST]}
 */
export function getModel(id) {
  const entry = MODEL_MANIFEST[id];
  if (!entry) {
    throw new Error(
      `[VIP][ModelManifest] Unknown model '${id}'. Known: ${MODEL_IDS.join(', ')}`
    );
  }
  return entry;
}

/**
 * Validate a manifest entry's shape before sending it to MLWorker.
 * @param {object} entry
 * @returns {boolean}
 */
export function isValidEntry(entry) {
  // A composite (DeepFilterNet3) owns no file: it is valid when every part is.
  if (entry && entry.composite === true) {
    return Boolean(typeof entry.id === 'string' && entry.parts
      && Object.values(entry.parts).length > 0
      && Object.values(entry.parts).every((id) => MODEL_MANIFEST[id] && isValidEntry(MODEL_MANIFEST[id])));
  }
  return Boolean(
    entry &&
    typeof entry.id === 'string' &&
    typeof entry.url === 'string' && entry.url.startsWith('/') &&
    (entry.sizeBytes === null || (Number.isInteger(entry.sizeBytes) && entry.sizeBytes > 0)) &&
    (entry.sha256 === null || /^[0-9a-f]{64}$/.test(entry.sha256)) &&
    entry.io && typeof entry.io.input === 'string' && typeof entry.io.output === 'string'
  );
}

/**
 * Canonical optional-model predicate shared by integrity validators and
 * runtime capability displays (VIP-019).
 * @param {object} entry
 * @returns {boolean}
 */
export function isOptionalModelEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.shipped === false) return true;
  if (entry.optional === true && entry.shipped !== true) return true;
  if (entry.delivery === 'optional' && entry.shipped !== true) return true;
  return false;
}

/**
 * True when an entry is a composite model backed by `entry.parts`.
 * @param {object} entry
 * @returns {boolean}
 */
export function isCompositeModelEntry(entry) {
  return Boolean(entry && typeof entry === 'object' && entry.composite === true);
}

/**
 * True when an entry is an internal sub-graph part of a composite model
 * (e.g. `dfn3_enc`, `dfn3_erb_dec`, `dfn3_df_dec`).
 * @param {object} entry
 * @returns {boolean}
 */
export function isInternalPartEntry(entry) {
  return Boolean(entry && typeof entry === 'object' && String(entry.task || '').endsWith('-part'));
}

/**
 * Compute approximate byte size for a manifest entry (summing parts for
 * composite entries; returning null when size is unknown/unshipped).
 * @param {string} id
 * @param {object} [manifest]
 * @returns {number|null}
 */
export function effectiveModelSizeBytes(id, manifest = MODEL_MANIFEST) {
  const entry = manifest?.[id];
  if (!entry) return null;
  if (isCompositeModelEntry(entry)) {
    const partIds = Object.values(entry.parts || {});
    if (partIds.length === 0) return null;
    let sum = 0;
    for (const pid of partIds) {
      const p = manifest?.[pid];
      if (!p || !Number.isInteger(p.sizeBytes) || p.sizeBytes <= 0) return null;
      sum += p.sizeBytes;
    }
    return sum;
  }
  return Number.isInteger(entry.sizeBytes) && entry.sizeBytes > 0 ? entry.sizeBytes : null;
}

/**
 * Enumerate required file assets for a model entry (resolving composite parts).
 * @param {string} id
 * @param {object} [manifest]
 * @returns {Array<{id: string, url: string, sizeBytes: number|null, sha256: string|null, sha256Pinned: boolean}>}
 */
export function requiredAssetsForModel(id, manifest = MODEL_MANIFEST) {
  const entry = manifest?.[id];
  if (!entry) return [];
  if (isCompositeModelEntry(entry)) {
    return Object.values(entry.parts || {}).map((pid) => {
      const p = manifest?.[pid];
      if (!p) return { id: pid, url: '', sizeBytes: null, sha256: null, sha256Pinned: false };
      return {
        id: pid,
        url: p.url || '',
        sizeBytes: Number.isInteger(p.sizeBytes) && p.sizeBytes > 0 ? p.sizeBytes : null,
        sha256: p.sha256 || null,
        sha256Pinned: typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256),
      };
    });
  }
  return [{
    id: entry.id || id,
    url: entry.url || '',
    sizeBytes: Number.isInteger(entry.sizeBytes) && entry.sizeBytes > 0 ? entry.sizeBytes : null,
    sha256: entry.sha256 || null,
    sha256Pinned: typeof entry.sha256 === 'string' && /^[0-9a-f]{64}$/.test(entry.sha256),
  }];
}

/**
 * Structured input constraints for a manifest entry (VIP-019).
 * @param {string} id
 * @param {object} [manifest]
 * @returns {{sampleRateHz: number|null, channels: string, framing: string, quantization: string|null, summary: string}}
 */
export function describeModelConstraints(id, manifest = MODEL_MANIFEST) {
  const entry = manifest?.[id];
  if (!entry) {
    return { sampleRateHz: null, channels: 'unknown', framing: 'unknown', quantization: null, summary: 'Unknown model' };
  }
  const sr = Number.isFinite(entry.sampleRate) ? entry.sampleRate : null;
  const channels = entry.strategy === 'waveform-4stem'
    ? 'stereo (2 ch)'
    : 'mono per-channel (1–2 ch decoupled)';
  let framing = entry.strategy || 'custom';
  if (entry.fftSize && entry.hopSize) {
    framing = `STFT ${entry.fftSize} / hop ${entry.hopSize}${entry.bins ? ` (${entry.bins} bins)` : ''}`;
  } else if (entry.segmentSamples && sr) {
    framing = `${entry.segmentSamples} samples (~${(entry.segmentSamples / sr).toFixed(1)} s chunks)`;
  } else if (entry.features) {
    framing = `${entry.features}${entry.embeddingDims ? ` → ${entry.embeddingDims}-D` : ''}`;
  } else if (entry.strategy === 'vad-chunked') {
    framing = '512-sample recurrent chunks';
  }
  const parts = [];
  if (sr) parts.push(`${(sr / 1000).toFixed(sr % 1000 === 0 ? 0 : 1)} kHz`);
  parts.push(channels);
  parts.push(framing);
  if (entry.quantization) parts.push(entry.quantization.toUpperCase());
  return {
    sampleRateHz: sr,
    channels,
    framing,
    quantization: entry.quantization || null,
    summary: parts.join(' · '),
  };
}

export default MODEL_MANIFEST;
