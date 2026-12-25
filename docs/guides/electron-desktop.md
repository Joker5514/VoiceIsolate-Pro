# VoiceIsolate Pro — Electron desktop

The Electron desktop path reuses the same renderer produced by `pnpm build`: Landing + the shared Engineer Console under `public/app/`. That is the same upload-only shell used by desktop browsers, Android browsers, and the Capacitor app. Desktop-specific behavior is limited to the native shell, filesystem/cache integration, dialogs, update plumbing, and approved preload IPC.

## Security model

| Setting | Required value |
|---|---|
| `contextIsolation` | `true` |
| `nodeIntegration` | `false` |
| `sandbox` | `true` |
| Renderer preload | `electron/preload.cjs` with a narrow `contextBridge` API |
| Insecure content | disabled |

Renderer code must never regain arbitrary Node access.

## Preload API

`window.vipDesktop` exposes the allowlisted desktop bridge. Current responsibilities include:

- platform/app version discovery
- native open/save dialogs
- filesystem-backed model cache reads/writes
- update check/download/install status
- optional desktop-specific worker/service integration where explicitly implemented

See `electron/preload.cjs`, `src/core/DesktopBridge.js`, `src/core/DesktopModelCache.js`, and `src/core/ModelCacheBridge.js` for the actual contract.

## Current Windows download

- Via GitHub `releases/latest` (currently `v25.0.3`, 2026-09-09): https://github.com/Joker5514/VoiceIsolate-Pro/releases/latest/download/VoiceIsolate-Pro-25.0.2-win-x64.exe
- Pinned `v25.0.3`: https://github.com/Joker5514/VoiceIsolate-Pro/releases/download/v25.0.3/VoiceIsolate-Pro-25.0.2-win-x64.exe
- All releases: https://github.com/Joker5514/VoiceIsolate-Pro/releases
- Download hub: https://voice-isolate-pro.vercel.app/download/

Published `v25.0.3` Windows asset (filename still follows package version `25.0.2`):

- File: `VoiceIsolate-Pro-25.0.2-win-x64.exe`
- Size: `144667075` bytes
- SHA-256: `926cab42ff8453f812de52bd66368553f708c2747556ed191dabaca66f2ce4c8`
- GitHub asset updated: `2026-09-09T23:31:43Z`

The published installer is a September 9, 2026 release snapshot and predates reviewed `main` `adc5c4fd96ee5859cbf4e285c7ceb2b533889e8d` and audit `main` `5d8b9a534cfe7a9402b513e1b5fae0cb8d052507`. Release notes name source `038b3104e659be4c3914bd5ecd763e6141b98f16`. That note is not an embedded binary manifest.

## Development

```bash
pnpm install --frozen-lockfile
pnpm setup:electron

# Terminal 1
pnpm dev

# Terminal 2
pnpm electron:dev
```

Set `VIP_ELECTRON_DEVTOOLS=1` during development when DevTools are intentionally needed.

## Production build

```bash
pnpm setup:electron
pnpm build:electron        # Windows NSIS installer
pnpm build:electron:dir    # unpacked smoke-test directory
```

Output is under `dist/electron/` and is not committed to git.

| Artifact | Typical path |
|---|---|
| Windows installer | `dist/electron/VoiceIsolate-Pro-25.0.2-win-x64.exe` |
| Unpacked executable | `dist/electron/win-unpacked/VoiceIsolate Pro.exe` |

After any shared Landing/Engineer/runtime change, rebuild the desktop package before claiming the published installer contains the fix.

## Offline behavior

Core isolation can run locally after the packaged renderer, runtime, and required models are available. Optional network features—including Google Drive file I/O, update checks/downloads, and release navigation—require connectivity.

| Capability | Desktop behavior |
|---|---|
| UI / workers / ORT assets | packaged from `build/` |
| Core models | packaged/seeded according to the Electron build configuration |
| Model cache | filesystem-first under the app data directory with shared fallback abstractions |
| File open/save | native dialog via preload bridge |
| Audio processing | local; user audio is not sent to a server for inference |
| Auto-update | optional GitHub Releases channel; not required to process audio |

Large optional model families may be excluded from the standard installer when package size or memory constraints make them unsuitable.

