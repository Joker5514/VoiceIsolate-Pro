'use strict';
/**
 * B2 (Dec 25, 2026) — speaker evaluation harness.
 *
 * What this adds over scripts/quality/diarization-eval.cjs (VIP-031):
 * that baseline scores DER with only the two 2-speaker label mappings
 * (extra clusters are force-mapped), so 3+ speaker / false-split cases
 * are scored wrong. This harness scores any speaker count with the
 * OPTIMAL predicted-cluster -> true-speaker mapping (exhaustive
 * assignment, unmapped clusters allowed), and reports the full
 * decomposition: missed speech, false-alarm speech, speaker confusion,
 * per-cluster label purity, weighted purity, and the mapped confusion
 * matrix. Fixtures are SYNTHETIC speech-like talkers (lib/signals.cjs,
 * known turn boundaries by construction) — not recorded speech, and
 * no listening or device claim is made anywhere in the report.
 *
 * Fail-closed model legs: ECAPA (optional, not bundled) and Sortformer
 * (held/opt-in, not installed) are checked against their pins/files.
 * When absent or pin-mismatched the leg is reported unavailable with
 * reasons and is NOT run and NOT substituted — the model-free shipped
 * diarizer leg is the only leg that always runs. Sortformer stays
 * held/opt-in regardless of this harness.
 *
 * Usage: node scripts/quality/b2-speaker-eval.cjs [--json]
 * Exit 0 when the harness ran (metrics are reported, not gated);
 * the Jest suite pins measured bounds with margin.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('./lib/signals.cjs');

const ROOT = path.join(__dirname, '..', '..');
const SR = 48000;
const FRAME_SEC = 0.1;

/** Per-frame labels from segments; a frame takes the segment covering
 *  its center (null = silence / no segment). */
function frameLabels(segments, durationSec, frameSec = FRAME_SEC) {
  const n = Math.max(0, Math.ceil(durationSec / frameSec));
  const labels = new Array(n).fill(null);
  for (let f = 0; f < n; f++) {
    const center = (f + 0.5) * frameSec;
    for (const s of segments || []) {
      if (center >= s.start && center < s.end) { labels[f] = s.speakerId; break; }
    }
  }
  return labels;
}

/**
 * Optimal assignment of predicted clusters to true speakers maximizing
 * correctly-attributed speech frames. Each cluster maps to at most one
 * true speaker, each true speaker to at most one cluster; a cluster may
 * stay unmapped (its speech frames then count as confusion). Exhaustive
 * search — cluster counts here are small (shipped diarizer k <= 4);
 * capped at 8 clusters to stay bounded.
 */
function optimalMapping(pred, truth) {
  const clusters = [...new Set(pred.filter((v) => v != null))];
  const speakers = [...new Set(truth.filter((v) => v != null))];
  if (clusters.length > 8) throw new Error(`too many predicted clusters to map optimally: ${clusters.length}`);
  // overlap[cluster][speaker] = shared speech frames
  const overlap = new Map(clusters.map((c) => [c, new Map(speakers.map((s) => [s, 0]))]));
  for (let f = 0; f < truth.length; f++) {
    if (pred[f] != null && truth[f] != null) {
      const row = overlap.get(pred[f]);
      row.set(truth[f], row.get(truth[f]) + 1);
    }
  }
  let best = { correct: -1, map: new Map() };
  const used = new Set();
  const current = new Map();
  const search = (i, correct) => {
    if (i === clusters.length) {
      if (correct > best.correct) best = { correct, map: new Map(current) };
      return;
    }
    const c = clusters[i];
    search(i + 1, correct); // leave unmapped
    for (const s of speakers) {
      if (used.has(s)) continue;
      used.add(s);
      current.set(c, s);
      search(i + 1, correct + overlap.get(c).get(s));
      current.delete(c);
      used.delete(s);
    }
  };
  search(0, 0);
  return best;
}

/**
 * Score predicted segments against per-frame truth labels
 * ('A'/'B'/'C'/null at FRAME_SEC). DER denominator = true speech
 * frames (standard); silence-only truth yields der 0 when clean,
 * 1 when any false alarm fires.
 */
