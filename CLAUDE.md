# VoiceIsolate Pro — AI Contributor Source of Truth

> **READ THIS FILE BEFORE MAKING ANY CHANGE.**
> This document defines the permanent architecture of VoiceIsolate Pro.
> It exists to prevent regressions — especially regressions introduced by AI
> assistants reverting deliberate architectural decisions. If a change you are
> about to make conflicts with this document, the change is wrong. Do not
> "helpfully" restore deleted legacy patterns.

---

## 1. The Architecture: "Stem-Split & Live-Mix"

VoiceIsolate Pro is a **browser-based, 100% local** audio processing platform.
It does **NOT** process a live microphone signal. It uses a two-phase model:

```
┌────────────────────────────────────────────────────────────────────────┐
│ PHASE 1 — OFFLINE / BATCH INFERENCE (runs once per uploaded file)      │
│                                                                        │
│  File upload ──► FileIngestion ──► MLWorker (ONNX, WebGPU/WASM)        │
│                  decode + resample   overlap-add inference             │
│                  to 48 000 Hz        │                                 │
│                                      ▼                                 │
│                        ┌──────────────────────────┐                    │
│                        │  STEMS (Float32Arrays)   │                    │
│                        │  • Clean Voice stem      │                    │
│                        │  • Background/Noise stem │                    │
│                        └──────────────────────────┘                    │
├────────────────────────────────────────────────────────────────────────┤
│ PHASE 2 — REAL-TIME "LIVE-MIX" PLAYBACK (runs continuously, zero ML)   │
│                                                                        │
│  Clean stem ──► AudioBufferSourceNode ──► CleanGain ─┐                 │
│                                                      ├─► EQ ─► Master  │
│  Noise stem ──► AudioBufferSourceNode ──► NoiseGain ─┘     ─► Output   │
│                                                                        │
│  UI sliders manipulate GainNodes / BiquadFilterNodes ONLY.             │
│  Sliders NEVER re-trigger ML inference.                                │
└────────────────────────────────────────────────────────────────────────┘
```

**Why:** the old live-microphone pipeline required fragile SharedArrayBuffer
ring buffers and suffered audible clipping from V8 garbage collection. The
Stem-Split & Live-Mix model gives latency-free response for Live-Mix controls
(AudioParams / smoothing) while keeping heavy ML work in an explicit offline
Process pass. Process-time Engineer controls are captured as one immutable
configuration snapshot only when the user starts Process; dragging a control
never starts inference.

The 67-control Engineer contract is explicit: **37 Live-Mix** controls drive
`PlaybackMixer`/worklets immediately; **27 Process-time spectral** controls
travel in the versioned snapshot to `MLWorker`; two stereo post-stem controls
run after reconstruction; and `ditherAmt` is encoder-only. Durable stem cache
entries remain raw worker artifacts; fresh and cache-hit results both clone,
post-process, dewhistle, and reconcile their Live-Mix residual before playback.

### 1.1 Hard prohibitions (never reintroduce)

| ✗ Forbidden | Why |
|---|---|
| `navigator.mediaDevices.getUserMedia` or any live-mic ingestion | Live-mic processing was removed by design. The Permissions-Policy header denies the microphone (`microphone=()`). |
| Re-running ML inference from a slider/UI event | A slider event must never start inference. An explicit user **Process** may consume one immutable Engineer config snapshot and then runs once per file/config revision. |
| Restoring the deleted `pipeline-orchestrator.js` live-mic monolith | Replaced by Stem-Split & Live-Mix (shipped) and the v2.1 Live-mode ring-buffer path (in progress). |
| Client-side authentication or tier gating as a security boundary | All auth/licensing decisions are server-side (JWT). Client code may only *display* state. |
| Hardcoded secrets, seeded credentials, dev-bypass license stubs | Secrets come from environment variables only (see `.env.example`). |
| Loading ONNX Runtime, Three.js, or any library from a CDN | Vendored locally under `public/lib/`. CSP blocks third-party script origins. |
| `'unsafe-inline'` in `script-src` on any surface | `server/securityHeaders.js` enforces one strict CSP everywhere; the `/app/` shell's inline blocks were extracted to same-origin files, so no path carries an exception. |
| Sending audio to a server for **processing / inference** | 100% local processing is the product's core promise. Optional **user-initiated** Google Drive import/export (ADR-002) is file I/O only — never automatic, never during Process. |

### 1.2 Master Blueprint v2.1 — Cross-Platform Mandate

The authoritative plan is `docs/architecture/VoiceIsolate-Pro_Master_Blueprint_v2.1.md`
(stub redirect also at `docs/VoiceIsolate-Pro_Master_Blueprint_v2.1.md`). Key
constraints every contributor must enforce:

