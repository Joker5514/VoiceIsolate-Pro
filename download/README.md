# Android / desktop download artifacts

Large installers are **not committed to git**. End-user binaries are published through [GitHub Releases](https://github.com/Joker5514/VoiceIsolate-Pro/releases), and the web download hub is https://voice-isolate-pro.vercel.app/download/.

**Repository version:** `25.0.2` · native build number `250002`  
**GitHub `releases/latest` (non-prerelease):** [`v25.0.3`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.3) — the Android APK below is a newer prerelease, not a `v25.0.3` asset  
**Release published:** `2026-09-09T23:31:43Z`  
**Reviewed source:** `adc5c4fd96ee5859cbf4e285c7ceb2b533889e8d`  
**Audit `origin/main` snapshot (2026-12-25):** `5d8b9a534cfe7a9402b513e1b5fae0cb8d052507`

Desktop browsers, Android browsers, Capacitor Android, and Electron Windows share one upload-only shell. The published assets below are valid downloads and predate reviewed `main`. See [`docs/releases/release-provenance.json`](../docs/releases/release-provenance.json) before making any cross-platform same-build claim.

## Android APK

| Channel | URL |
|---|---|
| Current published APK (prerelease, not `releases/latest`) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.2-debug-20261219/app-debug.apk |
| Pinned `v25.0.2-debug-20261219` | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.2-debug-20261219/app-debug.apk |
| Historical releases | https://github.com/Joker5514/VoiceIsolate-Pro/releases |

Published asset:

- File: `app-debug.apk` (release `v25.0.2-debug-20261219`)
- Type: Android sideload/debug APK
- Size: `147592950` bytes
- SHA-256: `753d30f3508187bd243bf8c9678510651758931d04ecf699ee0201d03fa41c7e`
- GitHub asset updated: `2026-12-19T20:20:39Z`

Build locally:

```bash
pnpm android:build:win     # Windows host → dist/android/VoiceIsolate-Pro-android-debug.apk
pnpm android:build         # Unix host → debug APK under android/app/build/outputs/apk/debug/
pnpm android:bundle        # release AAB under android/app/build/outputs/bundle/release/
```

WebView debugging is controlled by `BuildConfig.DEBUG`; release builds must keep it disabled.

## Windows x64

| Channel | URL |
|---|---|
| Via GitHub `releases/latest` (currently `v25.0.3`, 2026-09-09) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/latest/download/VoiceIsolate-Pro-25.0.2-win-x64.exe |
| Pinned `v25.0.3` | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.3/VoiceIsolate-Pro-25.0.2-win-x64.exe |
| Historical releases | https://github.com/Joker5514/VoiceIsolate-Pro/releases |

Published asset:

- File: `VoiceIsolate-Pro-25.0.2-win-x64.exe`
- Type: Windows x64 NSIS installer
- Size: `144667075` bytes
- SHA-256: `926cab42ff8453f812de52bd66368553f708c2747556ed191dabaca66f2ce4c8`
- GitHub asset updated: `2026-09-09T23:31:43Z`

Build locally:

```bash
pnpm setup:electron
pnpm build:electron        # dist/electron/VoiceIsolate-Pro-25.0.2-win-x64.exe
pnpm build:electron:dir    # dist/electron/win-unpacked/
```

A published Windows binary may be unsigned even though the build system contains signing hooks; verify the signature separately before claiming a signed release.

## Validation

```bash
pnpm downloads:validate
```

This validates the current GitHub release, public web routes, direct download routes, repo documentation, redirects, and provenance metadata without downloading the large binaries.

See also:

- [`docs/DOWNLOADS.md`](../docs/DOWNLOADS.md)
- [`docs/guides/ANDROID.md`](../docs/guides/ANDROID.md)
- [`docs/guides/electron-desktop.md`](../docs/guides/electron-desktop.md)
