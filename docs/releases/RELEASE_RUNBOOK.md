# Release runbook (owner actions)

These steps need account access or signing keys, so no automated contributor
can do them. Code-side readiness is tracked in [PLATFORM_SYNC.md](PLATFORM_SYNC.md).

## 1. Unblock GitHub Actions

Every job on every branch fails within about 2 s with no runner assigned
(`runner_id: 0`, no steps run). The repository is public, so GitHub-hosted
`ubuntu-latest` runners are free; minutes, matrix size and workflow edits are
not the cause. This is an account-level hold, usually a failed payment or a
spending-limit lock. Fix it under **GitHub → Settings → Billing and plans**
(clear the failed payment or the lock), then re-run any workflow.

A self-hosted runner is not recommended here: on a public repository it runs
code from fork pull requests on your machine.

`pnpm prod:verify` is the gate either way; until CI runs, run it locally:
`xvfb-run -a pnpm prod:verify --network --desktop`.

## 2. Android release signing

The release workflow (`.github/workflows/release-build.yml`, job
`bundle-release`) already builds a signed AAB. It needs four repository
secrets (**Settings → Secrets and variables → Actions**):

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 release-keystore.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | keystore password |
| `ANDROID_KEY_ALIAS` | key alias |
| `ANDROID_KEY_PASSWORD` | key password |

Create a keystore once and keep it backed up offline; losing it means you can
never update the app under the same signature:

```bash
keytool -genkeypair -v -keystore release-keystore.jks -alias voiceisolate \
  -keyalg RSA -keysize 4096 -validity 10000 -storetype PKCS12
```