| Constraint | Rule |
|---|---|
| **Privacy** | 100% local inference. No cloud audio processing. Optional user-initiated Google Drive file I/O only ([GOOGLE_DRIVE.md](docs/guides/GOOGLE_DRIVE.md)). |
| **Single STFT / single iSTFT** | Exactly one forward STFT and one inverse iSTFT per **compatible spectral-mask chain** (fused production path). Waveform-only models (e.g. Demucs) are a separate branch and do not claim this invariant. No repeated phase damage on the fused path. |
| **Dual pipeline** | Lightweight Live path (<80–100 ms, FFT 512/1024 + RNNoise fallback) vs. heavy Creator/Forensic path (FFT 4096–8192 + full ML). |
| **Ring-buffer math** | `HOP_SIZE` **must** be an integer multiple of `QUANTUM` (128). See §8. |
| **Mask equation** | `X_out = X · max(M_hum · M_noise · M_speech · M_speaker · M_dereverb · M_res, M_floor)` with typical `M_floor = -30 dB`. |
| **Platform scope v1.0** | Web + Desktop (Electron MVP) + Android (Capacitor). **iOS explicitly out of scope** until Android is stable. |
| **Model storage** | Platform-aware: IndexedDB + Cache API (web; warn on iOS Safari ~50 MB quota), filesystem (desktop), scoped storage (Android). SHA-256 manifest before every session. |
| **HTDemucs strategy** | Full/specialist ONNX on web/desktop; quantized specialist or ExecuTorch (Vulkan/NNAPI) on Android — validate SDR vs. size before committing. |
| **Electron security** | `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, preload-only IPC. See `electron/main.cjs`. |
| **UI shell parity** | **One Engineer Console** under `public/app/` (HTML + `engineer-console.js/css`) ships on Web, Capacitor Android, and Electron. `pnpm build` copies `public/` → `build/`; Android `cap sync` and electron-builder consume `build/`. Do not fork a separate mobile/desktop Engineer UI. |

Renderer-thread post-ML work must remain cooperatively scheduled on every
platform. Long per-sample finalization passes use `processInChunks()` from
`src/pipeline/ui-yield.js`; typed-array `subarray()` views are preferred so
responsiveness does not require full-channel copies or extra memory pressure.

**Yields are time-budgeted, not per-chunk.** Chunk size is the work granularity;
`processInChunks` yields only once the elapsed work passes the platform budget
(`YIELD_BUDGET_*_MS`), and `yieldToBrowser()` aligns to a frame at most once per
`PAINT_CHECKPOINT_MS`. Rendering is its own event-loop step, so a macrotask
yield already lets the browser paint at 60 Hz; awaiting `requestAnimationFrame`
on every yield bought no extra paint and cost a whole frame each time — 150–600
chunks per pass turned ~30 ms of real work into 2.5–10 s of waiting on any
engine without `scheduler.yield`. Do not "restore" a yield after every chunk, and
do not reintroduce a per-yield rAF await. Cancellation stays bounded by the
budget window (measured ~21 ms), not by the chunk count.

**Full-length buffers never move in one task.** Measured in Chromium on a
15-minute stereo file, single synchronous passes over the whole track froze the
tab for 4–20 s after Process (stem → AudioBuffer copies, stem-cache copies,
Raw/Processed/Removed clones, a full-file spectrogram STFT, a full-track sort,
main-thread VAD feature extraction). Main-thread code that copies or scans a
whole stem uses the cooperative helpers (`copyChannelsToAudioBuffer`,
`copyFloat32Channel` with a yield budget, `PlaybackMixer.loadStemsAsync`,
`EngineerModeBridge.loadStemPairAsync`, `ProcessingController.setProcessedAsync`),
or moves the pass into a worker. The Engineer DSP fallback (taken when ML fails) runs its whole-file
conditioning and EQ/dynamics passes in `/app/dsp-worker.js`
(`app._dspWorkerChannels`; if that worker cannot be created or does not answer
its init handshake, the same passes run synchronously on the main thread, so
that path can still block on long files), its async STFT yields through the caller's time
budget (`maybeYield`), and `DSPCore.dereverb` uses an O(1)-per-frame tail
recurrence; together these took 5 min of stereo from 307 s with a 31 s
frozen task to 34 s with a 1.7 s worst task. Re-measure with
`node scripts/perf/perf-harness.cjs --surface engineer|landing --secs 60,300 --settle 10000`
(add `--no-ml` to force the Engineer DSP fallback)
(records long tasks, heartbeat gaps, cancel latency, live Workers/AudioContexts,
heap and RSS; it asserts stability only, never machine-specific timings).

**Import is a main-thread path too.** The mobile freeze was the import window,
which the harness did not measure until `--import-settle MS` (reports
`importLt`/`importGap`; `--mobile` emulates a 4x-throttled Pixel 7; `pageMem`
is page-attributed memory, including ArrayBuffer backing stores). Pinned by `tests/mobile-freeze-regressions.test.js`:
one `runAutoAnalysis` per import, with `maybeYield` and an `AbortSignal`, shared
with listeners through `vip:fileImported` `detail.analysis` on Landing and
de-duplicated by channel identity in `premium-workspace.js`; key hashing uses
`stemCacheKeyAsync`; `FileIngestion` extracts channels with `copyFloat32Channel`.
Long-lived listeners are wired once per page (Landing transport crop/loop), never
per Process: the old per-Process closures each pinned that run's stems. `AudioSessionStore._history`
records `{ event, ts }` only. Raw PCM is shared, not cloned: `ProcessingController.setRaw(…, { adopt: true })`
keeps the decoded ingest arrays, and the session store's `source.rawBuffer` /
`processing.rawBuffer` alias them, so they are **read-only** (typed arrays
cannot be frozen; never write to them, copy first). `src/core/PerformanceTier.js` (feature-detected,
no UA sniffing) selects a per-tier stem-cache byte budget (HIGH is unbounded); it must never
change processed audio.

**Timelines (realistic):** Electron MVP 3–4 weeks (signing + auto-update); Android hardening 5–6 weeks.

### 1.3 Engineer Console UI (layout rules)

The studio-console skin is **layout/visual only**. Contributors must:

| Rule | Detail |
|------|--------|
| **Preserve IDs** | Never rename `processBtn`, `fileInput`, `tab-*`, canvases (`spectroCanvas`, `waveCanvas`, …), `section-*`, slider hosts, or transport IDs. |
| **Preserve data bindings** | Slider parameter names / `VIP_PARAMS` / worklet params stay as-is. Rearrange DOM order only. |
| **Console modules** | `public/app/engineer-console.css` + `engineer-console.js` reparent into session · stage · rack columns and inject Integrity / Output Safety cards. |
| **Workstation shell** | At ≥1024×560 `engineer-console.js` adds `body.ws`: header → workspace tabs → `#vipHero` as a one-row session bar → stage \| rack \| inspector columns that scroll on their own (below 1280px the rack sits over the inspector in one right column) → `.transport-card` as the bottom bar. Nodes move (IDs kept) and every move is undone below the breakpoint. Paint (tokens, header, panels, red/neutral buttons) sits on `body.ec-skin`, set at every size, so narrower windows get the same look in the stacked layout. `<body>` must not clip overflow there: the lock audit treats a clipping body as hiding the rack. |
| **Auto-analysis** | After successful `runPipeline`, idle-callback invokes `app.runFullAnalysis` (from `analysis-workspace.js`). Manual Analyze buttons remain for re-run. |
| **Focus on one voice** | Shared `src/presentation/TargetSpeakerUI.js`; section + explain accordion **collapsed by default** in Engineer Console. |
| **Android packaging** | `scripts/prepare-android-complete.mjs` + `verify-android-complete.mjs` **require** `app/engineer-console.css` and `app/engineer-console.js` in the offline bundle. Both merge `SHARED_ASSETS` (51 landing/Engineer/worklet/ORT/font files) from `scripts/hash-platform-assets.mjs`; `pnpm android:prepare` → `npx cap sync android` → `pnpm assets:hash-parity` → `pnpm android:verify` is the parity refresh (missing Electron tree fails closed; no signing/Play). |

#### 1.3.1 Shell invariants (browser-verified — do not regress)

These were found by driving real Chromium against `pnpm dev` and are pinned by
`tests/shell-hidden-and-layout-guards.test.js` and
`tests/design-token-contrast.test.js`. Re-run the guards after any shell CSS edit.

| Invariant | Why it exists |
|---|---|
| **`[hidden] { display: none !important }`** in `public/landing.css` + `public/app/ds-tokens.css` | The UA sheet's `[hidden]` rule loses to any author `display`. Without this, `.ps-workspace-nav{display:flex}` and friends rendered the Forensic nav, the Quick strip, Landing's export row and the hero fallback while the JS that owns them believed they were hidden. Never set `display` on a hidden element to "show" it — clear the attribute. |
| **DSP slider rows adapt on container width** (`@container vip-rack`) | The rack column is ~310–350px at *every* desktop width, but the canonical five-column row needs ≥380px. It overflowed its `overflow:hidden` `<details>` and the lock button was unclickable at 1024/1440/1920. Never swap the container query for a viewport media query. The ≥1800px two-column rack needs the paired 800px threshold. |
| **Rack panels are user-resizable (workstation, ≥1280px)** | The default rack width is unchanged (300–360px), but each slider-group section in `#section-presets` carries drag handles (`src/presentation/PanelResize.js`): the bottom edge resizes that block's height independently (120px–90vh, body scrolls internally once sized) and the right edge resizes the shared rack column (300–900px, clamped so ≥900px of viewport stays for session + stage). Sizes persist per block in localStorage (`vip-panel-sizes`); double-click a handle or use "Reset panel sizes" to restore defaults. The container queries above still govern row layout at any width the user picks — widening the rack simply shows the canonical five-column rows they already describe. Below the workstation breakpoint the handles are hidden and no size applies. |
| **Workspace blocks resize independently** | `src/presentation/WorkspaceBlocks.js` plus `public/workspace-blocks.css` attach height, width, and corner grips to the Stems and Engineer blocks (import, waveform, stem lanes, mixer, spectrum, transport, signal chain, Forensic Inspector, diagnostics, export, settings). Stems and Engineer persist separately in `vip-workspace-layouts`. Reset layout clears that mode only. Column widths apply at ≥1280px and do not replace `--vip-rack-w`. Below that, height, collapse, and maximize remain. Resizing never starts audio work. See [docs/guides/WORKSPACE_LAYOUT.md](docs/guides/WORKSPACE_LAYOUT.md). |
| **`--vip-hdr-h`** published by `engineer-console.js` | `.hdr` wraps to 1–3 rows depending on width (48px / 71px / 105px / 269px). It must use `min-height`, never `height`, and everything sticky below it keys off `--vip-hdr-h` rather than a hardcoded offset. |
| **`--action-process-solid`** for filled red surfaces | White on `--action-process` (`#ff2d55`) is 3.65:1. Any control painting white text **on** the action color uses the darker solid variant `#d90429` (5.25:1). Accents, borders, glows and text-on-dark keep `--action-process`. |
| **Dim text tokens are AA-pinned** | `--text-dim` and `--dim` paint 8–12px labels; both are held ≥4.5:1 on their own surfaces. Do not reintroduce one-off hexes such as `#64748b` as a text color. |
| **The hero loop is opt-in** | 2.2 MB of decorative video was 43% of the Engineer shell's first-load bytes. It ships `preload="none"` with the URL on `data-src`; `app.js#shouldLoadHeroVideo` decides, opting out on reduced motion, Save-Data, 2G, offline, and browsers without H.264. |
| **Focusable content is never inside `aria-hidden="true"`** | The visualization tablist sat inside an `aria-hidden` scroll wrapper while its tabs stayed keyboard-focusable. |
| **The Whisper Mode row keeps its own grid template** | `.whisper-mode-row` is also a `.sr-row`, and slider-theme.css's four-column `.sr-row` base loads after style.css at equal specificity. With only style.css's areas surviving, the group track resolved to the flex group's 201px min-content, the row measured 487px inside a ~300px rack cell, and the lock and hint buttons were clipped out of `#tab-extreme-group`'s `overflow:hidden` box at 1024/1440/1920. slider-theme.css re-states the template with a `minmax(0, 1fr)` group track and stacks the row in the `@container vip-rack` blocks. |
| **`--text-ghost` is AA-pinned** | It is only ever a text colour (9-10px `.vis-hint` / `.hint-range-*`). At `rgba(244,247,250,0.18)` it was 1.61:1; it is held at 0.48 alpha (4.65-4.72:1), still below `--text-dim`. Use a border or background token for decoration rather than dropping a text token below AA. |
| **Solid-ink hero title drops the gradient** | `style.css` paints `.vip-hero-title` as gradient text (`background-clip: text`, `color: transparent`). The Engineer skin (`workstation-premium.css`, applied once `body.eng-console` lands) switches it to solid ink and must also set `background: none`; keeping the ramp fringed the glyph edges and failed the 390/768px contrast audit at 1.02:1 / 1.17:1. Any rule giving the title an opaque `color` clears the gradient. |

