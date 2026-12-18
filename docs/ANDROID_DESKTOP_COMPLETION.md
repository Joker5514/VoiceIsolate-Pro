# Android + Desktop Completion (swarm consensus, 2026-12-18)

## Verified state
- Web live. Capacitor 8.7.1 shell, appId `com.voiceisolatepro.app`, minSdk 26.
- compile/target SDK **36** (was 35); AGP 8.7.2 + `suppressUnsupportedCompileSdk=36` until an AGP bump is device-verified.
- Release signing already wired in `android/app/build.gradle` via env/`key.properties`; template at `android/key.properties.example`. Keystores now gitignored (`*.jks`, `*.keystore`, `key.properties`).
- Electron: NSIS target, `electron-updater` wired in `electron/main.cjs`, GitHub publish provider in `electron/electron-builder.yml`. Unsigned by default.
- Local builds: `pnpm android:build:win` (debug APK), `pnpm android:bundle:win` (signed AAB), `pnpm build:electron` (NSIS installer).
- Decode stall: `safeDecodeAudioData` now bounded by a size-scaled watchdog (60s + 10s/10MB, cap 300s) with `[VIP][decode]` start/ok/TIMEOUT instrumentation. Bounded resume already existed (PR #1007).

## Randy-only blockers (no agent can do these)
1. Generate + back up upload keystore (command in `key.properties.example`); fill `android/key.properties` or env vars.
2. Google Play developer account ($25 one-time) + identity verification.
3. Closed testing: 12+ testers opted in for 14 days (personal accounts) before production access.
4. Real-device test on the S24: install debug APK, decode a large m4a past the old 97% stall, check `[VIP][decode]` logs.
5. Windows code-signing certificate (optional; unsigned NSIS triggers SmartScreen).

## Privacy policy draft (host at a public URL before Play submission)
VoiceIsolate Pro processes audio **on your device**. Files you open are decoded and
processed locally; audio is not uploaded to our servers. The app requests storage/media
permission only to let you pick audio/video files, and notification permission only for
processing status. No account is required for core processing. Optional online features
(model downloads, update checks) contact our servers / GitHub and may log standard
request metadata (IP, user agent). We do not sell personal data. Contact: the developer
email listed on the store page. (Review before publishing; add effective date + entity.)

## Play listing draft
- Title: VoiceIsolate Pro — Voice Isolation & Audio Cleanup
- Short: Isolate voices and remove noise from recordings, entirely on-device.
- Full: Upload a recording and VoiceIsolate Pro separates the voice from background
  noise using on-device ML + classical DSP. Spectrogram/waveform workbench, A/B compare,
  hum gate, stems, engineer controls, WAV export. Your audio never leaves your phone.
- Data safety: no data collected/shared for core processing (verify against final build
  incl. analytics/update checks before submitting the form).
- Category: Music & Audio. Content rating: Everyone (verify questionnaire).
