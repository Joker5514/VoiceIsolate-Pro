# Best-workers swarm — 2026-12-22

Randy: "push improvements into voiceisolate pro first swarm best workers and
add them even if you need to build from scratch do it use the swarm from start
to finish". Five lanes ran in parallel; this PR integrates what is proven and
honestly defers what is not wired yet. Safe BSRNN default unchanged. Mono
never routes to HTD (now including the Music override). Sung-bed whisper
claim remains FALSE (target-speaker limit); instrumental-bed cascade is the
proven regime (BSRNN→GTCRN +12.70 dB SI-SDR @ −20 dB, measured 2026-12-22).

## Shipped in this PR
- **inaSpeechSegmenter SMN router gate** (`src/core/InaSegmenter.js`,
  vendored `public/app/models/ina_smn.onnx` 3,160,252 B, SHA-256 pinned,
  MIT + LICENSE file). Upstream ships Keras HDF5; the ONNX graph was
  hand-converted and reproduced upstream's `musanmix` segmentation exactly.
  Gate-only: allow/veto/abstain, can never force HTD or override mono rule.
  Thresholds uncalibrated — log-only calibration on real files before it
  gates production routing.
- **GTCRN cascade enhancer** (`src/core/GtcrnEnhancer.js`, vendored
  `gtcrn_simple.onnx` 535,190 B, SHA-256 pinned, MIT + LICENSE). JS module
  reproduces upstream reference output corr 1.00000. Cascade post-pass
  wiring into MLWorker strategy is the next step; module + model + manifest
  land first so the strategy PR is small.
- **HTD_11k worker core + loader** (`Htd11kWorkerCore.js`,
  `Htd11kModelLoader.js`): complex STFT/iSTFT, chunk loop, resample,
  same-origin SHA-pinned lazy loader, honest BSRNN fallback. Exact pin:
  32,603,672 B, sha256 dc60fc21…abd4. Model NOT vendored in this PR
  (32.6 MB/APK decision + MLWorker strategy wiring pending); routing
  reports HTD as candidate only and BSRNN as effective lane until shipped.
- **Silero VAD trim + ASR core** (`SileroVadTrim.js`, `AsrWorkerCore.js`):
  low-threshold segments, dual-branch (vocals+residual) transcript merge.
  Moonshine v1 Tiny/Base q8 proven decoding in Node/WASM; models are
  50–105 MB lazy-opt-in, hosting decision pending — not bundled.
  Moonshine v2 Small has no browser ONNX; deferred.
- **QA P0 fixes**: mono Music-override HTD leak closed; effectiveLane
  honesty; whisper-in-club regression test in `tests/` (oracle cascade
  upper bound + real routing assertions + sung-bed ceiling).
- Manifest entries for ina/gtcrn/htd_11k; generated manifests regenerated;
  `.gitignore` covers lazy HTD/ASR binaries.

## Deferred (explicit)
1. MLWorker strategies: `gtcrn` cascade post-pass, `ina-segmenter` gate in
   StemSeparation, `htd11k` session replacing the BSRNN rewrite.
2. HTD model vendoring (32.6 MB repo/APK cost — Randy's call) + UI consent
   toggle with download-size disclosure.
3. ASR model hosting (Tiny ~48 MiB vs Base ~100 MiB) + transcript UI.
4. ina threshold calibration; GTCRN defaults A/B on real stems; S24 timing.
