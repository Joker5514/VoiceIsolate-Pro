<p align="center">
  <img src="public/icon.jpg" alt="VoiceIsolate Pro logo" width="160" />
</p>

<h1 align="center">VoiceIsolate Pro</h1>

<p align="center">
  <strong>Upload-only voice isolation and audio enhancement — processed locally, on your device.</strong>
</p>

<p align="center">
  <a href="https://voice-isolate-pro.vercel.app/"><strong>Web App</strong></a> ·
  <a href="https://voice-isolate-pro.vercel.app/app/"><strong>Engineer Console</strong></a> ·
  <a href="https://voice-isolate-pro.vercel.app/download/"><strong>Downloads</strong></a> ·
  <a href="docs/README.md"><strong>Documentation</strong></a>
</p>

<p align="center">
  <a href="https://github.com/Joker5514/VoiceIsolate-Pro/actions/workflows/deploy.yml"><img src="https://github.com/Joker5514/VoiceIsolate-Pro/actions/workflows/deploy.yml/badge.svg?branch=main" alt="CI and deploy status" /></a>
  <a href="https://github.com/Joker5514/VoiceIsolate-Pro/releases/latest"><img src="https://img.shields.io/github/v/release/Joker5514/VoiceIsolate-Pro?display_name=tag&label=release" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white" alt="Node 22+" />
  <img src="https://img.shields.io/badge/pnpm-11.3.0-f69220?logo=pnpm&logoColor=white" alt="pnpm 11.3.0" />
  <img src="https://img.shields.io/badge/processing-100%25%20local-2563eb" alt="100% local processing" />
  <img src="https://img.shields.io/badge/license-proprietary-lightgrey" alt="Proprietary license" />
</p>

---

## Overview

VoiceIsolate Pro accepts uploaded audio and video files and performs local
analysis, voice isolation, enhancement, playback mixing, and export. There is
intentionally **no live-microphone ingestion** and no server-side audio
processing path: your files stay on your device.

**Workflow:** Upload → Analyze → Isolate / Enhance → Compare (A/B) → Export.
The original file is never modified.

## Features

- **Voice isolation & stems** — clean-voice and background stems with
  low-latency Live-Mix playback controls.
- **Engineer Console** — full studio/forensic surface: waveform and
  spectrogram selection, diagnostics, and deep metrics.
- **Local ML + DSP** — ONNX Runtime Web with WebGPU when available and WASM
  fallback, plus deterministic DSP. Model families include a band-split
  vocal-mask network, an optional second-stage noise-suppression mask, and
  Silero VAD (see [`docs/guides/MODEL_DELIVERY.md`](docs/guides/MODEL_DELIVERY.md)).
- **A/B comparison** — Raw / Processed / Removed (Delta) switching.
- **Privacy by design** — no telemetry, no cloud inference, works offline.
  Optional Google Drive file transfer is user-initiated and separate from
  processing.
- **One codebase, three surfaces** — Web, Capacitor Android, and Electron
  Windows share the same upload-only product shell.

> **Honest limits:** the spectral models are small custom networks trained on
> synthetic mixtures; quality on real recordings varies. The Android package
> below is a debug/sideload APK and the Windows installer may be unsigned.
> iOS is outside the supported v1.0 platform scope.

## Downloads

| Platform | Link |
|---|---|
| Web app | https://voice-isolate-pro.vercel.app/ |
| Engineer Console | https://voice-isolate-pro.vercel.app/app/ |
| Android debug APK (v25.0.2, Dec 19 2026 prerelease) | [app-debug.apk](https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.2-debug-20261219/app-debug.apk) |
| Windows x64 installer (v25.0.3 release, Sep 9 2026; file version 25.0.2) | [VoiceIsolate-Pro-25.0.2-win-x64.exe](https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.3/VoiceIsolate-Pro-25.0.2-win-x64.exe) |
| Latest GitHub Release (v25.0.3 — the newer Android APK is a prerelease, so `latest` does not resolve to it) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/latest |
| Download hub | https://voice-isolate-pro.vercel.app/download/ |

Repository version: **25.0.2** (Android `versionCode` **250002**). Release
provenance and asset metadata live in
[`docs/releases/release-provenance.json`](docs/releases/release-provenance.json)
and [`docs/DOWNLOADS.md`](docs/DOWNLOADS.md) — web, Android, Windows, `main`,
and release tags are not automatically the same build.

## Quick start (development)

Requirements: Node.js 22+ (CI uses Node 24) and pnpm 11.3.0.

```bash
git clone https://github.com/Joker5514/VoiceIsolate-Pro.git
cd VoiceIsolate-Pro
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

Open http://localhost:3000/ (Landing) or http://localhost:3000/app/
(Engineer Console).

## Quality gates

```bash
pnpm prod:verify                 # static + real-Chromium tiers
pnpm prod:verify -- --no-browser # static tier only
pnpm lint && pnpm test           # individual gates
```

`prod:verify` runs repository integrity, version sync, lint, Jest, DSP
isolation, static and runtime privacy checks, model/worklet integrity,
provenance, the production build, and browser smokes, then writes
`output/prod-verify/report.json` tagged with the commit SHA.

## Architecture

Canonical contributor rules are in [`CLAUDE.md`](CLAUDE.md). New code follows
four layers:

```text
src/core/          pure primitives / contracts
src/workers/       workers and approved AudioWorklets
src/pipeline/      ingestion, orchestration, playback, export
src/presentation/  DOM / presentation adapters
```

Key constraints: upload-only (`getUserMedia` is forbidden), inference stays
local, no slider-triggered ML inference, no third-party runtime CDN scripts,
Electron keeps `contextIsolation: true` / `nodeIntegration: false` /
sandboxing, and Android release builds keep WebView debugging disabled.
`public/app/` is a shipped compatibility surface — targeted fixes only; new
architecture belongs in `src/`.

## Repository layout

| Path | Purpose |
|---|---|
| `src/` | Layered application source (core, workers, pipeline, presentation) |
| `public/` | Shipped web surfaces, models, and compatibility console |
| `android/` · `electron/` | Capacitor Android and Electron Windows shells |
| `tests/` | Jest test suites |
| `docs/` | Documentation — start at [`docs/README.md`](docs/README.md) |
| `docs/audits/` | Point-in-time audit reports (historical evidence) |
| `scripts/` | Build, verification, and release tooling |

## Documentation

Start at [`docs/README.md`](docs/README.md). Current docs are separated from
point-in-time material under `docs/audits/`, `docs/archive/`, and
[`LEGACY.md`](LEGACY.md); historical files record their state at the time and
are not silently rewritten to match current `main`.

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Architecture and security rules in
[`CLAUDE.md`](CLAUDE.md) take precedence over older design or audit documents.
Security reports: see [`SECURITY.md`](SECURITY.md).

## License

Proprietary / `UNLICENSED` as declared in `package.json`. All rights reserved
unless the repository owner states otherwise. See [`LICENSE`](LICENSE).
