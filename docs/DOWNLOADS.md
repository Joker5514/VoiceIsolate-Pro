# Downloads — VoiceIsolate Pro

This is the canonical human-readable download record for the current product line.
Machine-readable release evidence lives in [`releases/release-provenance.json`](releases/release-provenance.json).

## Current product and release

- **Repository package version:** `25.0.4` (Android `versionCode` `250004`)
- **Reviewed source (provenance JSON):** `adc5c4fd96ee5859cbf4e285c7ceb2b533889e8d` (2026-12-23, PR #1051)
- **Audit `origin/main` snapshot (2026-12-25):** `5d8b9a534cfe7a9402b513e1b5fae0cb8d052507` (41 commits after reviewed source at that snapshot; counts grow as `main` moves — see `auditMain` in provenance JSON; published APK/EXE still stale)
- **Target release for current download links:** [`v25.0.4`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.4) — links resolve only after that release is published
- **Previous GitHub `releases/latest` (non-prerelease):** [`v25.0.3`](https://github.com/Joker5514/VoiceIsolate-Pro/releases/tag/v25.0.3) (2026-09-09)
- **Release published:** `2026-09-09T23:31:43Z`
- **Release notes source:** `main` @ `038b3104e659be4c3914bd5ecd763e6141b98f16` (ancestor of reviewed source; not an embedded binary manifest)
- **Windows filename on v25.0.4:** `VoiceIsolate-Pro-25.0.4-win-x64.exe`
- **Published platforms:** Web, Android sideload APK, Windows x64 installer
- **iOS:** project scaffolding/version metadata exists, but iOS is explicitly outside the v1.0 supported release scope and has no current published artifact.
- **macOS / Linux:** Electron build targets may exist, but no `v25.0.3` GitHub Release artifacts are published.

Desktop browsers, Android browsers, the Capacitor app, and Electron Windows use one upload-only shell (`/` and `/app/`). A published APK or EXE contains that shell only as of the commit it was built from.

> The published Android and Windows binaries are release snapshots. They predate reviewed `main`. Do not describe Web, Android, Windows, `main`, and the release tag as the same build unless strict provenance validation proves it.

## Current public URLs

| Surface | URL |
|---|---|
| Web Landing (desktop and Android browsers) | https://voice-isolate-pro.vercel.app/ |
| Engineer Console | https://voice-isolate-pro.vercel.app/app/ |
| Download hub | https://voice-isolate-pro.vercel.app/download/ |
| Android current APK (v25.0.4 debug build, not `releases/latest`) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/app-debug.apk |
| Android pinned `v25.0.4` | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/app-debug.apk |
| Windows current installer (v25.0.4, pinned, not `releases/latest`) | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/VoiceIsolate-Pro-25.0.4-win-x64.exe |
| Windows pinned `v25.0.4` | https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.4/VoiceIsolate-Pro-25.0.4-win-x64.exe |
| All releases / historical builds | https://github.com/Joker5514/VoiceIsolate-Pro/releases |

Historical release links belong on the GitHub Releases page and in historical release notes, not in the current primary download flow.

## v25.0.4 native assets — built locally

| Platform | Asset | Size | SHA-256 | Last updated |
|---|---|---:|---|---|
| Android | `app-debug.apk` (`v25.0.4`) | 177,755,381 bytes | `832af4389df7e27260ff31a21e7d087d3b7fa8a6c95f79c06ab3f5cc9a3b020c` | built locally 2027-01-01 from `0eb3c54` |
| Windows x64 | `VoiceIsolate-Pro-25.0.4-win-x64.exe` | 214,081,948 bytes | `0b3998a1aff08b586276e8fe881791117eff327bf1a08212e871fb5662ecea19` | built locally 2027-01-01 from `0eb3c54` |

The Android artifact is a **debug/sideload APK**, not from Google Play and not Play-signed. `MainActivity` enables WebView debugging only when `BuildConfig.DEBUG` is true; release builds keep it disabled.

The v25.0.4 Windows installer is unsigned and can trigger Microsoft SmartScreen. It runs on Electron 42, which reached end of life on Oct 20, 2026 (Electron 45 upgrade PR #1128 is open). Code-signing hooks exist in the Electron build configuration, but a signing hook is not proof that a particular published binary is signed.

## Offline behavior

Core voice isolation is local and can run without an internet connection after required application/model assets are installed or packaged. Optional network features—such as Google Drive import/export, update checks, and release downloads—require connectivity. Audio is not sent to a server for processing or inference.

## Validate downloads

Run the repository validator before release or after changing download/release documentation:

```bash
pnpm downloads:validate
```

The validator checks:

1. The GitHub release for the tag in `docs/releases/release-provenance.json` (`v25.0.4`) exists and is published. The Windows asset name follows `package.json` (`25.0.4`).
2. The expected Android and Windows assets exist and report non-zero sizes and SHA-256 digests.
3. Canonical docs and the public download page use the current asset names and URLs.
4. `release-provenance.json` matches observed release asset metadata.
5. The public Landing, Engineer, and download routes respond.
6. Vercel download redirects and GitHub direct-download routes resolve without downloading the binaries.

The GitHub API call is anonymous unless a token is supplied, and anonymous `api.github.com` requests are capped at **60 per hour per IP**. Shared CI runners, VPN egress, and sandboxes routinely exhaust that quota:

```bash
GITHUB_TOKEN=… pnpm downloads:validate   # GH_TOKEN also works (gh CLI spelling)
```

The token only needs read access to this public repository; it is sent to `api.github.com` and never to github.com, the Vercel routes, or the download hosts. If the quota is hit, the failure reports `x-ratelimit-remaining: 0` with the window's reset time from `x-ratelimit-reset` — re-run after that timestamp, or authenticate as above.

Static Jest guardrails also live in `tests/download-links.test.js`.

## Packaging and rebuild rule

Web, Android, and Electron consume the shared web shell produced by `pnpm build`, but they only contain the same source when each package is actually rebuilt from the same verified commit.

```bash
pnpm install --frozen-lockfile
pnpm version:check
pnpm lint
pnpm test:ci
pnpm validate
pnpm build
pnpm downloads:validate

# Android sideload/debug artifact
pnpm android:build:win

# Windows x64 installer
pnpm setup:electron
pnpm build:electron
```

Large generated binaries under `dist/`, native copied web assets, and `build/` are not committed to git.

## Publishing

Do not overwrite existing release assets until the exact source commit has passed the full release gates and provenance has been regenerated from the produced binaries.

A typical refresh is:

```bash
gh release upload <tag> \
  dist/android/app-debug.apk \
  dist/electron/VoiceIsolate-Pro-25.0.4-win-x64.exe \
  dist/electron/VoiceIsolate-Pro-25.0.4-win-x64.exe.blockmap \
  dist/electron/latest.yml \
  --clobber
```

After upload, refresh `docs/releases/release-provenance.json` from observed GitHub Release metadata and run `pnpm downloads:validate` again.

## Related docs

- [Android guide](guides/ANDROID.md)
- [Electron desktop guide](guides/electron-desktop.md)
- [Platform release status](releases/PLATFORM_SYNC.md)
- [Google Drive optional file I/O](guides/GOOGLE_DRIVE.md)
- [Documentation index](README.md)
