# B3 automated audio E2E (Dec 25, 2026)

Upload → process → download, automated end to end on a **synthetic**
fixture with known ground truth. Run it:

```bash
node scripts/quality/b3-audio-e2e.cjs   # JSON report; exit 2 = fail-closed skip
pnpm test:b3-e2e                        # Jest lane (tests/b3-audio-e2e-dec25.test.js)
```

## What it does

| Stage | Production code exercised |
|---|---|
| Fixture | `scripts/quality/lib/signals.cjs` — generated talker (seed 11) + HVAC (seed 102) at 5 dB SNR, 2 s @ 48 kHz, mono. Labeled `synthetic-b3-talker11-hvac102-5db-2s` everywhere. **Not recorded speech.** |
| Upload | `encodeWAV` (`src/workers/AudioEncoderWorker.js`) writes the fixture `.wav`; corpus PCM16 `readWav` decodes it; `validateDecodedAudio` (`src/core/DecodedAudio.js`) accepts the record. SHA-256 of the upload bytes is reported. |
| Route | `analyzeHybridRoute` (`src/core/HybridRoute.js`) with Music mode + HTD opt-in on a mono file must still choose BSRNN — mono never routes to HTD. |
| Process | `createMlWorker` (`scripts/quality/lib/mlworker-node.cjs`) runs production `MLWorker.js` with vendored onnxruntime-web (WASM, single thread) and the shipped `bsrnn_vocals` model — the default lane. |
| Download | Clean stem encoded with `encodeWAV`, written to disk, read back; reported SHA-256 is verified against the bytes on disk. |
| Metrics | SI-SDR / SDR (`scripts/quality/lib/metrics.cjs`) of upload and download vs the known synthetic reference. |

Measured Dec 25, 2026 (Node/WASM): input SI-SDR 3.177 dB → output
3.573 dB (Δ +0.396 dB); SDR 3.225 → 5.139 dB. Test bars keep provider
margin: SI-SDR Δ ≥ −0.5 dB (quality-gate tolerance), SDR must improve.

## Fail-closed model skip

Before processing, the shipped model must exist and its size + SHA-256
must match `src/core/ModelManifest.js`, and onnxruntime-web must resolve.
Otherwise the harness returns `status: "skipped-fail-closed"`,
`processed: false`, with reasons; the CLI exits 2 and the Jest process
test is a real skip. No substitute model is ever run silently.

## Invariants pinned

- Mono never routes to HTD, even with Music selected and HTD opt-in on.
- BSRNN (`bsrnn_vocals`) is the default lane; HTD is opt-in only
  (stereo music without opt-in stays on BSRNN).
- ASR flag (`vip-asr-transcription`) defaults off.
- Sortformer stays held/opt-in: flag defaults off and its model file is
  not bundled under `public/app/models/`.

## Honest limits

- Synthetic talker + HVAC only. This pins regressions in the shipped
  seams; it is **not** a quality claim on real recordings, voices, or
  rooms. Recorded-speech evaluation remains the quality corpus/gate.
- Node/WASM single-thread harness. The browser upload UI,
  `decodeAudioData`, WebGPU, Android (Capacitor) and Electron paths are
  **not** exercised here; browser smokes (`test:calibration`,
  `test:shell-qa`, …) cover those journeys.
- Mono BSRNN lane only. HTD, ASR and Sortformer are not run.
- SI-SDR is sample-aligned against the synthetic reference; no alignment
  search, so a time-shifted output would score lower.
- The 2 s fixture is shortened from the quality gate's 6 s `hvac-5db`
  scenario for CI cost; seeds and SNR match that scenario.