**Browser-driven QA is part of the definition of done for shell changes.** Static
checks pass on all of the above defects; only a real browser catches them.
`pnpm test:live`, `test:landing`, `test:engineer`, `test:ui`, `test:quick-clean`,
`test:calibration` and `test:shell-qa` drive Chromium and must stay green.

`pnpm test:shell-qa` (`scripts/shell-qa-smoke.cjs`) is the standing guard for
every invariant in this table. It measures rendered state only — computed
`display`, real geometry, `elementFromPoint`, real clicks, real network
requests — across both surfaces at 390/768/1024/1440/1920, walks the keyboard
tab order, drives the hero-video gate through all six opt-outs, and finishes
with the entry-point journey (load `/app/`, choose a file, press **Process**,
assert a finite non-silent output buffer). Assertions about JS state belong
nowhere in it: believing the app's own state is what let all six defects ship.
Browser-side probes live in `scripts/lib/a11y-probes.js`; the smokes share
`scripts/lib/launch-chromium.cjs`, which honours `VIP_CHROMIUM_PATH` for images
whose pre-installed Chromium revision differs from the pinned Playwright build.

---

## 2. The 4-Layer ES6 Module System

All new code lives in `src/` and is split into four strict layers. **A layer
may import only from layers below it. Never upward, never sideways into
`public/app/` legacy code.**

```
Layer 4  src/presentation/   DOM only. Reads sliders, paints UI.
            │ imports ▼          May import: pipeline, core.
Layer 3  src/pipeline/       Orchestration: ingestion, playback graph.
            │ imports ▼          May import: workers (spawn), core.
Layer 2  src/workers/        Web Workers: ONNX inference, hashing, caching.
            │ imports ▼          May import: core (via message-passed data).
Layer 1  src/core/           Pure primitives. No DOM, no Web Audio, no I/O.
                                 May import: nothing outside src/core/.
```

