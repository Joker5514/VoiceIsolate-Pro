# Master full-feature QA prompt — VoiceIsolate Pro 25.0.2

Current-truth replacement for the stale master QA prompt tracked in issue
#790. The old prompt described a deleted live-microphone product; running it
against the shipping app produces false failures. This prompt describes the
product that actually ships. `tests/master-qa-prompt.test.js` pins the facts
below (version, control count, shipped models) to the repo so this document
cannot silently go stale the same way.

## Product contract (verify these first; absence is correct, not a defect)

- **Upload-only, 100% local processing.** There is no microphone or
  live-input mode, and the app must never request microphone permission.
  Audio is processed on-device; nothing is uploaded for processing.
  Optional Google Drive import/export is user-initiated file I/O only.
- **Stem-Split, then Live-Mix.** Phase 1 runs ML separation once per
  uploaded file (Process) and produces Clean Voice + Background stems.
  Phase 2 "Live-Mix" is post-separation playback mixing of those stems —
  sliders rebalance stems in real time and must never re-trigger ML
  inference. Process-time controls apply at the next Process/Reprocess.
- **Surfaces:** Landing (`/`, upload + Live-Mix), Engineer Console
  (`/app/`, Creator/Studio/Forensic tiers over one shared console),
  Privacy (`/privacy/`). The same Engineer Console ships on Web, Android
  (Capacitor), and Windows (Electron); do not expect platform-forked UIs.
- **Engineer controls: 67 registry controls** — 66 range sliders plus
  Whisper Mode (`public/app/slider-map.js` `SLIDER_REGISTRY` is the single
  source of truth; inventory in `docs/guides/ENGINEER_CONTROLS.md`).
  37 are Live-Mix (immediate), the rest are Process-time or export-only.
- **Canonical runtime paths:** worklets `src/workers/GateProcessor.js` and
  `src/workers/DeEsserProcessor.js`; ML inference in
  `src/workers/MLWorker.js`; models served same-origin from
  `/app/models/*.onnx` (source: `public/app/models/`).
- **Shipped models** (each must load same-origin; an absent optional model
  must be reported unavailable, never faked as available):
  `bsrnn_vocals.onnx` (default separator), `rnnoise_suppressor.onnx`,
  `silero_vad.onnx`, `silero_vad_int8.onnx`, `gtcrn_simple.onnx`,
  `htd_11k_fp16.onnx`, `ina_smn.onnx`, `dfn3_enc.onnx`,
  `dfn3_erb_dec.onnx`, `dfn3_df_dec.onnx`.
  Demucs is **not shipped**; its absence is expected behavior, not a 404
  defect. ECAPA speaker embedding is optional, hash-pinned, not bundled,
  and off by default.

## Test audio

Generate the deterministic synthetic QA pack locally (issue #788 repo side):

```sh
node scripts/quality/generate-qa-audio-pack.cjs qa-audio-pack
```

Ten labeled classes (clean, music-mix, cafe-babble, multi-speaker-overlap,
whisper, reverb, clipped, stationary-noise, short, long) plus a
`manifest.json` with SHA-256 checksums and ground-truth reference WAVs.
These are synthetic speech-like fixtures for file-import QA only — not
recordings, not the licensed evaluation corpus, and not listening
evidence. Non-English speech and licensed real-world clips are explicitly
not represented; do not report synthetic results as real-audio quality.

## QA matrix

For each surface and each pack clip, record: app version, commit SHA,
browser/OS or device, clip class + checksum, steps, expected vs observed,
console errors, and network requests (any audio egress is a failure).

1. **Ingestion:** upload each clip; unsupported/corrupt/oversized files are
   rejected with a clear error and no partial state; long clip processes
   without freezing the UI; cancellation returns to an actionable state
   and retry succeeds.
2. **Stem-Split:** Process produces Clean + Background stems; progress and
   stage are visible; model/backend pill is truthful (WebGPU vs WASM);
   unavailable optional models are labeled unavailable with the active
   fallback named.
3. **Live-Mix:** stem balance, EQ, gate, and de-esser controls change
   playback immediately with no ML re-run and no clicks/dropouts.
4. **Engineer:** every enabled control changes its documented parameter
   (see `ENGINEER_CONTROLS.md`); locked sliders resist presets/reset;
   Process-time changes take effect on Reprocess and are reflected in the
   reported effective parameters; keyboard/touch operation works.
5. **Speaker features:** speaker labels are presented as clusters with
   visible uncertainty; the UI never asserts a person's identity from
   weak evidence.
6. **Export:** WAV export downloads and re-imports cleanly; provenance
   sidecar verifies (pass/mismatch/missing reported honestly, integrity
   not overstated as authenticity or chain of custody).
7. **Privacy/CSP:** no third-party script origins, no unexpected network
   requests, no audio-data egress; workers, worklets, and model loading
   work under the production CSP; offline/local processing still works
   after load.

## Out of scope for this prompt (owner/device items, do not fake)

Blinded listening comparisons, licensed-corpus quality claims, physical
device matrix runs, Android signing/Play submission, Windows code
signing/publishing, CI billing health, and Stripe/auth/export-format
product decisions. Report these as not run, with the reason, rather than
passing them from synthetic or desktop evidence.
