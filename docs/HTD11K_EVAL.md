# HTD_11k evaluation (2026-12-22)

Source: KTibow/HTD_11k model card (MIT), Dichroic project.

| | HTD_11k | Shipped bsrnn_vocals | HTDemucs (author bench) |
|---|---|---|---|
| File | model_fp16.onnx 33 MB (tflite 67 MB) | 3.9 MB ONNX | — |
| Speed | 8.3× HTDemucs, 3.5-min song ~7 s (Vega 8 iGPU WebGPU) | in-browser today | 107 s same song |
| Vocal SDR | 8.89 dB (author-measured) | not published on same bench | 9.22 dB |
| I/O | 44.1 kHz stereo, 343,040-sample chunks, complex STFT [1,4,1024,336] in/out, ≤11 kHz | 48 kHz magnitude [batch,2049] → mask | waveform+spectrogram |
| License | MIT | shipped | — |

## Verdict: feasible as opt-in only, not default, not bundled

- 33 MB is 8.5× the shipped separator; bundling hurts APK/install and the
  Vercel Blob store is transfer-paused. Lazy same-origin download on explicit
  opt-in (`vip-htd11k-separation=1`), SHA-256 pinned after vendoring the exact
  file, cached in IndexedDB/Cache API. No Hugging Face runtime URL (repo
  model-delivery policy + CSP).
- Runtime already fits: onnxruntime-web 1.25.1, webgpu→wasm, vendored ORT.
  fp16 weights / fp32 I/O avoids fp16 tensor plumbing.
- Integration work remaining: 48k→44.1k resample, stereo-preserving ingest
  path, complex STFT/iSTFT (pack/unpack adapter landed in
  `src/core/Htd11kSeparator.js`), worker session + chunk loop, stem-cache key
  bump, UI toggle. Estimate: medium (days, mostly resample/STFT parity tests),
  not a drop-in.
- Quality risk: trained/distilled for music vocal separation (teacher
  UVR-MDX-NET Voc_FT), stereo cue matters, >11 kHz stays in instrumental.
  Mono voice recordings — the core use case — may gain little over BSRNN.
  SDR claim is author-measured on music, not independently verified here.

## A/B plan (gate before any default discussion)

1. Vendor exact ONNX same-origin, pin size+SHA-256 in manifest, opt-in only.
2. Fixtures: stereo music w/ vocals, mono speech+noise, stereo speech+music,
   phone recording. Same files through BSRNN chain and HTD_11k.
3. Metrics: SDR/SI-SDR where stems known, loudness-matched blind listen,
   runtime + peak memory on S24 and desktop, WASM fallback time.
4. Ship criteria: wins blind listen on ≥2 fixture classes, no regression on
   mono speech, S24 completes 3.5-min file without OOM/thermal kill.
5. Until then: flag off, model not downloaded, zero behavior change.