| File | Layer | Responsibility |
|---|---|---|
| `src/core/audio-config.js` | 1 | Single source of truth for `SAMPLE_RATE = 48000` and DSP constants; re-exports ring-buffer constants. |
| `src/core/ring-buffer-constants.js` | 1 | Codified `QUANTUM`, `FFT_SIZE_LIVE`, `FFT_SIZE_CREATOR`, `HOP_SIZE`, `QUANTA_PER_HOP`, enrollment defaults. |
| `src/core/OverlapAddAccumulator.js` | 1 | `QuantumHopBridge` + `OverlapAddReconstructor` — symmetric Hann OLA per blueprint §III. |
| `src/core/DesktopBridge.js` | 1 | Thin `window.vipDesktop` adapter — native open/save IPC (no Node in renderer). |
| `src/core/HeroMotionPolicy.js` | 1 | Pure Landing hero motion gate: `selectHeroMotion` opt-outs (reduced motion, Save-Data, 2G, offline) → still; `PerformanceTier` HIGH drift + bloom, BALANCED 30 fps no bloom, CONSTRAINED still. `selectHeroRenderer` picks the 3D render (WebGL2, not software GL) with DPR cap 1.75 HIGH / 1.25 BALANCED and narrow, particle counts and HIGH-only glow; `heroPixelRatio`, `HERO_ENTRANCE`. |
| `src/core/HeroSculptureGeometry.js` | 1 | Pure Signal Glass L2 geometry (helix, lens, ribbon curves, tag anchors, `signalGlassEase`) shared by the SVG generator and the 3D render. |
| `src/core/BufferPool.js` | 1 | Pre-allocated `Float32Array` pool (128 / 2048 / 4096) — zero-GC DSP. |
| `src/core/wav-encoder-impl.js` | 1 | The only WAV encoder. 16/24-bit PCM with TPDF dither and error-feedback noise shaping, 32-bit IEEE float (`WAVE_FORMAT_IEEE_FLOAT` + `fact`), and a 4× oversampled true-peak limit. ExportManager, Engineer `encodeWavBuffer`, AudioEncoderWorker, DSPCore, and the batch helpers all call it. Chunked extraction spills float32 so dither runs once, at this boundary. |
| `src/core/ModelManifest.js` | 1 | Canonical model metadata: URLs, sizes, SHA-256 integrity hashes, I/O specs. |
| `src/core/diarization.js` | 1 | Pure speaker diarization (frame features + k-means) run once per file on the clean stem. |
| `src/core/SpectralCleanup.js` | 1 | Pure **offline** STFT post-passes run once per file on the clean stem: `reduceNoise()` (spectral subtraction + minimum-statistics noise floor) and `dereverb()` (decaying-tail subtraction). Strength is a processing parameter, **never a live slider**. |
| `src/workers/MLWorker.js` | 2 | Fetch → verify SHA-256 → cache in IndexedDB → run offline ONNX inference (overlap-add) → emit stems. |
| `src/workers/DiarizationWorker.js` | 2 | Module worker (`{ type: 'module' }`) wrapping `diarization.js` — keeps segmentation off the main thread. |
| `src/workers/SpectralCleanupWorker.js` | 2 | Module worker (`{ type: 'module' }`) wrapping `SpectralCleanup.js` — runs the offline NR/dereverb passes off the main thread. |
| `src/workers/DeepFilterNet.js` | 2 | Classic-worker helper MLWorker imports for the `deepfilternet` strategy: DeepFilterNet3 features, ERB mask, deep filter, own 960-point STFT/iSTFT. |
| `src/workers/HarmonicTracker.js` | 2 | Optional causal pitch-continuity harmonic tracker (YIN CMNDF + online pYIN-style Viterbi, harmonic comb) applied per frame on top of the DFN3 output. OFF unless `processingConfig.harmonicTracker.enabled === true`; corpus A/B: `scripts/quality/harmonic-tracker-eval.cjs`. |
| `src/workers/SpeakerEmbeddingWorker.js` | 2 | Classic worker (ORT's vendored build is classic): optional ECAPA-TDNN speaker embeddings for target-speaker enrollment/isolation. Refuses the model unless it matches the `ecapa_tdnn` SHA-256 pin; Kaldi fbank front end in `SpeakerFeatures.js`. |
| `src/workers/AudioEncoderWorker.js` | 2 | Module worker that encodes stems to 16-bit WAV off the main thread (validated PCM, clipped-sample count); stateless, one request per job. No MP3 encoder is bundled. |
| `src/pipeline/FileIngestion.js` | 3 | Accept audio/video blobs, decode, resample to 48 kHz; `pickAndIngestFile()` for Electron native open. |
| `src/pipeline/PlaybackMixer.js` | 3 | The Live-Mix graph: stem sources → speaker lane → gains → mute lanes → EQ → destination. Exports `setNoiseReduction()`, `setVoiceMuted()`, `setSpeakerMuted()` etc. Also owns the instant A/B **comparison lanes** (processed / original reference / removed residual, latency-aligned, always running; `setComparisonMode()` is a ~2.5 ms-τ gain crossfade, never a source rebuild; `setComparisonLevels()` is attenuation-only). |
| `src/pipeline/ProcessingOrchestrator.js` | 3 | Bridges `IsolationModeSelector` → `FileIngestion` → `MLWorker`; translates user-chosen mode into a model-chain array for `MLWorker`. |
| `src/pipeline/SpeakerEmbeddingHost.js` | 3 | Spawns `SpeakerEmbeddingWorker` with the manifest entry; `ready()` resolves false (never throws) when the model is absent or fails its pin, so callers fall back to the mel voiceprint. |
| `src/pipeline/ExportOrchestrator.js` | 3 | Coordinates stem export: collects channels from `PlaybackMixer`, dispatches to `AudioEncoderWorker`, returns a downloadable `Blob`. |
| `src/pipeline/EngineerModeBridge.js` | 3 | Thin adapter so the legacy `public/app/` Engineer Mode UI can delegate ingestion/playback to the new pipeline without a full migration. |
| `src/presentation/SliderUI.js` | 4 | Slider event listeners, `requestAnimationFrame`-coalesced updates into `PlaybackMixer`. |
| `src/presentation/SpeakerControls.js` | 4 | Per-speaker cards (volume / mute / solo) bound to `PlaybackMixer`'s speaker lane. |
| `src/presentation/ExportControls.js` | 4 | Export format/quality picker; wires DOM events to `ExportOrchestrator`. |
| `src/presentation/IsolationModeSelector.js` | 4 | Isolation-mode dropdown (Voice Only / Maximum Isolation / etc.) that feeds `ProcessingOrchestrator`. |
| `src/presentation/LandingVisualizer.js` | 4 | Canvas 2D waveform overview + live spectrum analyzer; reads PlaybackMixer analyser. |
| `src/presentation/HeroSculpture.js` | 4 | Landing hero sculpture drift (Signal Glass L2): two compositor transforms per rAF, paused when hidden/offscreen. The still is static SVG generated into `public/index.html` by `scripts/generate-hero-sculpture.mjs`. When allowed, lazy-loads `HeroSculpture3D.js` and hands over after its first frame; failure or context loss returns to the SVG. Never touches audio. |
| `src/presentation/HeroSculpture3D.js` | 4 | Landing hero WebGL render on vendored `/lib/three.module.min.js`: shader tube ribbons, smoked-glass lens shader, DOF dust, HIGH glow shells, ACES + sRGB, 1.4 s entrance that wipes the SVG still, tags re-anchored to projected points, paused hidden/offscreen, disposed on stop. |

Rules:
- **ESM everywhere** in `src/` (`import`/`export`). Tests use CommonJS (`require`).

- `src/core/` modules must stay **pure**: importable in Node, workers, and the
  browser without side effects.
- `MLWorker.js` is a classic worker (it must `importScripts('/lib/ort.min.js')`).
  It receives the model manifest via its `init` message — it does not import
  `ModelManifest.js` directly. `ModelManifest.js` remains the single source of
  truth; the pipeline layer forwards it.
- **Deliberate capabilities — do not "revert" as regressions:**
  - `MLWorker` `process` accepts an optional `modelIds: string[]` chain that
    runs models in series for **Maximum Isolation** (e.g. vocals → denoise);
    each stage's clean output feeds the next, and the noise stem is still the
    residual against the original input. Single `modelId` remains the one-pass
    case. This is still one inference pass *per file* — not re-triggered by sliders.
  - `diarization.js` builds a per-window **log-mel timbral fingerprint**
    (loudness-invariant; see `melBands`) alongside RMS/ZCR/flatness, so speakers
    are clustered by voice timbre rather than loudness, and whispers (low RMS)
    are still detected (`SILENCE_RMS` is intentionally low).
  - `PlaybackMixer.setSpeakerVolume` accepts **0–200** (>100 = up to +6 dB
    ENHANCE) so a faint/whispered speaker can be boosted. Still AudioParam-only.
  - `src/workers/GateProcessor.js` (`registerProcessor('vip-gate')`) and
    `src/workers/DeEsserProcessor.js` (`registerProcessor('vip-deesser')`) are
    **playback-only** `AudioWorklet`s — a real-time noise gate and de-esser on
    the loaded stems, controlled by k-rate AudioParams so sliders drive them
    like any other Live-Mix control. Web Audio has no built-in gate/expander,
    and a built-in de-esser comb-filters (DynamicsCompressorNode lookahead), so
    both must be worklets. `src/workers/TruePeakLimiterProcessor.js`
    (`registerProcessor('vip-true-peak-limiter')`) is the third: the 4×
    true-peak look-ahead output ceiling, run by both live playback and the
    `renderMix` export render so the preview is exactly what is exported
    (a DynamicsCompressor + WaveShaper clip let overs through to flat-topped
    clipping and added auto make-up gain). **Rule change 2026-11-10,
    owner-approved:** the allowlist grew from two worklets to these three.
    These are **not** the removed live-mic pipeline: they
    never ingest a microphone and never re-run ML. They are the only worklets
    permitted in `src/`, allowlisted by `ALLOWED_WORKLETS` in
    `scripts/validate.js`; any other `audioWorklet.addModule` target (or a
    dynamic one) and `getUserMedia` remain forbidden. Do not delete them or
    re-tighten the allowlist as a "live-pipeline" regression.
  - Long-file rate conversion is a **Kaiser windowed-sinc** in
    `src/core/BandlimitedResampler.js`, reached from `resample-window.js`
    (ChunkedExtraction and CompressedAudioReader read `sourceSpan` so each
    chunk matches a one-shot resample) and from `MLWorker`'s waveform-model
    path via `importScripts('/src/workers/BandlimitedResampler.js')`. Cutoff
    is the lower Nyquist. The short-file path stays `OfflineAudioContext` in
    `FileIngestion.js`. Do not put linear interpolation back on either path:
    it folds content above the lower Nyquist and rolls off the highs, so a
    long upload sounds worse than a short one.
  - `public/app/dsp-processor.js` (`registerProcessor('dsp-processor')`) is
    **legacy-shipped** on web, Android, and desktop for Engineer Mode
    compatibility and offline precache, but it is **not** `addModule`-loaded
    (the live SharedArrayBuffer worklet path was removed). Packaging is governed
    by `scripts/worklet-manifest.json`, `scripts/verify-worklets.js`, and
    `docs/guides/WORKLETS.md`. After any worklet edit run `pnpm worklets:hash`.

---

### 2.1 Production entry-point contract

The shipping browser entry points are `public/index.html` → `public/landing.js`
and `public/app/index.html` → `public/app/app.js`. Engineer processing uses
`StemSeparation` → `MLWorkerHost` → `MLWorker`; Landing currently shares the
same worker host/protocol directly. `pnpm build` copies both `public/` and
`src/` into `build/`; Capacitor (`webDir: build`) and Electron (`vip://app/`)
consume that exact output, so they do not own alternate processing graphs.

`ProcessingOrchestrator.js` is currently **inactive compatibility code**: no
production entry point imports it. Keep it stable for consumers and tests, but
do not implement production defect fixes only there or silently migrate the
shipping path to it. Any removal or canonical migration requires a separate,
explicit architecture change.

### 2.2 Intelligence boundary contracts

- `AnalysisCoordinator` (`src/pipeline/`) is the only path from raw analysis to
  a canonical `AnalysisSnapshot`. Its `analyze` callback must return a snapshot
  that passes `validateAnalysisSnapshot` — adapt raw `FullAnalysis` output with
  `adaptFullAnalysisToSnapshot` (core) inside the callback. Do not add a second
  adapter in the presentation layer.
- Concurrent callers for one identity share a run; each caller's `AbortSignal`
  detaches only that caller, and the shared run aborts when no waiter remains.
  `invalidate()`/`clear()` orphan in-flight runs, whose waiters reject with
  `StaleAnalysisError` (`code: 'STALE'`). Requests without a content
  fingerprint are never cached or shared — never key analysis by filename.
- The coordinator cache identity is `contentFingerprint`, `analysisVersion`,
  `analyzerVersions`, `modelVersions`, `configuration`, `runtime`
  (`AnalysisCoordinator.cacheKey`). Snapshot `freshness` is one of
  `fresh` / `cached` / `stale` / `unsupported` / `failed`; evidence regions
  carry per-region `certainty` (`high` / `medium` / `low` / `unknown`) and a
  `responsible` `{ id, version }` pin. Cancellation and failure are
  outcomes (`CANCELLED` / `STALE` / `FAILED`, plus the host's
  `CancellationError`), never fabricated snapshots.
- Two engines, one contract: quick `AutoAnalysis` (shared via the
  coordinator) and deep `FullAnalysis` (via `FullAnalysisHost`, worker or
  cooperative) both end at a validated `AnalysisSnapshot` through the core
  adapters (`adaptAutoAnalysisToSnapshot`, `adaptFullAnalysisToSnapshot`).
  The Analysis workspace keeps the raw `FullAnalysis` result beside the
  snapshot for audition/timeline rendering only; cross-surface exchange
  (overlay, provenance, EnhanceGuard) uses the snapshot. Entry-point map
  and routing pins: `docs/guides/ANALYSIS_CONTRACTS.md`,
  `tests/vip032-analysis-routing.test.js`.
- A `ProcessingPlan` carries the `sessionId` and `contentFingerprint` it was
  derived from; `planToControlPatch(plan, controls, { sessionId, contentFingerprint })`
  rejects a plan for another session/input (`StalePlanError`).
- `stemCacheKey` digests every sample of every channel (schema `sk2`); a sparse
  probe let an edited file with the same name and length reuse old stems. The
  file name is not part of the key, and digests are memoised per decoded buffer
  so repeat Process clicks do not rehash.

## 3. Security Rules (Layer 0)

- `server/securityHeaders.js` is the **only** place HTTP security headers are
  defined for the dev server. `server.js` must `app.use()` it first.
- Enforced headers: `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Embedder-Policy: require-corp`, strict
  `Content-Security-Policy` (no `'unsafe-inline'` scripts on any path),
  `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Permissions-Policy: microphone=()`.
- Server secrets actually read by code: `LICENSE_JWT_SECRET` (license + sync JWT
  signing, HMAC-SHA256) and the Stripe pair `STRIPE_SECRET_KEY` /
  `STRIPE_WEBHOOK_SECRET` (see `.env.example`), plus the optional
  `RESEND_API_KEY` (with the sender address `EMAIL_FROM`; both are needed) for purchase-confirmation email (`api-routes/mailer.js`,
  server only; it drains the store outbox with the outbox row id as Resend's
  Idempotency-Key). Stripe webhook idempotency is
  keyed off the Stripe `event.id`, not a separate secret. **Never** commit
  values; never invent fallback secrets that ship to production.
- There is **no** auth API in this repo anymore. `api-routes/auth.js`, the
  client `public/app/auth.js`, and the dev license stub
  `public/app/license-manager.js` were deliberately deleted. Do not recreate
  username/password endpoints with seeded users.
- Model integrity: every model in `ModelManifest.js` carries an expected
  SHA-256, verified by `MLWorker.js` before creating an ONNX session;
  mismatches are refused. Both shipped models are pinned. A `null` hash
  fails closed (2026-12-23): unpinned entries (`bsrnn_complex`, `sam_audio`,
  `universal_separator`) refuse before fetch and callers take the named
  fallback — unverified bytes never reach ORT. Model payloads that are SPA
  HTML (false 200 on unshipped model URLs), empty, or size-mismatched
  against a pinned `sizeBytes` are likewise refused with a named reason.
- Classic-worker wrappers (`src/workers/{GtcrnEnhancer,InaSegmenter,
  Htd11kWorkerCore,SileroVadTrim}.js`) are generated from `src/core/` —
  the single source — by `pnpm workers:generate`; `pnpm workers:check`
  (enforced in `pnpm build`) fails on drift. Never hand-edit the wrappers.

---

## 4. ML Models

| Model | Task | Format | Size | Status |
|---|---|---|---|---|
| Band-Split RNN Vocal Extractor (`bsrnn_vocals.onnx`) | Vocal-separation mask | ONNX, fp32 | ~3.7 MB | **Committed, trained, hash-pinned. Shipped default.** |
| BiGRU Noise Suppressor (`rnnoise_suppressor.onnx`) | Noise-suppression mask | ONNX, fp32 | ~2 MB | **Committed, trained, hash-pinned. Optional second stage.** |
| Silero VAD (`silero_vad.onnx`) | Voice activity detection | ONNX, fp32 | ~2.2 MB | **Committed, hash-pinned** |
| Silero VAD INT8 (`silero_vad_int8.onnx`) | Voice activity detection (fast path) | ONNX, int8 | ~2.3 MB | **Committed, hash-pinned** |
| DeepFilterNet3 (`dfn3_enc` / `dfn3_erb_dec` / `dfn3_df_dec.onnx`, composite `deepfilternet3`) | Speech enhancement (ERB mask + deep filter) | ONNX, fp32 | ~8.6 MB (3 files) | **Committed, hash-pinned, upstream pretrained (MIT OR Apache-2.0). Opt-in Landing "Enhance Speech".** |
| Demucs HT / v4 (`demucs_v4_quantized.onnx`) | Vocal-ratio waveform mask | ONNX, int8 | ~149 MB | **Optional / unshipped** in the default git tree |
| Diarization ONNX bundle | Speaker embedding + clustering | ONNX, fp32 | ~3 files | **Optional Blob-hosted, hash-pinned when present** |
| ECAPA-TDNN (`ecapa_tdnn.onnx`, WeSpeaker voxceleb ECAPA512) | Target-speaker embedding (192-D) | ONNX, fp32 | ~25 MB | **Optional, hash-pinned, not bundled** (`pnpm models:fetch-ecapa`; Apache-2.0) |

**Default isolation chain:** `['bsrnn_vocals']` (`src/core/ml-defaults.js`).
**Optional maximum chain:** `['bsrnn_vocals', 'rnnoise']` (user-selected maximum isolation).
**Optional speech enhancement:** `['deepfilternet3']` (Landing outcome `enhance_speech`).
`deepfilternet3` is a composite manifest entry (`composite: true`, `parts`) with no file of
its own; the integrity validator checks its three part files. MLWorker's `deepfilternet`
strategy runs `src/workers/DeepFilterNet.js` (libDF 0.5.6 port, pinned by
`tests/deepfilternet.test.js`): its own 960-point STFT/iSTFT, a separate branch that does
not claim the fused single-STFT invariant, in 10 s chunks with 3 s of re-run context.
Demucs is optional and unshipped; do not document it as the default. Spectral-mask
models (`bsrnn_vocals`, `rnnoise`) share one inference contract: `float32 [batch, 2049]`
STFT magnitudes in → sigmoid mask out (fft 4096, hop 1024, Hann, 48 kHz). VAD models
gate silence before diarization. Further upgrades (MDX-Net) must follow the same
manifest + integrity flow.

Shipped-model bytes are verified by `scripts/validate-model-integrity.mjs`
(`pnpm models:validate`) against `ModelManifest.js`. Do not add a second manifest.

**Inference calibration and the quality gate.** Each spectral entry carries
`inputNormalization: 'frame-max'` (the training contract in
`scripts/export_onnx_models.py`: magnitudes divided by the per-frame peak) and
`maskExponent: 0.5` (mask applied as `mask^0.5`); `rnnoise` also carries
`chainMaskExponent: 0.15`, used only when it follows BSRNN in the Maximum chain.
All are applied inside the one fused STFT pass and were chosen by measured SI-SDR on recorded speech,
including held-out audio (`docs/guides/AUDIO_QUALITY.md`). Do not "restore"
raw-magnitude input or `mask^1` without new measurements. `pnpm test:quality`
(`prod:verify` step `audio-quality`) runs the real `MLWorker.js` with the
shipped models over deterministic fixtures and fails on any pinned metric
dropping more than 0.5 dB; re-pin only with `node scripts/quality/quality-gate.cjs --update` and a
reviewed baseline diff. Its improvement tier (`improvementRequired`) holds
every listed pair at SI-SDR delta >= 0 dB and only grows, except through an
explicit, reasoned `improvementWaivers` entry in the baseline (**rule change
2026-11-10, owner-approved**; waived pairs print on every run and rejoin the
tier once they measure >= 0 dB). MLWorker first runs
`src/workers/MainsHumFilter.js`, an offline 50/60 Hz notch, once per channel per
Process before the model chain (no slider; its detection FFTs are not a model
STFT/iSTFT pass). Both shipped networks are single-frame and weak: the
default chain still lowers SI-SDR on some noisy inputs. Do not describe them
as more capable than the gate shows. DeepFilterNet3 is the reverse case: on
noisy recorded speech it beats both chains by 5-9 dB SI-SDR, but it scores far below
them on the gate's synthetic talker and suppresses synthetic whispers (it treats
that synthesis as noise). Its gate metrics are pinned as regressions only; do
not make it the default from gate numbers, and do not claim whisper safety.

