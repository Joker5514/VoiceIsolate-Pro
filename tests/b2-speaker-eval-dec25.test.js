'use strict';
/**
 * B2 (Dec 25, 2026) — speaker evaluation harness tests.
 * Metrics are pinned against hand-computed known-truth cases; the
 * fixture leg runs the shipped core diarizer on SYNTHETIC talkers
 * (not recorded speech) and pins measured bounds with margin.
 * Measured Dec 25 on main 5d8b9a53: aggregate DER 0.4822 — the
 * model-free diarizer collapses the 2/3-speaker synthetic fixtures
 * to one speaker (shouldCollapseToOneSpeaker), so confusion
 * dominates. That is the honest baseline this harness exists to
 * track; bounds below fail on regression, not on the known gap.
 * ECAPA/Sortformer legs fail closed when absent/held — never faked.
 */
const {
  frameLabels, optimalMapping, scoreDiarization,
  syntheticFixtures, modelGateSync, runB2Eval,
} = require('../scripts/quality/b2-speaker-eval.cjs');

const seg = (speakerId, start, end) => ({ speakerId, start, end });

describe('B2 DER scoring (known truth)', () => {
  test('perfect segmentation scores DER 0, purity 1', () => {
    const truth = ['A', 'A', 'B', 'B', null];
    const s = scoreDiarization([seg('S1', 0, 0.2), seg('S2', 0.2, 0.4)], truth, 0.5);
    expect(s.der).toBe(0);
    expect(s.weightedPurity).toBe(1);
    expect(s.correct).toBe(4);
  });

  test('swapped cluster ids score DER 0 via optimal mapping', () => {
    const truth = ['A', 'A', 'B', 'B'];
    const s = scoreDiarization([seg('S9', 0, 0.2), seg('S7', 0.2, 0.4)], truth, 0.4);
    expect(s.der).toBe(0);
    expect(s.mapping).toEqual({ S9: 'A', S7: 'B' });
  });

  test('three speakers map optimally (old 2-mapping scorer could not)', () => {
    const truth = ['A', 'B', 'C', 'A', 'B', 'C'];
    const pred = ['x', 'y', 'z', 'x', 'y', 'z'];
    expect(optimalMapping(pred, truth).correct).toBe(6);
    const s = scoreDiarization(
      [seg('x', 0, 0.1), seg('y', 0.1, 0.2), seg('z', 0.2, 0.3),
        seg('x', 0.3, 0.4), seg('y', 0.4, 0.5), seg('z', 0.5, 0.6)],
      truth, 0.6,
    );
    expect(s.der).toBe(0);
    expect(s.predictedSpeakers).toBe(3);
  });

  test('missed, false-alarm and confusion decompose exactly', () => {
    // truth A A B B . . ; pred S1 covers A+B partially, S2 on silence
    const truth = ['A', 'A', 'B', 'B', null, null];
    const s = scoreDiarization([seg('S1', 0, 0.3), seg('S2', 0.4, 0.5)], truth, 0.6);
    // S1->A (2 correct, 1 confusion on B), B frame 4 missed, S2 false alarm
    expect(s.correct).toBe(2);
    expect(s.confusion).toBe(1);
    expect(s.missed).toBe(1);
    expect(s.falseAlarm).toBe(1);
    expect(s.der).toBeCloseTo(3 / 4, 4);
    expect(s.confusionMatrix.A).toMatchObject({ A: 2, B: 1 });
  });

  test('false-split cluster stays unmapped and counts as confusion', () => {
    const truth = ['A', 'A', 'A', 'A'];
    const s = scoreDiarization([seg('S1', 0, 0.2), seg('S2', 0.2, 0.4)], truth, 0.4);
    expect(s.correct).toBe(2);
    expect(s.confusion).toBe(2);
    expect(s.weightedPurity).toBe(1); // pure clusters, still a split
  });

  test('silence-only truth: clean is DER 0, any segment is DER 1', () => {
    expect(scoreDiarization([], [null, null], 0.2).der).toBe(0);
    expect(scoreDiarization([seg('S1', 0, 0.1)], [null, null], 0.2).der).toBe(1);
  });

  test('frameLabels uses frame centers', () => {
    expect(frameLabels([seg('S1', 0.04, 0.16)], 0.3)).toEqual(['S1', 'S1', null]);
  });
});

