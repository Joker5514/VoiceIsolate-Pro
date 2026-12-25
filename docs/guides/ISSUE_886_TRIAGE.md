# Issue #886 triage — 2026-12-25

Evidence base: live `origin/main` `d13dcfa0df273b877e52e0a519e8422ef984f54a`
(merge of D1 #1075; originally triaged against `34003ea2`, merge of A2 #1065,
refreshed after B1 #1073/B3 #1072 at `5d8b9a534cfe7a9402b513e1b5fae0cb8d052507`,
and again after C1 #1069, C2 #1070, C3 #1071, B2 #1074, D1 #1075 merged
2026-12-25; #1064 closed unmerged, superseded by #1067). Issue [#886](https://github.com/Joker5514/VoiceIsolate-Pro/issues/886)
is now **CLOSED** (2026-12-25T13:40:01Z, closed by PR #1069) — but closing did
not complete the remaining boxes. Last issue-body refresh is 2026-11-04:
**84 checked / 29 unchecked / 113 boxes**. Later work landed on `main` without
rewriting those checkboxes. This file records remaining work against current
code, not against the stale November comments. Of the 29 unchecked boxes, two
are done-but-unticked (VIP-031 uncertainty visibility via #1069; VIP-008
distinguish unsigned/debug via #1071); the rest are Randy-only or deferred
research as classified below.

Source snapshot used for this list (verified 2026-12-25 against the live issue
body): 29 unchecked items, last body edit 2026-11-04. `tests/issue-886-triage.test.js`
pins this dated snapshot. Refreshing the list requires re-reading the issue,
not only editing the copied table.

Classification:

- **Medusa-doable** — can proceed in this repo/VM without owner secrets, billing,
  devices, Play Console, or a human listener.
- **Randy-only** — needs CI billing, keystore, Play, a physical S24/device
  matrix, signing keys, Stripe credentials, or an owner product decision.
- **Held / other lane** — already-merged work (A2 provenance tooling,
  B1 Electron CSP #1073, B2 speaker-eval harness #1074, B3 synthetic audio
  E2E #1072, C2 desktop auto-update #1070, C3 download provenance #1071,
  D1 test-parse fix #1075). Merged lanes are recorded below; merging them
  did not by itself close their #886 boxes. D3 (2026-12-25) also produced a
  packaged unsigned NSIS build on the owner's PC from `95973f49` with CSP +
  security smokes passing; it is not a signed/published artifact.

This C1 change implements the highest-value Medusa-doable item that does not
overlap those lanes: **VIP-031 box 4 / cross-cutting speaker uncertainty
visibility**. It does not claim calibrated identity.

## Remaining unchecked items

| Item | Issue line | Current evidence on `5d8b9a5` | Class |
|---|---|---|---|
| VIP-004 listening comparisons | 85 | `docs/guides/LISTENING_RUBRIC.md` and 32 blinded pairs exist. No human listener ran them. Objective corpus eval is already checked. | Randy-only (listening) |
| VIP-034 device-class / remaining bench | 90 | Thresholds, VM-class report, and long-file leg exist (`CORPUS_THRESHOLDS.md`, VIP-029). Other device classes are unmeasured. | Randy-only (devices) for the remainder; VM work already recorded |
| VIP-015 labeled multi-speaker eval | 104 | `scripts/quality/speaker-eval.mjs` exists; B2 #1074 merged the speaker-eval harness (optimal-mapping DER, fail-closed). Admitted corpus has no speaker labels. Consistency probe is not identification accuracy (`SPEAKER_FUSION.md`). | Held: B2 speaker eval harness merged; labels themselves are Randy/external |
| VIP-015 identification / false attribution / runtime | 105 | Same missing labels. Runtime/privacy notes exist for the optional ECAPA probe only. | Held: B2 harness merged (#1074); labeled metrics still blocked on labels |
| VIP-031 uncertainty visibility | 112 | Before this change: Landing printed “N speakers detected”; Engineer Voice Matrix printed USM `confidence` as a percent; `SPEAKER_FUSION.md` already said energy confidence is not identity. | **Implemented here** as visibility only. Not calibrated. Cross-cutting line 195 stays open until labeled calibration exists |
| VIP-013 SCNet prototype | 122 | `DEFERRED_MODELS.md`: research only, no artifact/benchmark. | Medusa-doable research, low product value until Phase 2 bars move |
| VIP-014 BS-RoFormer / improved BSRNN | 123 | Same deferred-models doc. License/size unresolved. | Medusa-doable research, not a default-chain change |
| VIP-017 AudioSep | 124 | Needs a product decision plus 32 kHz runtime work. | Randy-only decision, then research |
| VIP-018 CLAP routing | 125 | Classification/routing only; not separation. | Medusa-doable research, not isolation |
| VIP-025 packaged Electron CSP | 143 | B1 merged (#1073, `a49b45e`): strict CSP on every surface, `unsafe-inline` script exception retired, Engineer inline blocks extracted to same-origin files (`engineer-boot.js`). Packaged NSIS runtime was not produced in this VM; D3 later built unsigned NSIS on the owner's PC from `95973f49` and its CSP smoke passed, so packaged-runtime CSP remains unverified in this VM and unpublished. | B1 merged; signed/published packaged verification Randy-only |
| VIP-025 packaged-runtime regression tests | 146 | B1 merged (#1073) updated `tests/electron-vip-csp.test.js` and the CSP runtime smokes for the strict policy. A regression run against a packaged build still has the same packaged-build gap. | B1 merged; packaged run Randy-only |
| VIP-008 configure signing secrets | 150 | Docs + `tests/android-signing-docs.test.js` exist. No keystore in repo (correct). | Randy-only (keystore / CI secrets) |
| VIP-008 reproducible signed artifacts | 151 | Debug APK `v25.0.2-debug-20261219` and September Windows EXE are published. Neither is a signed rebuild of current `main`. | Randy-only (signing + rebuild) |
| VIP-008 device install/upgrade verify | 152 | No physical Android device in this environment. | Randy-only (S24 / device matrix) |
| VIP-008 distinguish unsigned/debug | 153 | C3 #1071 merged honest download provenance: APK labeled debug/sideload, EXE unsigned/stale. Done-but-unticked. | Done via C3 #1071; box unticked in closed issue |
| VIP-028 physical workflow runs | 157 | `DEVICE_TEST_MATRIX.md` rows are defined-not-tested. | Randy-only (devices) |
| VIP-028 record device evidence | 158 | No device logs exist. | Randy-only |
| VIP-028 fix device blockers | 159 | Cannot start without the runs. | Randy-only |
| VIP-038 generate provenance for real artifacts | 169 | Schema + fail-closed validator exist. A2 #1065 added local asset-hash tooling. Published APK/EXE still stale vs `main` (D3 unsigned local build unpublished). Web stays `unknown`. | Rebuild/publish is Randy-only. Download honesty done via C3 #1071 |
| VIP-038 trace deployed artifacts to source | 172 | `reviewedMainSha` is still stale vs published binaries. Strict provenance fails. | C3 #1071 recorded honesty; proving current artifacts needs signed rebuild/redeploy (Randy-only) |
| VIP-026 Stripe test mode | 181 | Code paths exist. Box requires healthy CI first. GitHub Actions jobs still fail to start (`runner_id: 0`, billing lock). | Randy-only (CI billing, then Stripe test credentials) |
| VIP-027 auth/product decision | 182 | Auth API was deliberately deleted. No owner decision recorded. | Randy-only |
| VIP-033 export-format decision | 183 | WAV is the shipped encoder. Extra formats need an owner pick. | Randy-only |
| Cross-cutting format + platform matrix | 190 | Web upload path is exercised in Chromium smokes. Android/desktop/device matrix is not. | Randy-only for devices; web subset already smoked |
| Cross-cutting NR/separation improvement | 194 | B3 merged (#1072, `944da8d`): synthetic upload→process→download E2E with checksum/SI-SDR (`docs/B3_AUDIO_E2E_DEC25.md`), explicitly not recorded speech and not a quality claim. Corpus eval still: no chain meets all bars (`CORPUS_EVALUATION.md`). Must not claim improvement from synthetic fixtures. | B3 synthetic E2E merged; real-audio improvement still unproven (labels/listening Randy/external) |
| Cross-cutting calibrated speaker uncertainty | 195 | This change makes uncertainty visible and refuses identity claims. Calibration still needs labeled speakers. | Visibility done here; calibration held for labels (B2 harness merged #1074) |
| Cross-cutting runtime environments | 197 | Chromium on this VM only (incl. B1 strict-CSP runtime smoke). Firefox/WebKit, packaged Electron, Android WebView, physical devices unverified. | Randy-only for devices; some browser work Medusa-doable later |
| Cross-cutting CI / prod:verify | 198 | Local lint/jest/validate can run. Required GitHub checks do not start while the account is billing-locked. | Randy-only (CI billing) |
| Cross-cutting artifact traceability | 199 | Published binaries predate current `main`; D3 unsigned build unpublished. | C3 honesty done (#1071); signed rebuild/publish Randy-only |

## Highest-value Medusa-doable pick

1. **VIP-031 box 4 — make uncertainty visible** (this PR). Shared
   `src/core/SpeakerUncertainty.js` marks every detection `identityClaim: false`.
   Landing speaker cards/status and the Engineer Voice Matrix show that labels
   are clusters and that energy is not identity. Engineer pills no longer print
   energy confidence as a percent.
2. Not picked: B2 labeled speaker eval, C2 auto-update, C3 download
   provenance. B1 strict CSP (#1073), B3 synthetic audio E2E (#1072), and
   A2 hash tooling are merged; their remaining gaps are recorded above
   (packaged runtime, real-audio quality) and are not claimed closed here.
3. Deferred model prototypes (VIP-013/014/018) are doable later and are not
   higher value than stopping an identity overclaim.

## What this change does not do

- It does not check issue boxes. The issue is CLOSED with 29 boxes unticked;
  this file is the remaining-work record.
- It does not claim calibrated uncertainty, EER, or speaker verification.
- It does not run listening tests, device tests, or signed builds.
- Synthetic fixtures in unit tests are labeled as unit tests, not listening
  evidence.