**Dual worker note:** `src/workers/MLWorker.js` is the canonical offline worker
(Landing + `StemSeparation.js`). `public/app/ml-worker.js` is the legacy Engineer
real-time SAB path — do not add passthrough fallbacks there; new ML work targets
`MLWorker.js` only.

- Delivery: fetched from `/app/models/` (same-origin), cached in IndexedDB by
  `MLWorker.js`, integrity-checked via SHA-256 from `ModelManifest.js`.
- Execution providers: WebGPU preferred, WASM (SIMD, threaded) fallback.
  ONNX Runtime is always loaded from `/lib/ort.min.js` — never a CDN.
- Output contract: inference produces a **clean stem** (masked iSTFT); the
  **noise stem** is the sample-wise residual (`input − clean`). Both are
  returned as transferable `Float32Array`s.

---

## 5. Legacy Code (`public/app/`) — Migration Status

The Engineer Mode app under `public/app/` predates this architecture. It is in
**maintenance freeze** while the UI migrates to the `src/` layers:

- `public/app/pipeline-orchestrator.js` (the real-time monolith), the live-mic
  code in `app.js`, the auth client, and the license stub are **deleted**. Do
  not restore them from git history.
- The legacy offline path (`_runFallbackPipeline` in `app.js`) still works and
  remains the shipped UI until the new presentation layer replaces it.