describe('B2 synthetic fixtures + model gate', () => {
  test('fixtures are deterministic (pinned PCM hashes) and labeled synthetic', () => {
    const crypto = require('crypto');
    const pinned = {
      'synthetic-two-speaker-gap': '83702c5235712f55442d8a6d4c312b9cc137b1a8da6c9a0dcde9c2a9bf99f762',
      'synthetic-three-speaker': 'f8c256f6d0c4209378a1a018ffc06db9112c2588ba533da6a7740bda154a3bea',
      'synthetic-single-speaker': '2856ad68fe89ad9c6290a7b7a947c938fc8f57385b649e88592ead6b954858e7',
      'synthetic-similar-voices': 'e8b3ac191102a68288b5398ecc90a99c43e9138582d05a000cf486bef8095431',
      'synthetic-short-turns': '615a31e64d1f0d107a3299d94131053aa0e9bc239cbfcc35bb750895fff2fcd2',
      'synthetic-silence-only': '30fafbdc0facf210a26498db982f7ff8ad1e0b9a805816731c72e356a768c162',
    };
    const a = syntheticFixtures();
    expect(a.map((f) => f.id)).toEqual(Object.keys(pinned));
    for (const f of a) {
      expect(f.synthetic).toBe(true);
      expect(f.source).toMatch(/not recorded speech/);
      const hash = crypto.createHash('sha256')
        .update(Buffer.from(f.pcm.buffer, f.pcm.byteOffset, f.pcm.byteLength)).digest('hex');
      expect(hash).toBe(pinned[f.id]);
    }
    expect(a.find((f) => f.id === 'synthetic-three-speaker').truthFrames)
      .toEqual(expect.arrayContaining(['A', 'B', 'C']));
  });

  test('model legs fail closed: ECAPA pin-checked, Sortformer held', () => {
    const legs = modelGateSync();
    expect(legs.sortformer.held).toBe(true);
    expect(legs.sortformer.available).toBe(false);
    expect(legs.sortformer.reasons.length).toBeGreaterThan(0);
    if (!legs.ecapa.available) {
      expect(legs.ecapa.reasons.length).toBeGreaterThan(0);
      expect(legs.ecapa.expectedSha256).toMatch(/^[0-9a-f]{64}$/);
    } else {
      expect(legs.ecapa.actualSha256).toBe(legs.ecapa.expectedSha256);
    }
  });
});

describe('B2 harness on shipped diarizer (synthetic baseline)', () => {
  let report;
  beforeAll(async () => { report = await runB2Eval(); }, 120000);

  test('report is synthetic-labeled with per-fixture decomposition', () => {
    expect(report.synthetic).toBe(true);
    expect(report.note).toMatch(/no recorded speech, listening, or device claim/);
    expect(report.fixtures).toHaveLength(6);
    for (const f of report.fixtures) {
      expect(f.synthetic).toBe(true);
      expect(f.score.der).toBeGreaterThanOrEqual(0);
      expect(f.score.der).toBeLessThanOrEqual(1);
    }
    console.log(`B2_SPEAKER_EVAL ${JSON.stringify({
      aggregate: report.aggregate,
      fixtures: report.fixtures.map((f) => ({
        id: f.id, der: f.score.der,
        predicted: f.score.predictedSpeakers, truth: f.score.trueSpeakers,
        purity: f.score.weightedPurity,
      })),
    })}`);
  });

  test('silence and single-speaker fixtures stay clean (measured bounds)', () => {
    const byId = Object.fromEntries(report.fixtures.map((f) => [f.id, f.score]));
    expect(byId['synthetic-silence-only'].der).toBe(0);
    expect(byId['synthetic-silence-only'].falseAlarm).toBe(0);
    // Measured 0.0678; bound keeps regression margin.
    expect(byId['synthetic-single-speaker'].der).toBeLessThanOrEqual(0.15);
    expect(byId['synthetic-single-speaker'].predictedSpeakers).toBe(1);
    // Measured 0.40 on short turns with both speakers found.
    expect(byId['synthetic-short-turns'].predictedSpeakers).toBe(2);
    expect(byId['synthetic-short-turns'].der).toBeLessThanOrEqual(0.5);
  });

  test('aggregate DER does not regress past measured baseline + margin', () => {
    // Measured 0.4822 Dec 25 (collapse-to-one on 2/3-speaker fixtures).
    expect(report.aggregate.der).toBeLessThanOrEqual(0.55);
    expect(report.aggregate.speechFrames).toBeGreaterThan(200);
  });
});