function scoreDiarization(predSegments, truthFrames, durationSec) {
  const pred = frameLabels(predSegments, durationSec);
  const n = Math.max(pred.length, truthFrames.length);
  const { map } = optimalMapping(pred, truthFrames);
  let missed = 0; let falseAlarm = 0; let confusion = 0; let correct = 0;
  const matrix = {}; // mapped pred speaker (or 'unmapped'/'silence') -> truth -> frames
  const bump = (p, t) => {
    if (!matrix[p]) matrix[p] = {};
    matrix[p][t] = (matrix[p][t] || 0) + 1;
  };
  for (let f = 0; f < n; f++) {
    const t = truthFrames[f] ?? null;
    const raw = pred[f] ?? null;
    const p = raw == null ? null : (map.get(raw) ?? 'unmapped');
    bump(p ?? 'silence', t ?? 'silence');
    if (t == null && p != null) falseAlarm++;
    else if (t != null && p == null) missed++;
    else if (t != null && p !== t) confusion++;
    else if (t != null && p === t) correct++;
  }
  const speechFrames = truthFrames.filter((t) => t != null).length;
  const err = missed + falseAlarm + confusion;
  // Label purity per predicted cluster: largest true-speaker share of
  // the cluster's frames that fall on true speech.
  const purity = {};
  let purityWeightedSum = 0; let purityFrames = 0;
  for (const c of new Set(pred.filter((v) => v != null))) {
    const counts = {};
    let total = 0;
    for (let f = 0; f < n; f++) {
      if (pred[f] === c && truthFrames[f] != null) {
        counts[truthFrames[f]] = (counts[truthFrames[f]] || 0) + 1;
        total++;
      }
    }
    const top = total ? Math.max(...Object.values(counts)) : 0;
    purity[c] = total ? +(top / total).toFixed(4) : null;
    purityWeightedSum += top;
    purityFrames += total;
  }
  return {
    der: speechFrames ? +(err / speechFrames).toFixed(4) : (err ? 1 : 0),
    missed, falseAlarm, confusion, correct,
    speechFrames,
    mapping: Object.fromEntries(map),
    purity,
    weightedPurity: purityFrames ? +(purityWeightedSum / purityFrames).toFixed(4) : null,
    confusionMatrix: matrix,
    predictedSpeakers: new Set(pred.filter((v) => v != null)).size,
    trueSpeakers: new Set(truthFrames.filter((v) => v != null)).size,
  };
}

/** Deterministic synthetic fixtures with known per-frame truth.
 *  Truth comes from the talkers' own activity masks; silence gaps
 *  under 300 ms between same-speaker speech are bridged (reference
 *  scoring does not penalize inter-syllable pauses). */
let _fixturesCache = null;
function syntheticFixtures() {
  if (_fixturesCache) return _fixturesCache;
  const talkA = S.talker({ seconds: 6, seed: 11, f0: 125 });
  const talkB = S.talker({ seconds: 6, seed: 22, f0: 180, formantScale: 1.2 });
  const talkC = S.talker({ seconds: 6, seed: 44, f0: 95, formantScale: 0.85 });
  const talkBsim = S.talker({ seconds: 6, seed: 33, f0: 135, formantScale: 1.0 });
  const slice = (talk, a, b) => ({
    signal: talk.signal.subarray(Math.round(a * SR), Math.round(b * SR)),
    active: talk.active.subarray(Math.round(a * SR), Math.round(b * SR)),
  });
  const silence = (sec) => ({
    signal: new Float32Array(Math.round(sec * SR)),
    active: new Uint8Array(Math.round(sec * SR)),
  });
  const build = (id, parts) => {
    // parts: [{who|null, part}] laid out back to back
    const total = parts.reduce((m, p) => m + p.part.signal.length, 0);
    const pcm = new Float32Array(total);
    const truth = new Array(Math.ceil(total / SR / FRAME_SEC)).fill(null);
    let offset = 0;
    for (const { who, part } of parts) {
      pcm.set(part.signal, offset);
      if (who) {
        for (let f = 0; f < truth.length; f++) {
          const a = Math.round(f * FRAME_SEC * SR) - offset;
          const b = Math.round((f + 1) * FRAME_SEC * SR) - offset;
          for (let i = Math.max(0, a); i < Math.min(part.active.length, b); i++) {
            if (part.active[i]) { truth[f] = who; break; }
          }
        }
      }
      offset += part.signal.length;
    }
    // Bridge <300 ms same-speaker silence gaps.
    let f = 0;
    while (f < truth.length) {
      if (truth[f] != null) { f++; continue; }
      let e = f;
      while (e < truth.length && truth[e] == null) e++;
      if (e - f < 3 && f > 0 && e < truth.length && truth[f - 1] === truth[e]) {
        for (let g = f; g < e; g++) truth[g] = truth[f - 1];
      }
      f = e;
    }
    return {
      id, synthetic: true,
      source: 'synthetic talker fixtures (lib/signals.cjs), not recorded speech',
      pcm, truthFrames: truth, durationSec: total / SR, sampleRate: SR,
    };
  };
  _fixturesCache = [
    build('synthetic-two-speaker-gap', [
      { who: 'A', part: slice(talkA, 0, 3) },
      { who: null, part: silence(0.5) },
      { who: 'B', part: slice(talkB, 0, 3) },
    ]),
    build('synthetic-three-speaker', [
      { who: 'A', part: slice(talkA, 0, 3) },
      { who: 'B', part: slice(talkB, 0, 3) },
      { who: 'C', part: slice(talkC, 0, 3) },
    ]),
    build('synthetic-single-speaker', [
      { who: 'A', part: slice(talkA, 0, 6) },
    ]),
    build('synthetic-similar-voices', [
      { who: 'A', part: slice(talkA, 0, 3) },
      { who: 'B', part: slice(talkBsim, 0, 3) },
    ]),
    build('synthetic-short-turns', Array.from({ length: 10 }, (_, i) => ({
      who: i % 2 === 0 ? 'A' : 'B',
      part: slice(i % 2 === 0 ? talkA : talkB, 0, 0.6),
    }))),
    build('synthetic-silence-only', [
      { who: null, part: silence(3) },
    ]),
  ];
  return _fixturesCache;
}