- Do not add features to `public/app/`. New work targets `src/`.
- Legacy data invariants still enforced by tests/`scripts/validate.js`:
  **67 registered controls** (66 native range sliders plus Whisper mode) —
  `SLIDER_REGISTRY` in `slider-map.js` is the calibrated source of truth;
  `ParameterSchema.js` owns validated execution grouping and `app.js`
  `RENDER_SLIDERS` mirrors the registry for DOM rendering. The inline `SLIDERS`
  block remains for preset/test parsing. 32 `STAGES` in `slider-map.js`, presets
  covering all slider IDs, single STFT/iSTFT pass per processing path.
- Deleted legacy files (do not restore): `handoff-bridge.js`, `ai-engine-v2.js`,
  `speaker-ui.js`, `speaker-mixer.js`, `isolation-controls.js`, root `engineer.html`,
  root `landing.html`. Surfaces are `public/index.html` and `public/app/` only.

### 5.1 Engineer Mode v25 — Slider Discipline & UI Polish (shipped)

Hardening pass only — **not** an architecture rewrite. Scope stays in
`public/app/slider-*.js`, `app.js`, `index.html`, `style.css`, and
`processing-overlay.js`. Never reintroduce a second STFT/iSTFT. Never touch
`voice-isolate-processor.js` ring-buffer pointer math unless explicitly tasked.

| Module | Contract |
|---|---|
| `slider-calibration.js` | Pure `calibrate(id, raw)` + `getEffectiveDspParams(raw)`. UI ranges stay as displayed; **effective** values compress upper ranges (e.g. voiceIso 0–72 identity, 72–100 ease-out cubic → max effective ≈ 86). Coupling caps extreme combos; soft clamps de-risk gargling/pumping without snapping visible sliders. |
| `src/core/ParamMigration.js` | Versioned restore for saved controls. `gateAttack` is 0–200 ms everywhere it is applied (schema, Engineer registry, landing slider, `PlaybackMixer`). Legacy 201–500 ms values are reported and set to 200 ms; other out-of-range values are reported and reset to 5 ms. Do not silently clamp them in a new call site. |
| `slider-map.js` `SLIDER_HINTS` | Structured metadata (`purpose`, `bestFor`, `artifactRisk`, `pairedWith`, `modeDefaults`) for separation/whisper families; string hints still valid. |
| `slider-hint-ui.js` | Augments existing hint panels with expandable details — do not replace inline hints. |
| Slider lock UI | `data-locked` + SVG padlock; `toggleSliderLock(id)`; persist `vip-slider-locks` in `localStorage`; locked rows block drag, preset overwrite, and full reset (unless user chooses full reset). |
| `updateAudioMetrics()` | **One** writer for Voice %, Noise %, SNR dB to header / pipeline strip / neon pulse. Call after process complete and A/B toggle. |
| Collapsible sections | Native `<details>`/`<summary>` with non-empty summary text (a11y). |
| Processing overlay | Stage-aware `data-variant` (uploading → … → exporting). Always `hideProcessingOverlay()` in `runPipeline` `finally`. |

**Version:** `package.json` is the release source of truth and is currently
**25.0.2**. `pnpm mobile:sync-version` synchronizes Android/iOS, Capacitor user
agents, and the browser PWA manifest; Electron reads the same package version
and uses it in artifact names. `pnpm version:check` must pass before packaging
and verifies Web/PWA, Electron, Android, API health metadata, and download-page
asset naming (`versionCode` / `CFBundleVersion` = **250002**). Published GitHub
Release **`latest` = v25.0.3**. That tag still ships
`VoiceIsolate-Pro-25.0.2-win-x64.exe` because the package version was 25.0.2
when the installer was built. `claims.allowPackageFilenameOnNewerTag` records
the split. One Engineer Console ships to desktop browsers, Android browsers,
Capacitor, and Electron; do not fork a second mobile or desktop product UI.

