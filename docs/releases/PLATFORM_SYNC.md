# Platform release status

This document describes what is **published**, what is **current in source**, and what is **proven**. It intentionally avoids inferring native build identity from a tag, release description, or repository HEAD.

| Field | Current value |
|---|---|
| Reviewed source | `adc5c4fd96ee5859cbf4e285c7ceb2b533889e8d` (2026-12-23, PR #1051) |
| Audit `origin/main` snapshot (2026-12-25) | `5d8b9a534cfe7a9402b513e1b5fae0cb8d052507` (41 commits after reviewed source at that snapshot; counts grow as `main` moves) |
| Package version | `25.0.4` / native build number `250004` |
| GitHub `releases/latest` (non-prerelease) | [`v25.0.3`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.3) (published 2026-09-09; the Dec 19 Android prerelease is newer but is not `releases/latest`) |
| Android asset (v25.0.3, historical) | `VoiceIsolate-Pro-android-debug.apk` · 101,650,376 bytes · SHA-256 `70317aaa84c3f2ca286115a878fd79978de80e8df0a2cc9538201bf9bf7dc626` · updated `2026-09-09T23:31:41Z` |
| Windows asset | `VoiceIsolate-Pro-25.0.2-win-x64.exe` · 144,667,075 bytes · SHA-256 `926cab42ff8453f812de52bd66368553f708c2747556ed191dabaca66f2ce4c8` · updated `2026-09-09T23:31:43Z` |
| Windows release-note source | `038b3104e659be4c3914bd5ecd763e6141b98f16` (473 commits behind reviewed source `adc5c4fd`; 514 commits behind audit `main` `5d8b9a53`; not an embedded binary manifest) |
| Current Android APK | [`v25.0.4`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.4) `app-debug.apk` · 177,755,381 bytes · SHA-256 `832af4389df7e27260ff31a21e7d087d3b7fa8a6c95f79c06ab3f5cc9a3b020c` · built locally 2027-01-01 from `0eb3c540654c16d4e26e6a9578c40a4b7511a473` (debug/sideload, not Play-signed; v25.0.4 release is a draft until published). Previous: [`v25.0.2-debug-20261219`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.2-debug-20261219) `app-debug.apk` · 147,592,950 bytes · SHA-256 `753d30f3508187bd243bf8c9678510651758931d04ecf699ee0201d03fa41c7e` |
| Android tag target | `6cc13a3892be448959c333e1e687ed222c23f93e` (56 commits behind reviewed source `adc5c4fd`; 97 commits behind audit `main` `5d8b9a53`; Codemagic debug build, not Play-signed) |
| Pinned Android URL | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/app-debug.apk |
| Pinned Windows URL | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/VoiceIsolate-Pro-25.0.4-win-x64.exe (unsigned, Electron 42 EOL; 214,081,948 bytes · SHA-256 `0b3998a1aff08b586276e8fe881791117eff327bf1a08212e871fb5662ecea19`) |
| Web | Production responds and `/app/ml-worker.js` byte-matched reviewed source on 2026-12-23; no immutable Vercel deployment SHA is recorded, so Web stays `unknown` in provenance |
| Sync verdict | **Not synchronized.** The published APK and EXE predate reviewed `main`. Do not describe Web, Android, Windows, `main`, and the release tag as the same build. `pnpm provenance:validate:strict` fails until all three are rebuilt/redeployed from one SHA and recorded. |
| Download honesty | The public APK is **not** a `v25.0.3` asset. Catch-all `/download/*.apk` and `/download/*.exe` redirects to `releases/latest` were removed so unknown names cannot silently fetch a September asset; explicit `25.0.0`/`25.0.1` installer-name redirects to the `25.0.2` file via `releases/latest` were also removed. |

Machine-readable evidence: [`release-provenance.json`](release-provenance.json).

## Version sources of truth

| Surface | Source | Expected |
|---|---|---|
| Package / Electron artifact name | `package.json#version` | `25.0.2` |
| Android version | `android/app/build.gradle` | `25.0.2` / `250002` |
| Capacitor user agent | `capacitor.config.json` | `VoiceIsolatePro/25.0.2` |
| iOS metadata | `ios/App/App/Info.plist` | `25.0.2` / `250002` |
| Download page | `public/download/index.html` | Windows installer from `v25.0.3`; Android APK from prerelease `v25.0.2-debug-20261219`; page still shows repository `v25.0.2` |
| Release evidence | GitHub Release API + `release-provenance.json` | asset name, size, digest, URL |

The iOS project is kept version-aligned for repository consistency, but **iOS is outside the supported v1.0 platform scope** and no current iOS release artifact is published.

## What "synchronized" means

Web, Android, and Windows may be called synchronized only when all of these are true:

1. Each platform was built/deployed from the same full Git SHA.
2. The exact artifacts/deployment are recorded in `release-provenance.json`.
3. Native SHA-256 digests and byte sizes match the published release assets.
4. The Web deployment has immutable deployment evidence for that same SHA.
5. `pnpm provenance:validate:strict` passes.

A release description that says packages "match" is not sufficient evidence by itself.

## Shared shell

Desktop browsers, Android browsers, Capacitor Android, and Electron Windows load one upload-only product shell from source: Landing at `/` and the Engineer Console at `public/app/`. Android Chrome uses the website. The APK and the EXE are separate packages. They match the website only when each one was built from the commit that website is serving. That commit match is not proven here.

## What the v25.0.3 release notes list

These items are named in the v25.0.3 release notes. They are on reviewed `main` because `038b3104e659be4c3914bd5ecd763e6141b98f16` is an ancestor of that commit. Later `main` commits are not in the published APK or EXE.

| Fix | Platform |
|---|---|
| `MLWorker.cacheRequest` 30s timeout — prevents indefinite freeze | Electron (primary), all |
| `ProcessingOrchestrator.initialize()` timer leak on early abort | All |
| `PlaybackMixer` `AudioContext` try/catch — crash guard before user gesture | Android WebView, iOS Safari |
| `_cancelledId` token — cancel unblocks `_processChain` immediately | All |
| Integrity-first model cache (always re-verify cached bytes) | All |
| Quick Clean capability gate (blocks unshipped/unpinned models) | All |
| Responsive breakpoints 900px / 480px | Web, Android WebView |

## Rebuild steps (next release)

```bash
pnpm install --frozen-lockfile
pnpm version:check
pnpm lint
pnpm test:ci
pnpm validate
pnpm build
pnpm android:build:win
pnpm build:electron
```

## Verify current downloads

```bash
pnpm downloads:validate
```

For manual inspection only:

```bash
curl -sI "https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.2-debug-20261219/app-debug.apk"
curl -sI "https://github.com/Joker5514/VoiceIsolate-Pro/releases/latest/download/VoiceIsolate-Pro-25.0.2-win-x64.exe"
```
