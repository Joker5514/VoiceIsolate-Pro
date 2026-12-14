# Whisper detector fix — brief for Grok

Status: spec only. No detector code changed in this PR. Grok: implement the fix
on this branch (or a follow-up branch) and update this PR. Do not merge without
Randy's word.

## Context

- VoiceIsolate-Pro, browser DSP / web-audio, 48 kHz, causal/live path.
- "Whisper" = WhisperHunter / whispered phonation. NOT OpenAI Whisper STT.
- Observed: complex whisper path caught 0-15% of whisper cases; a plain
  detector caught 98-99%.
- Main already contains #999 (`d0821f3c`): `unvoicedWhisperConfidence()` in
  `src/core/WhisperLogic.js` detects unvoiced whispers by periodicity, not
  absolute level. Verify it, don't re-implement it blind. The legacy
  `faintSpeechConfidence()` remains in the same file.

## Root cause (verified in repo, Dec 13 2026)

DeepSeek's math analysis hypothesized per-utterance normalization (CMVN)
erasing the between-class mean, collapsing d' from ~4.4 to <1. That mechanism
is NOT present: no CMVN/instance normalization in `src/core/WhisperLogic.js`
or `public/app/whisper-hunter.js`.

Actual root cause in the legacy scorer: inverted features. It rewarded
harmonicity + voicing + low flatness and penalized high ZCR + high flatness —
i.e. it rewarded voiced speech and penalized whisper's defining traits
(aperiodic turbulent excitation, no harmonics, flat spectral tilt
~-2.73 dB/oct vs voiced ~-7.42 dB/oct, formants survive with F1 shifted
+31-114%).

Worked example (legacy formula, threshold 0.42):
- Whisper frame (rmsDb -40, speech .8, harm .05, voiced .05, flat .6,
  zcr .25): conf ~0.24 — never fires.
- Quiet voiced frame (speech .9, harm .8, voiced .9, flat .1, zcr .05):
  conf ~0.87 — fires easily.

It was a quiet-voiced-speech detector, not a whisper detector. The d'
collapse math still explains the 0-15% vs 98-99% gap
(P_D = Q(Q^-1(P_FA) - d'); d'=4.38 gives P_D=0.98 at P_FA=0.01;
d'=0.5 gives P_D~0.034).

## What Grok must do

1. Phase 0 — measure first. On a labeled whisper/voiced/noise corpus,
   compute d' per feature and for the fused score, raw vs after every
   processing stage (including after the enhancement mask — cascade order:
   if enhancement runs before detection and treats whisper as noise, a
   -20 dB mask floor drops detector SNR by 20 dB). Report N and 95% CIs.
   Acceptance: identify which stage, if any, collapses d' below 1.
2. Detector: plain detector stays primary live gate. Complex path is
   second-stage confidence / restoration controller / false-alarm
   suppression only, until it matches plain P_D at same P_FA.
   Features: ZCR, spectral flatness, spectral tilt, HNR/periodicity,
   low/high band energy ratio. Likelihood-ratio / calibrated fusion.
   Acceptance: P_D >= 0.95 at P_FA <= 0.01 on held-out whisper clips;
   no worse than plain detector on normal speech; quiet voiced speech
   must NOT be classified whisper (regression test with the worked
   example above); pure noise/silence must not fire.
3. Restoration: bounded gain only.
   G(k,t) = clip(Gmin, Gmax, [p(k,t)*C(t)*xi/(1+xi)]^alpha),
   Gmin = -20 dB, Gmax = +12 dB, alpha in [0.5, 1].
   Harmonic comb OFF when pitch confidence < 0.5; comb gain <= +6 dB.
   Never synthesize harmonics / invent voiced speech for whisper.
   Acceptance: SI-SDR improvement >= +2 dB over unprocessed whisper;
   pause leakage <= -30 dB; RTF < 0.5 at 48 kHz.
4. Tests: add/extend regression tests (whisper-like vs quiet-voiced vs
   noise vs silence frames; threshold reachability). Run targeted tests
   + lint; report actual results. Full suite / CI status reported
   honestly (GitHub Actions billing lock known Dec 13 2026 — do not
   claim CI green if it didn't run).
5. Legal: clean-room only. No copied code/weights/checkpoints from
   non-commercial or share-alike models. Published math/ideas fine.

## Constraints

- Read `CLAUDE.md` before changing anything; follow Stem-Split & Live-Mix
  architecture, no live-mic ingestion, no ML re-trigger from sliders.
- Smallest root-cause change. No redesign of the enhance chain.
- Branch + PR only. No merge, no deploy without Randy's explicit word.
- Report: changed files, evidence, commands + actual results,
  automated vs manual verification, unverified items/risks.