## Persistence

Desktop shares the same logical FileLibrary/project-pack concepts as the browser/Android renderer while using desktop-capable storage adapters where available.

- Source/project library: renderer FileLibrary abstraction
- Model cache: filesystem-first through `window.vipDesktop`, with supported fallback storage
- Startup: lazy hydration; avoid copying/decoding large media on boot
- Cross-platform handoff: `.vippack`

## Auto-update

Packaged builds can use `electron-updater` with GitHub Releases. Renderer actions are exposed through the preload allowlist rather than direct Node access. Landing and Engineer mount `DesktopUpdateBanner` only when `window.vipDesktop.checkForUpdates` exists. Download and install stay user-initiated (`autoDownload = false`, `autoInstallOnAppQuit = false`; install only via the banner's Restart to install action).

Set `VIP_SKIP_AUTO_UPDATE=1` to disable startup update checks. Development mode must not behave like a production updater.

Local feed check (no signing keys, no publish):

```bash
pnpm electron:update-harness
```

The harness serves a synthetic `latest.yml` on localhost and asks unpackaged Electron to read it. It also serves `latest-linux.yml` and `latest-mac.yml` so a probe that does not pin `channel = 'latest'` can still find a channel file. Electron is launched through `node node_modules/electron/cli.js`, not the platform `.bin` shim. Headless Linux uses `xvfb-run`; Windows and macOS launch Electron directly (`VIP_XVFB=0` disables Xvfb, `VIP_XVFB=1` forces it). The probe `node_modules` link is a directory symlink on Unix and a junction on Windows. The published check downloads `latest.yml`, validates `files[]`, HEADs every referenced installer plus the `.blockmap`, and streams a hash of the installer. The feed version must be newer than `package.json` and must match the recorded Windows provenance version. The downloaded bytes must match both the provenance SHA-256/size and the `latest.yml` SHA-512/size that electron-updater will check. A 200 on `latest.yml`, a well-formed but wrong feed hash, or a feed that still describes the September `25.0.2` installer, is not updater-ready. This is not a signature check. Exit `0` means the synthetic feed and the published updater assets both passed. Exit `2` means the synthetic feed passed and the published release is still missing or failing that contract. As of the `v25.0.3` release those updater assets are absent, so a packaged app cannot complete a GitHub update check until the EXE, `latest.yml`, and `.blockmap` are uploaded together. Windows and macOS harness launches were not executed in this Linux environment.

## Code signing

The repository contains signing/notarization hooks. **Configuration is not proof that a particular published artifact is signed.** Verify the actual binary before making a signed-release claim.

| Platform | Typical credentials/config |
|---|---|
| Windows Authenticode | `CSC_LINK` / `WIN_CSC_LINK`, `CSC_KEY_PASSWORD` |
| macOS signing | certificate credentials + `APPLE_TEAM_ID` |
| Apple notarization | `APPLE_ID`, app-specific password, team ID |

Local Windows builds commonly disable automatic certificate discovery and may be unsigned. An unsigned installer can trigger Microsoft SmartScreen.

No macOS or Linux binaries are currently published in GitHub Release `v25.0.3`.

## Live/processing architecture

Desktop does not get a separate audio product architecture. It consumes the same upload-only Stem-Split & Live-Mix system and Engineer Console contracts described in `CLAUDE.md`. Process-time ML remains explicit; sliders must not trigger ML inference.

## Validation before publishing

```bash
pnpm version:check
pnpm lint
pnpm test:ci
pnpm validate
pnpm build
pnpm downloads:validate
pnpm build:electron
```

After upload, refresh `docs/releases/release-provenance.json` from the actual GitHub Release asset metadata and run:

```bash
pnpm provenance:validate
pnpm downloads:validate
```

Only use `pnpm provenance:validate:strict` when every supported published surface has verified current provenance.

## Related docs

- [`../DOWNLOADS.md`](../DOWNLOADS.md)
- [`../releases/PLATFORM_SYNC.md`](../releases/PLATFORM_SYNC.md)
- [`../releases/release-provenance.json`](../releases/release-provenance.json)
- [`GOOGLE_DRIVE.md`](GOOGLE_DRIVE.md)
