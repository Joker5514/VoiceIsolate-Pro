# Android / desktop download artifacts

Large installers are **not committed to git**. End-user binaries are published through [GitHub Releases](https://github.com/Joker5514/VoiceIsolate-Pro/releases), and the web download hub is https://voice-isolate-pro.vercel.app/download/.

**Repository version:** `25.0.4` · native build number `250004`  
**Target release for current download links:** [`v25.0.4`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.4) — the links below resolve only after that release is published  
**Previous GitHub `releases/latest` (non-prerelease):** [`v25.0.3`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.3) (2026-09-09)  
**Audit `origin/main` snapshot (2026-12-25):** `5d8b9a534cfe7a9402b513e1b5fae0cb8d052507`

Desktop browsers, Android browsers, Capacitor Android, and Electron Windows share one upload-only shell. See [`docs/releases/release-provenance.json`](../docs/releases/release-provenance.json) before making any cross-platform same-build claim.

## Android APK

| Channel | URL |
|---|---|
| Current APK (v25.0.4 debug build) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/app-debug.apk |
| Pinned `v25.0.4` | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/app-debug.apk |
| Historical releases | https://github.com/Joker5514/VoiceIsolate-Pro/releases |

Asset:

- File: `app-debug.apk` (release `v25.0.4`)
- Type: Android sideload/debug APK — not from Google Play, not Play-signed
- Size: `177755381` bytes
- SHA-256: `832af4389df7e27260ff31a21e7d087d3b7fa8a6c95f79c06ab3f5cc9a3b020c`
- Built locally from `0eb3c540654c16d4e26e6a9578c40a4b7511a473`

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
| Current installer (v25.0.4, pinned; not `releases/latest`) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/VoiceIsolate-Pro-25.0.4-win-x64.exe |
| Pinned `v25.0.4` | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/VoiceIsolate-Pro-25.0.4-win-x64.exe |
| Historical releases | https://github.com/Joker5514/VoiceIsolate-Pro/releases |

Asset:

- File: `VoiceIsolate-Pro-25.0.4-win-x64.exe`
- Type: Windows x64 NSIS installer, unsigned (Microsoft SmartScreen may warn)
- Runtime: Electron 42, which reached end of life on Oct 20, 2026 (Electron 45 upgrade PR #1128 is open)
- Size: `214081948` bytes
- SHA-256: `0b3998a1aff08b586276e8fe881791117eff327bf1a08212e871fb5662ecea19`
- Built locally from `0eb3c540654c16d4e26e6a9578c40a4b7511a473`
- Auto-update needs `latest.yml` and `VoiceIsolate-Pro-25.0.4-win-x64.exe.blockmap` on the same release

Build locally:

```bash
pnpm setup:electron
pnpm build:electron        # dist/electron/VoiceIsolate-Pro-25.0.4-win-x64.exe
pnpm build:electron:dir    # dist/electron/win-unpacked/
```

A published Windows binary may be unsigned even though the build system contains signing hooks; verify the signature separately before claiming a signed release.

## Validation

```bash
pnpm downloads:validate
```

This validates the GitHub release named by `release-provenance.json` `tag`, public web routes, direct download routes, repo documentation, redirects, and provenance metadata without downloading the large binaries. While v25.0.4 is still a draft, the GitHub release lookup for that tag fails, so this command cannot pass until the release is published.

See also:

- [`docs/DOWNLOADS.md`](../docs/DOWNLOADS.md)
- [`docs/guides/ANDROID.md`](../docs/guides/ANDROID.md)
- [`docs/guides/electron-desktop.md`](../docs/guides/electron-desktop.md)