**Release provenance is evidence-driven:** the current published APK and Windows
NSIS are valid `v25.0.3` release assets. They predate reviewed `main`
`f5b271892de7bb8aca85b351062dd81f9191f756`. Release notes name source commit
`038b3104e659be4c3914bd5ecd763e6141b98f16`, an ancestor of `main`, and that
note is not an embedded binary manifest. Do **not** claim Web, Android, Windows, `main`, and
the release tag are the same build unless `pnpm provenance:validate:strict`
passes. Machine-readable evidence:
[docs/releases/release-provenance.json](docs/releases/release-provenance.json).
Canonical download state: [docs/DOWNLOADS.md](docs/DOWNLOADS.md) and
[docs/releases/PLATFORM_SYNC.md](docs/releases/PLATFORM_SYNC.md). Validate live
routes/assets with `pnpm downloads:validate`.

After shared shell/UX/runtime or native WebView changes on `main`, rebuild the
affected native packages before claiming the published APK/EXE contains them:
`pnpm android:build:win`, `pnpm build:electron`, then publish and regenerate
provenance from the actual produced artifacts.

**Engineer DSP sliders (desktop-first):** rows are built by
`src/presentation/DspSlider.js` (`createDspSliderRow`) from `SLIDER_REGISTRY` in
`public/app/slider-map.js`. Do not reintroduce tiny hit targets, two-column rack
grids under ~1800px, or readout-only values without a synchronized number field.
Locks must block drag/keys/number/presets/reset. Guide:
[docs/guides/DSP_SLIDERS.md](docs/guides/DSP_SLIDERS.md).

**Google Drive (optional):** Landing + Engineer expose **Open from Drive** /
**Save to Drive** via `src/core/GoogleDriveBridge.js` + Firebase Google Auth
(`drive.file` scope). Never call from MLWorker / worklets / Process. Setup:
[docs/guides/GOOGLE_DRIVE.md](docs/guides/GOOGLE_DRIVE.md). ADR:
[docs/adr/002-google-drive-file-io.md](docs/adr/002-google-drive-file-io.md).

---

## 6. Commands

```bash
pnpm install --frozen-lockfile
pnpm dev              # Express dev server → http://localhost:3000 (serves /src too)
pnpm test             # Jest suites
pnpm lint             # ESLint flat config
pnpm validate         # scripts/validate.js structural checks (enforces this doc)
pnpm build            # copy public/ + src/ → build/
pnpm downloads:validate # live current-release/download contract
pnpm electron:dev     # Electron shell → http://localhost:3000 (run pnpm dev first)
pnpm build:electron   # production desktop installer (electron-builder)
```

Requirements: Node.js ≥ 22; CI/package manager uses **pnpm 11.3.0**. Use pnpm,
never npm/yarn.

```bash
pnpm mobile:sync-version   # Android/iOS metadata + Capacitor/PWA version sync
pnpm version:check         # cross-file version contract
pnpm provenance:validate  # provenance schema/claims; stale/unknown allowed
pnpm test:live             # Playwright headless Engineer pipeline smoke
pnpm test:shell-qa         # browser-driven shell guards + entry-point journey
pnpm test:calibration      # upload -> Process -> DONE, slider calibration
pnpm test:quality          # SI-SDR gate: real MLWorker + shipped ONNX models
pnpm test:privacy-runtime  # Chromium egress recorder over Landing + Engineer journeys
pnpm prod:verify           # THE production gate (static + browser; --network, --no-browser)
```

**`pnpm prod:verify` is the single definition of "verified".** `ci.yml` runs it
on every PR and `main` push (all tiers, `--network --desktop` under xvfb).
Production itself is not gated by it: `vercel.json` sets
`git.deploymentEnabled.main: true` (Randy, Dec 20 2026), so merges to `main`
auto-deploy via the Vercel Git integration regardless of the `ci` verdict —
do not flip that without Randy's word, and do not describe prod as gated.
`deploy.yml` starts from a successful `ci` run on a `main` push and redundantly
re-deploys that run's `head_sha` in a serialized group, skipping a SHA that is
no longer the tip of `main`. It never builds PR code (a `workflow_run` job holds secrets);
previews belong to the Vercel Git integration. `release-build.yml` calls
`ci.yml` on the immutable triggering SHA before building. Do not add a second, weaker success definition to another
workflow, and do not suppress a gate step with `continue-on-error` or `|| true`.
Workflow edits go in both `.github/workflows/` and `docs/ci-patches/`
(`pnpm ci:check-patches` fails on drift).

---

## 7. Target-Speaker Enrollment (ECAPA optional, mel voiceprint fallback)

Per blueprint v2.1 §III — session-scoped speaker focus. When the optional
`ecapa_tdnn` model is installed (`pnpm models:fetch-ecapa`, SHA-256 pinned in
`ModelManifest`, git-ignored, ~25 MB) enrollment and isolation use ECAPA-TDNN
embeddings scored in `SpeakerEmbeddingWorker`; otherwise, or on any ECAPA
failure, they fall back to the on-device mel voiceprint. Guide:
[docs/guides/TARGET_SPEAKER.md](docs/guides/TARGET_SPEAKER.md).

| Parameter | ECAPA path (optional) | Mel fallback (always available) |
|---|---|---|
| Minimum enrollment | **≥ 0.4 s** speech energy (UI typically 1–3 s) | same |
| Embedding | **ECAPA-TDNN 192-D** (WeSpeaker voxceleb ECAPA512, Kaldi fbank 80) | 24-D mel voiceprint (`TargetSpeaker.extractLocalVoiceprint`) |
| Windows | 1.5 s, 0.5 s hop | 0.2 s, 0.05 s hop |
| Similarity | Cosine; threshold **0.35** (soft width 0.08), `ECAPA_SIMILARITY` | Cosine; threshold **0.42** (soft width 0.12) |
| Measured (LibriSpeech test-clean, 10 speakers) | EER 1.9 %; at 0.35 target missed on 2.2 %, others passed on 1.6 % of windows | EER 37 % on speech windows; at 0.42 others passed on 71 % |
| Soft gain | Per-sample gain curve, **15 ms** smooth + rate limit (anti-click) | same |
| Diarization fusion | Cluster mean ECAPA embeddings → best match ≥ 0.35 | Cluster mean voiceprints → best match ≥ 0.25 |
| Persistence | Session / in-memory embedding in UI | same |

The blueprint's cosine 0.75 is **not** used: at 1.5 s windows it rejected 95 %
of target windows (it suits full-utterance verification, not windowed
isolation). Re-measure with `node scripts/quality/speaker-eval.mjs <dir>`
before changing `ECAPA_SIMILARITY`. The mel fallback separates speakers poorly;
do not describe it as speaker verification. **Do not claim "full target mask
fusion inside ML STFT"**: isolation is a time-domain gain on the clean stem.

**ECAPA diarization leg (E1, Dec 25, 2026):** `src/core/EcapaDiarization.js`
refines base diarization segments by clustering 1.5 s window embeddings at
the 0.35 threshold, wired into `SpeakerDetection.detectSpeakers` behind the
opt-in flag only (`localStorage vip-ecapa-diarization=1` or
`VIP_ECAPA_DIARIZATION=true`; default off, worker/model never touched when
off). The loader pin-checks the `ecapa_tdnn` ModelManifest entry before any
host is created, and the worker re-verifies SHA-256 before a session exists.
Flag off, model absent, pin mismatch, or any embedding failure returns the
base segments unchanged with a named reason — no partial relabel, no
substituted model. The model stays optional/not bundled; do not download or
bundle it as part of this leg. DER for the leg is measured by
`scripts/quality/b2-speaker-eval.cjs` only when the real pin-verified model
is installed (synthetic fixtures; unavailable leg reports `der: null`).
Sortformer remains held/opt-in, untouched by this leg.

