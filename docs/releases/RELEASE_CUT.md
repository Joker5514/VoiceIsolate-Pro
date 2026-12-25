# Release-cut prep (`pnpm release:cut`)

One fail-closed command checks whether a release cut is honest. It never
publishes, signs, tags, uploads, or rewrites `release-provenance.json`.

```bash
pnpm release:cut
pnpm release:cut -- --json
pnpm release:cut -- --network
pnpm release:cut -- --changelog-out docs/releases/CHANGELOG_DRAFT.md
```

## Steps

1. `version:check` — package, Android, iOS, PWA, API, download page
2. Provenance schema (`provenance:validate`)
3. Provenance prep (`provenance:prep-report`) — strict; stale/unknown fails
4. Asset hash parity (`assets:hash-parity`) — SHA-256 over the 49 shared
   shell files in `SHARED_ASSETS` (`scripts/hash-platform-assets.mjs`:
   landing + Engineer shell, worklets, ORT, fonts) across web `build/`,
   Android Capacitor assets, and a produced Electron unpack; missing
   native trees fail, never match. Refresh order: `pnpm android:prepare`
   (patches `build/index.html` offline) → `npx cap sync android` →
   `pnpm assets:hash-parity` → `pnpm android:verify`. An Electron package
   built from a pre-prepare `build/` mismatches `index.html` by that
   offline patch alone. No signing/keystore/Play step is part of parity.
5. Download-manifest honesty — Android prerelease and Windows tag stay named separately
6. Changelog draft from merged PRs after the published tag (`gh`, first-parent git fallback)
7. Optional `--network` live `downloads:validate`

`--publish`, `--sign`, `--deploy`, `--upload`, `--tag`, and `--release` exit 2.
Unknown flags, positional arguments, a missing `--changelog-out` path, and a
changelog destination that is not a `.md` file under `docs/releases/` (after
resolving symlinks), leaves the repository, or overwrites
`release-provenance.json` also fail. The changelog file is written only when
the changelog step itself passes; a failed run leaves no draft behind.
The download page must name `Repository v` plus the package version; the
Android prerelease tag alone is not enough.

Current `main` is expected to fail this command: web provenance is
`unknown`, Android and Windows are `stale`, and native asset trees are
absent until a rebuild. That failure is the honest result.