/** Fail-closed availability for the optional model legs. Never
 *  substitutes a different model and never reports a leg as run
 *  when its file/pin does not check out. */
function modelGateSync() {
  const legs = {};
  // ECAPA: pin read from ModelManifest.js so the gate cannot drift
  // from the shipped manifest.
  const manifest = fs.readFileSync(path.join(ROOT, 'src/core/ModelManifest.js'), 'utf8');
  const block = manifest.match(/ecapa_tdnn:[\s\S]*?sizeBytes: (\d+),[\s\S]*?sha256: '([0-9a-f]{64})'/);
  const ecapaPath = path.join(ROOT, 'public/app/models/ecapa_tdnn.onnx');
  const ecapa = { modelId: 'ecapa_tdnn', available: false, reasons: [] };
  if (!block) ecapa.reasons.push('ecapa pin not found in ModelManifest.js');
  else {
    ecapa.expectedSizeBytes = Number(block[1]);
    ecapa.expectedSha256 = block[2];
    if (!fs.existsSync(ecapaPath)) {
      ecapa.reasons.push('ecapa_tdnn.onnx not installed (optional, not bundled; pnpm models:fetch-ecapa)');
    } else {
      const bytes = fs.readFileSync(ecapaPath);
      ecapa.actualSizeBytes = bytes.length;
      ecapa.actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      if (ecapa.actualSizeBytes !== ecapa.expectedSizeBytes) ecapa.reasons.push('ecapa size mismatch vs pin');
      if (ecapa.actualSha256 !== ecapa.expectedSha256) ecapa.reasons.push('ecapa sha256 mismatch vs pin');
      ecapa.available = ecapa.reasons.length === 0;
    }
  }
  legs.ecapa = ecapa;
  // Sortformer: held/opt-in by design; file is not installed locally.
  const sortformerFile = 'diar_streaming_sortformer_4spk-v2.onnx';
  const sortformerPath = path.join(ROOT, 'public/app/models', sortformerFile);
  legs.sortformer = {
    modelId: 'sortformer-4spk-v2',
    available: false,
    held: true,
    optInKey: 'vip-sortformer-diarization',
    reasons: [fs.existsSync(sortformerPath)
      ? 'sortformer held/opt-in: present on disk but not run by this harness'
      : 'sortformer held/opt-in and not installed locally'],
  };
  return legs;
}

/**
 * ECAPA leg (E1): measured ONLY when the pin-verified real model is
 * installed. Absent/mismatched -> status unavailable, der null, and no
 * improvement claim of any kind. When present, base segments per
 * fixture are refined through the shipped EcapaDiarization leg backed
 * by the real SpeakerEmbeddingWorker (Node vm + vendored ORT, same
 * seam as ecapa-consistency.cjs) and scored on the same synthetic
 * fixtures — synthetic DER, not recorded-speech DER.
 */