---

## 8. Ring-Buffer & Overlap-Add Constants (Non-Negotiable)

Codified in `src/core/ring-buffer-constants.js` and mirrored in `public/app/ring-buffer.js`
for AudioWorklet / legacy worker glue:

```javascript
const QUANTUM = 128;           // AudioWorklet render quantum
const FFT_SIZE_LIVE = 1024;    // Historical ring-buffer constant (legacy SAB path)
const FFT_SIZE_CREATOR = 4096; // Offline spectral / forensic sizing reference
const HOP_SIZE = 512;          // 75% overlap when FFT = 4 × HOP
const QUANTA_PER_HOP = HOP_SIZE / QUANTUM; // MUST be integer (4)
```

**Hard rules:**
1. `HOP_SIZE % QUANTUM === 0` — enforced by `validateRingBufferConstants()`.
2. `QuantumHopBridge` accumulates exactly `QUANTA_PER_HOP` quanta before each hop advance.
3. Analysis and synthesis use **symmetric periodic Hann**; reconstruction divides by the summed window² envelope (COLA).
4. **Product is upload-only** (`Permissions-Policy: microphone=()`). Real-time AudioWorklets are **playback-only** Gate + DeEsser + TruePeakLimiter (`/src/workers/GateProcessor.js`, `DeEsserProcessor.js`, `TruePeakLimiterProcessor.js`; the third added 2026-11-10, owner-approved) — **not** a full spectral Live-Mode mic path and **not** a sub-10 ms isolation claim.
5. Offline isolation STFT lives in **`src/workers/MLWorker.js`** (`fused-spectral-single-stft` for DEFAULT `bsrnn_vocals`; serial multi-STFT only for mixed/waveform chains e.g. Demucs). `EngineerSpectralControls.js` applies the Process snapshot inside that existing frame loop; the `app.js` `_spectralStageAsync` fallback still uses one STFT/iSTFT when ML is unavailable. That fallback, and the other fixed offline paths (`dsp-core`, `fft-bridge`, `dsp-bootstrap`, `offline-processor`, `reconstructPassThrough`), frame with `paddedFrameCount` / `paddedSample`: each frame starts at `f·hop − (N−hop)`, samples outside the file are odd-reflected, and overlap-add divides by the true window² sum. Do not go back to `floor((L−N)/H)+1` plus a half-peak divisor — that silenced about 85 ms at each end. `hop === fftSize` stays one analysis window (the static spectrogram); it is not a synthesis preset.
   The fused path transforms a **real** frame with `realFftForward` / `realFftInverse` — a half-length complex FFT plus untangle, ~1.8× faster than the n-point transform it replaced, and numerically pinned to it by `tests/mlworker-real-fft.test.js`. The mirrored negative-frequency half is never materialised; do not reintroduce it. `fftInPlace` remains the general complex transform these are built on.
   `EngineerSpectralControls.applyFrame` sees **un-normalised** STFT units (a −20 dBFS broadband frame measures ≈ 4, a −20 dBFS sine ≈ 102 at its bin), so no threshold in it may be a bare dBFS constant. `nrFloor` is the floor of the **combined** per-bin reduction (the NR term alone never cuts below 0.18), and `breathControl` detects breath frames relative to a slow speech-level tracker. `tests/engineer-spectral-control-sensitivity.test.js` pins both and checks every Process-time spectral id changes the output somewhere in its range.
6. Tests in `tests/overlap-add.test.js` must pass before merging ring-buffer changes.

Lock-free `SharedRingBuffer` / `RingBuffer` FIFO transport remains in `public/app/ring-buffer.js` for legacy glue; production ML does not require a live-mic SAB ring path.

---

## 9. Desktop (Electron) Security

Implementation: `electron/main.cjs`, `electron/preload.cjs`, `electron/ipc-channels.cjs`.

```javascript
webPreferences: {
  contextIsolation: true,   // REQUIRED
  nodeIntegration: false,   // REQUIRED
  sandbox: true,            // REQUIRED
  preload: path.join(__dirname, 'preload.cjs'),
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
}
```

- All IPC via `contextBridge` → `window.vipDesktop` only. No `require` in renderer.
- **The sandboxed preload may `require('electron')` and nothing else.** A local
  `require` fails with "module not found" and silently removes the whole bridge
  (this shipped: native open/save and the filesystem model cache were dead). The
  IPC channel map is therefore inlined in `preload.cjs` and pinned equal to
  `ipc-channels.cjs` by `tests/electron-navigation-policy.test.js`.
- Trust policy lives in `electron/navigation-policy.cjs` (pure, unit-tested):
  every handler registers through `handleTrusted` (sender must be the main
  window's top frame on `vip://app` or, in dev, the dev-server origin);
  `will-navigate` + `will-redirect` keep the main window on the app origin;
  sign-in popups open only on the app's Firebase auth domain or
  accounts.google.com, stay inside the OAuth flow and cannot open windows;
  `shell.openExternal` only receives http/https/mailto; model-cache paths
  resolve through the symlink-aware `resolveInsideReal`. Runtime proof:
  `xvfb-run -a pnpm test:electron-security` (`prod:verify --desktop`).
- File I/O and model cache: main process with native dialogs (`vip:open-file`, `vip:save-file`, `vip:model-cache-path`).
- Local SAM-Audio worker: the renderer never fetches `127.0.0.1`. `services/sam-audio/server.py`
  answers no CORS and refuses any request carrying an `Origin`, so no page (web or `vip://app`) can
  read it; the web and `vip://` CSPs also block it via `connect-src`
  (`electron/vip-csp.cjs`, one strict policy, no inline-script exception). Separation and cancellation go through
  `vip:sam-worker-separate` / `vip:sam-worker-cancel` → `electron/sam-proxy.cjs`, which validates the
  request, refuses ports below 1024, confirms `/health` reports `sam-audio-worker` before sending PCM,
  caps concurrent jobs and response size, and talks to a fixed loopback host and fixed paths. Text
  prompts only.
- Stripe / payment keys: main process or server only — never exposed to renderer.
- Packaging: `pnpm build:electron` → `electron-builder`; signing hooks may be configured, but verify the produced binary before claiming a signed artifact.

Long-term: evaluate **Tauri 2** for unified desktop + Android (8–12 week pilot per roadmap).

---

## 10. Platform Model Storage Strategy

| Platform | Primary cache | Fallback / notes |
|---|---|---|
| **Web** | IndexedDB + SHA-256 verify | Cache API; browser quota varies by engine/device |
| **Desktop (Electron)** | Filesystem (`app.getPath('userData')/models`) | Do not rely solely on IndexedDB |
| **Android** | App-scoped / packaged storage | Keep standard package memory/size limits; optional weights only when explicitly supported |

All platforms share `src/core/ModelManifest.js` as the canonical manifest.

---

## 11. Conventions

- Single quotes, semicolons, 2-space indent. `camelCase` vars, `UPPER_CASE`
  constants, `PascalCase` classes.
- Audio hot paths: `Float32Array` only; acquire scratch buffers from
  `BufferPool`, release them in `finally`.
- AudioParam changes: `setTargetAtTime()` (smooth), never bare `value =` jumps
  during playback.
- Async: wrap in try/catch, log with a `[VIP]` prefix, never swallow errors.
- Worker calls carry a timeout and reject on stall; UI falls back gracefully
  (passthrough stems) when ONNX Runtime is unavailable.