Local signed build: export `ANDROID_KEYSTORE_PATH`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`
(`android/app/build.gradle` reads them). On Windows use
`pnpm android:release:win` (APK) or `pnpm android:bundle:win` (AAB). On Unix
use `pnpm android:release` or `pnpm android:bundle`. Gradle refuses
`assembleRelease` and `bundleRelease` when any of those four values is blank
or the keystore path is not a file. The Windows release output is
`dist/android/VoiceIsolate-Pro-<version>-android-release.apk` (or `.aab`)
plus a sibling `.sha256` file. It does not overwrite the debug sideload name.

An unsigned release APK is not an option: Android refuses to install it. Until
a keystore exists the published asset stays the debug APK. Backup and device
transfer are now disabled in the manifest (`allowBackup="false"` plus
`data_extraction_rules.xml`), but the debug build is still debuggable.

When the release APK replaces the debug one, rename the asset in
`vercel.json` redirects, `scripts/validate-download-links.mjs`,
`docs/DOWNLOADS.md` and this folder in the same change.

## 3. Cut a correctly versioned release

The current `latest` release is tagged `v25.0.3` but carries
`VoiceIsolate-Pro-25.0.2-win-x64.exe`; the current Android download is the
`v25.0.2-debug-20261219` pre-release debug APK. `pnpm downloads:validate`
passes against that recorded state (verified 2026-12-23), but
`pnpm provenance:validate:strict` fails: Web is `unknown`, Android and
Windows are `stale` against reviewed `main`. Cut a new version rather than
editing those releases.

Order matters. CI's network tier (`prod:verify --network`, which
`release-build.yml` also runs as its gate) checks that the **published**
`latest` release matches `package.json`. So the release must exist, with its
assets, before the version bump reaches `main` or a tag is pushed; otherwise
both the PR gate and the release workflow's gate fail.

1. On a branch, bump the version everywhere `pnpm version:check` reads it:
   - `package.json` `"version": "25.1.0"`, then `pnpm mobile:sync-version`
     (Android, iOS, Capacitor user agents, PWA manifest);
   - `api-routes/index.js` (`version: '25.1.0'`);
   - `public/download/index.html` (`v25.1.0` and
     `VoiceIsolate-Pro-25.1.0-win-x64.exe`);
   - versioned download names in `vercel.json` and `docs/DOWNLOADS.md`.

   Then `pnpm version:check` and `xvfb-run -a pnpm prod:verify --desktop`
   (no `--network` yet: the release does not exist).
2. Build the artifacts from that commit: `pnpm android:bundle` (or
   `pnpm android:release` for an APK) with the signing variables from §2, and
   `pnpm build:electron` (Windows, or Linux with `wine` + `wine32`).
3. Publish GitHub release `v25.1.0` at that commit, marked latest, with
   `VoiceIsolate-Pro-25.1.0-win-x64.exe` and an APK named exactly
   `VoiceIsolate-Pro-android-debug.apk`: `scripts/validate-download-links.mjs`
   and the `/download/*.apk` redirects require that name (attach the AAB too
   if you like). Shipping a signed release APK under its own name needs the
   rename described in §2 first.
4. On the bump branch, update `docs/releases/release-provenance.json` before
   merging: `productVersion` `25.1.0`, `tag` `v25.1.0`, and the Android and
   Windows records from the assets you just published (SHA-256, URL, source
   SHA, build time). `downloads:validate` compares these against the release,
   so CI's network tier fails without them. Then merge; a tag push now also
   passes `release-build.yml`'s gate (the workflow cannot build a release
   that does not exist yet, because its gate validates the published one).
5. After Vercel deploys that commit, record the Web platform from the
   production deployment (`verification.method: "vercel-deployment"` with
   the deployment id/URL as evidence; strict mode refuses a Web record
   inferred from git HEAD). Then:

```bash
pnpm provenance:validate:strict
pnpm downloads:validate
pnpm release:cut
```

`pnpm release:cut` is the fail-closed prep wrapper around version sync,
provenance prep, asset-hash parity, download-manifest honesty, and a
changelog draft from merged PRs. It never publishes or signs. See
[RELEASE_CUT.md](RELEASE_CUT.md).

## 4. Google Play (owner account actions)

Code-side readiness: `targetSdkVersion`/`compileSdkVersion` are 36
(`android/variables.gradle`), `applicationId` is `com.voiceisolatepro.app`,
release signing refuses to build without the §2 variables, and a privacy
policy page ships at `public/privacy/index.html` (served as
`https://voice-isolate-pro.vercel.app/privacy/` once deployed — review the
text and contact details before submitting it to Play).

Owner-only sequence, in order:

1. Create the Play Console developer account: one-time US$25 fee on a card
   in your legal name (prepaid cards are not accepted; the fee is not
   refunded for invalid identity details), identity verification against
   your payments profile, and Android device verification on a physical
   phone. A personal account is the fast path; an organization account
   avoids the closed-test rule but needs a D-U-N-S number.
2. Generate the upload keystore (§2) on your own machine, back it up in two
   places (one offline), and never paste its passwords into chat or git.
   With Play App Signing, Google holds the app signing key and this key is
   the upload key; the first upload binds it to the app.
3. Build the signed bundle: set the four §2 variables, then
   `pnpm android:bundle:win` (Windows) or `pnpm android:bundle` (Unix).
   Verify before upload, e.g. `jarsigner -verify -verbose -certs <aab>` or
   bundletool validation. No signed AAB exists until this step runs.
4. In Play Console, create the app and complete the dashboard gates: store
   listing, content rating, target audience, Data safety (core processing
   is on-device; declare optional network features accurately), and the
   privacy policy URL above.
5. Closed test (personal accounts created after 2023-11-13): at least 12
   testers opted in continuously for 14 days before applying for production
   access. The clock is per tester and consecutive — recruit 15-18 so a
   dropout does not sink the run. The closed release must be published by
   Google before testers can opt in, so budget review time before day 1.
6. Apply for production from the Dashboard, then roll out staged.

## 5. Windows code signing (owner certificate)

The published NSIS installer is unsigned unless a signature check on the
downloaded file proves otherwise; unsigned installers trigger SmartScreen.
There is no Windows CI workflow — the EXE is built locally
(`pnpm build:electron`), so signing happens on the build machine:

1. Obtain a code-signing certificate (OV or EV; EV avoids SmartScreen
   reputation build-up). Keep the `.pfx` and its password out of git/chat.
2. Build signed, in the shell that has the certificate:

   ```powershell
   $env:VIP_WIN_SIGN = '1'
   $env:CSC_LINK = 'C:\path\to\certificate.pfx'   # or base64 contents
   $env:CSC_KEY_PASSWORD = '<pfx password>'
   pnpm build:electron
   ```

   `scripts/electron-build-win.mjs` refuses `VIP_WIN_SIGN=1` without
   `CSC_LINK`/`WIN_CSC_LINK`, and otherwise passes the variables through to
   electron-builder. Without `VIP_WIN_SIGN=1` the build stays unsigned and
   ignores any certificate variables, as before.
3. Verify the result before publishing:
   `Get-AuthenticodeSignature .\dist\electron\VoiceIsolate-Pro-<version>-win-x64.exe`
   must report `Valid`. Publish the `.exe`, its `.blockmap`, and
   `latest.yml` to the same GitHub release or auto-update checks 404.

## Vercel production deployment (ungated auto-deploy)

`vercel.json` keeps `git.deploymentEnabled.main: true` (Randy, Dec 20 2026), so
merges to `main` auto-deploy to production through the Vercel Git integration —
before and regardless of any CI verdict. Production is **not** CI-gated, and
`deploy.yml` is only a redundant verified-SHA redeploy after `ci` passes; it
does not decide what goes live. Flipping `deploymentEnabled.main` is Randy's
call — do not change it in a cleanup or docs PR.

To redeploy a verified clean checkout directly, use the guarded wrapper:

```bash
pnpm check:vercel-gate       # verify git.deploymentEnabled.main === true
pnpm deploy:vercel:prod      # runs build + `vercel --prod` without editing vercel.json
```

After any manual deploy, run `pnpm check:vercel-gate` to confirm
`git.deploymentEnabled.main` still matches the setting above.