async function runEcapaLeg(fixtures, baseSegments, gate) {
  if (!gate.available) {
    return {
      status: 'unavailable',
      der: null,
      reasons: gate.reasons,
      note: 'ECAPA model absent or pin-mismatched; leg not run, no DER or improvement claimed.',
    };
  }
  const { createSpeakerWorker, realOrt, ecapaEntry } = require('./lib/speaker-worker-node.cjs');
  const { refineDiarizationWithEcapa } = await import('../../src/core/EcapaDiarization.js');
  const worker = createSpeakerWorker(realOrt());
  const entry = {
    ...ecapaEntry(),
    id: 'ecapa_tdnn',
    sizeBytes: gate.expectedSizeBytes,
    sha256: gate.expectedSha256,
  };
  const init = await worker.send({ type: 'init', entry });
  if (!init.find((m) => m.type === 'ready')) {
    return {
      status: 'unavailable',
      der: null,
      reasons: [init.find((m) => m.type === 'unavailable')?.reason || 'ecapa worker init failed'],
      note: 'ECAPA worker did not become ready; leg not run, no DER claimed.',
    };
  }
  const host = {
    ready: async () => true,
    unavailableReason: null,
    async embed(samples, sampleRate) {
      const replies = await worker.send({ type: 'embed', samples, sampleRate });
      const emb = replies.find((m) => m.embedding)?.embedding;
      if (!emb) throw new Error(`no embedding: ${JSON.stringify(replies)}`);
      return emb;
    },
  };
  const scored = [];
  for (let i = 0; i < fixtures.length; i++) {
    const fx = fixtures[i];
    const refined = await refineDiarizationWithEcapa({
      segments: baseSegments[i],
      samples: fx.pcm,
      sampleRate: fx.sampleRate,
      enabled: true,
      host,
    });
    scored.push({
      id: fx.id,
      synthetic: true,
      status: refined.status,
      reason: refined.reason,
      segments: refined.segments.length,
      score: scoreDiarization(refined.segments, fx.truthFrames, fx.durationSec),
    });
  }
  const speech = scored.reduce((m, f) => m + f.score.speechFrames, 0);
  const err = scored.reduce((m, f) => m + f.score.missed + f.score.falseAlarm + f.score.confusion, 0);
  return {
    status: 'measured',
    synthetic: true,
    note: 'Real pin-verified ECAPA model on synthetic fixtures only; not recorded-speech DER.',
    fixtures: scored,
    aggregate: { speechFrames: speech, errorFrames: err, der: speech ? +(err / speech).toFixed(4) : 0 },
  };
}

async function runB2Eval() {
  // Shipped default path: src/core/diarization.js diarizeChannel, the
  // same function SpeakerDetection/DiarizationWorker run when the
  // opt-in ONNX diarizer is off (its default). The legacy ml-worker
  // 'diarize' path is not the product default and is not scored here.
  const { diarizeChannel } = await import('../../src/core/diarization.js');
  const rawFixtures = syntheticFixtures();
  const baseSegments = [];
  const fixtures = [];
  for (const fx of rawFixtures) {
    const segments = diarizeChannel(fx.pcm, fx.sampleRate);
    baseSegments.push(segments);
    fixtures.push({
      id: fx.id, synthetic: true, source: fx.source,
      durationSec: +fx.durationSec.toFixed(2),
      segments: segments.length,
      score: scoreDiarization(segments, fx.truthFrames, fx.durationSec),
    });
  }
  const speech = fixtures.reduce((m, f) => m + f.score.speechFrames, 0);
  const err = fixtures.reduce((m, f) => m + f.score.missed + f.score.falseAlarm + f.score.confusion, 0);
  const aggregate = { speechFrames: speech, errorFrames: err, der: speech ? +(err / speech).toFixed(4) : 0 };
  const modelLegs = modelGateSync();
  const ecapaLeg = await runEcapaLeg(rawFixtures, baseSegments, modelLegs.ecapa);
  if (ecapaLeg.status === 'measured') {
    // Delta is only ever reported alongside a measured ECAPA DER.
    ecapaLeg.derDeltaVsBaseline = +(ecapaLeg.aggregate.der - aggregate.der).toFixed(4);
  }
  return {
    synthetic: true,
    harness: 'b2-speaker-eval',
    note: 'Synthetic fixtures only; no recorded speech, listening, or device claim.',
    modelLegs,
    ecapaLeg,
    fixtures,
    aggregate,
  };
}

if (require.main === module) {
  runB2Eval().then((report) => {
    console.log(JSON.stringify(report, null, 2));
  }).catch((e) => { console.error(e); process.exit(1); });
}

module.exports = {
  FRAME_SEC, frameLabels, optimalMapping, scoreDiarization,
  syntheticFixtures, modelGateSync, runEcapaLeg, runB2Eval,
};
