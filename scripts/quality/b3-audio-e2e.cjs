'use strict';
/**
 * B3 automated upload -> process -> download E2E (Dec 25, 2026).
 *
 * SYNTHETIC ONLY: every fixture here is generated in-process by
 * scripts/quality/lib/signals.cjs (source-filter talker + HVAC noise).
 * Nothing is recorded speech, no user audio is read, and the scores below
 * pin regressions in the shipped seams — they do not establish quality on
 * real recordings, in a browser, on Android/Electron, or via WebGPU.
 *
 * Stages exercised, all through production code:
 *   upload   encodeWAV (src/workers/AudioEncoderWorker.js) writes the
 *            synthetic fixture to a temp .wav; the corpus PCM16 reader
 *            (scripts/quality/corpus-eval.cjs readWav) decodes it back and
 *            validateDecodedAudio (src/core/DecodedAudio.js) accepts it.
 *            NOTE: the browser File/decodeAudioData upload path is NOT
 *            exercised here; this is the Node-side contract around it.
 *   route    analyzeHybridRoute (src/core/HybridRoute.js): mono never
 *            routes to HTD, even with Music selected and HTD opt-in on.
 *   process  createMlWorker (scripts/quality/lib/mlworker-node.cjs) runs
 *            the production MLWorker.js with vendored onnxruntime-web
 *            (WASM, single thread) and the shipped bsrnn_vocals model.
 *            BSRNN is the default lane; HTD is never requested here.
 *   download encodeWAV writes the clean stem; it is read back, hashed
 *            (SHA-256), and scored against the known synthetic reference
 *            with SI-SDR / SDR (scripts/quality/lib/metrics.cjs).
 *
 * Fail-closed model gate: if the shipped model file is missing, its size
 * or SHA-256 does not match ModelManifest.js, or onnxruntime-web cannot
 * be resolved, runB3E2E returns { status: 'skipped-fail-closed', ... }
 * with processed:false and a reason. It never substitutes another model,
 * never reports a pass, and the CLI exits 2 in that case.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '../..');
const { talker, hvac, mixAtSnr, SR } = require('./lib/signals.cjs');
const { siSdr, sdr, peak, nonFinite, rmsDb } = require('./lib/metrics.cjs');
const { readWav } = require('./corpus-eval.cjs');

const MODEL_ID = 'bsrnn_vocals';
const FIXTURE_ID = 'synthetic-b3-talker11-hvac102-5db-2s';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function round(x, digits = 3) {
  return Number.isFinite(x) ? +x.toFixed(digits) : null;
}

/** Deterministic synthetic fixture with known ground truth. */
function syntheticFixture({ seconds = 2, seed = 11, noiseSeed = 102, snrDb = 5 } = {}) {
  // Seeds match the quality gate's hvac-5db scenario (scenarios.cjs),
  // shortened to 2 s so the E2E stays CI-cheap.
  const speech = talker({ seconds, seed, f0: 125 });
  const noise = hvac(speech.signal.length, noiseSeed);
  const { mix } = mixAtSnr(speech.signal, noise, snrDb, speech.active);
  return {
    fixtureId: FIXTURE_ID,
    synthetic: true,
    source: 'generated: scripts/quality/lib/signals.cjs talker+hvac (not recorded speech)',
    sampleRate: SR,
    seconds,
    seed,
    noiseSeed,
    snrDb,
    reference: speech.signal,
    active: speech.active,
    mix,
  };
}

/**
 * Synchronous fail-closed gate, usable at Jest collection time so the
 * process test can be a real test.skip (never a silent pass) when the
 * model/runtime is unavailable. The manifest pin is read from
 * ModelManifest.js text; if it cannot be extracted, the gate fails closed.
 * runB3E2E re-checks against the imported manifest before processing.
 */
function modelGateSync(root = ROOT) {
  const reasons = [];
  let expectedSha = null;
  let expectedSize = null;
  try {
    const manifestText = fs.readFileSync(path.join(root, 'src/core/ModelManifest.js'), 'utf8');
    const block = manifestText.match(/bsrnn_vocals:\s*Object\.freeze\(\{([\s\S]*?)\n {2}\}\),/);
    if (!block) reasons.push('bsrnn_vocals entry not found in ModelManifest.js');
    else {
      expectedSha = (block[1].match(/sha256:\s*'([0-9a-f]{64})'/) || [])[1] || null;
      expectedSize = Number((block[1].match(/sizeBytes:\s*(\d+)/) || [])[1]) || null;
      if (!expectedSha) reasons.push('bsrnn_vocals sha256 pin missing/unparseable');
      if (!expectedSize) reasons.push('bsrnn_vocals sizeBytes pin missing/unparseable');
    }
  } catch (err) {
    reasons.push(`ModelManifest.js unreadable: ${err.message}`);
  }
  const modelPath = path.join(root, 'public/app/models/bsrnn_vocals.onnx');
  let actualSha = null;
  let actualSize = null;
  if (!fs.existsSync(modelPath)) {
    reasons.push('public/app/models/bsrnn_vocals.onnx missing');
  } else {
    const bytes = fs.readFileSync(modelPath);
    actualSize = bytes.length;
    actualSha = sha256(bytes);
    if (expectedSize && actualSize !== expectedSize) {
      reasons.push(`bsrnn_vocals size ${actualSize} != manifest ${expectedSize}`);
    }
    if (expectedSha && actualSha !== expectedSha) {
      reasons.push('bsrnn_vocals sha256 does not match ModelManifest.js pin');
    }
  }
  try {
    require.resolve('onnxruntime-web', { paths: [root] });
  } catch {
    reasons.push('onnxruntime-web not resolvable (dependencies not installed)');
  }
  return {
    available: reasons.length === 0,
    reasons,
    modelId: MODEL_ID,
    modelPath: 'public/app/models/bsrnn_vocals.onnx',
    expectedSha256: expectedSha,
    actualSha256: actualSha,
    expectedSizeBytes: expectedSize,
    actualSizeBytes: actualSize,
  };
}

async function importEsm(rel) {
  return import(pathToFileURL(path.join(ROOT, rel)).href);
}

/**
 * Run the full synthetic E2E. Returns a JSON-serializable report.
 * @param {{ keepArtifacts?: boolean, seconds?: number }} [opts]
 */
async function runB3E2E(opts = {}) {
  const gate = modelGateSync();
  const fixture = syntheticFixture({ seconds: opts.seconds || 2 });
  const report = {
    lane: 'B3 upload->process->download E2E',
    synthetic: true,
    fixtureId: fixture.fixtureId,
    fixtureSource: fixture.source,
    sampleRate: fixture.sampleRate,
    seconds: fixture.seconds,
    snrDb: fixture.snrDb,
    modelGate: gate,
    processed: false,
    status: 'skipped-fail-closed',
    limits: [
      'Synthetic talker+HVAC only; not recorded speech and not a quality claim on real audio.',
      'Node/WASM single-thread MLWorker harness; browser upload UI, decodeAudioData, WebGPU, Android and Electron paths are not exercised.',
      'Mono BSRNN default lane only; HTD, ASR and Sortformer are not run (opt-in/held invariants are asserted separately in the test).',
      'SI-SDR is against the known synthetic reference, aligned sample-for-sample; no alignment search.',
    ],
  };
  if (!gate.available) {
    report.skipReason = gate.reasons.join('; ');
    return report;
  }

  // Cross-check the sync gate against the imported manifest (source of truth).
  const manifestMod = await importEsm('src/core/ModelManifest.js');
  const entry = (manifestMod.MODEL_MANIFEST || {})[MODEL_ID];
  if (!entry || entry.sha256 !== gate.actualSha256 || entry.sizeBytes !== gate.actualSizeBytes) {
    report.skipReason = 'imported ModelManifest.js pin disagrees with on-disk bsrnn_vocals model';
    return report;
  }

  const { encodeWAV } = await importEsm('src/workers/AudioEncoderWorker.js');
  const { validateDecodedAudio } = await importEsm('src/core/DecodedAudio.js');
  const { analyzeHybridRoute } = await importEsm('src/core/HybridRoute.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-b3-synthetic-e2e-'));
  try {
    // ---- upload: synthetic fixture -> .wav file -> decoded PCM ----
    const uploadName = `${fixture.fixtureId}-upload.wav`;
    const uploadPath = path.join(dir, uploadName);
    const upload = encodeWAV([fixture.mix], fixture.sampleRate, { bitDepth: 16, ditherAmt: 0 });
    const uploadBytes = Buffer.from(await upload.blob.arrayBuffer());
    fs.writeFileSync(uploadPath, uploadBytes);
    const decoded = readWav(uploadPath);
    const record = validateDecodedAudio({
      channelData: [decoded.samples],
      numberOfChannels: 1,
      numberOfFrames: decoded.samples.length,
      sampleRate: decoded.sampleRate,
      duration: decoded.samples.length / decoded.sampleRate,
      sourceName: uploadName,
    });
    report.upload = {
      fileName: uploadName,
      bytes: uploadBytes.length,
      sha256: sha256(uploadBytes),
      clippedSamples: upload.clippedSamples,
      channels: record.numberOfChannels,
      frames: record.numberOfFrames,
      sampleRate: record.sampleRate,
      // PCM16 quantization bound: decoded upload vs float mix.
      maxAbsQuantizationError: round(
        decoded.samples.reduce((m, v, i) => Math.max(m, Math.abs(v - fixture.mix[i])), 0), 6),
    };

    // ---- route: mono + Music + HTD opt-in must still be BSRNN ----
    const route = analyzeHybridRoute([decoded.samples], decoded.sampleRate, {
      mode: 'music',
      htdOptIn: true,
    });
    report.route = {
      mode: route.mode,
      lane: route.lane,
      effectiveLane: route.effectiveLane,
      htdCandidate: route.htdCandidate,
      reason: route.reason,
    };
    if (route.effectiveLane !== 'bsrnn' || route.lane === 'htd11k') {
      throw new Error(`mono invariant violated: route=${JSON.stringify(report.route)}`);
    }

    // ---- process: production MLWorker, BSRNN default lane ----
    const { createMlWorker } = require('./lib/mlworker-node.cjs');
    const worker = await createMlWorker();
    const t0 = performance.now();
    const res = await worker.separate([decoded.samples], { modelIds: [MODEL_ID] });
    const elapsedMs = performance.now() - t0;
    const clean = res.clean && res.clean[0];
    if (!clean || clean.length !== decoded.samples.length) {
      throw new Error(`clean stem length ${clean && clean.length} != input ${decoded.samples.length}`);
    }
    report.process = {
      modelIds: [MODEL_ID],
      modelChain: res.modelChain || null,
      backend: worker.backend || null,
      elapsedMs: round(elapsedMs, 1),
      frames: clean.length,
      nonFiniteSamples: nonFinite(clean),
      peak: round(peak(clean), 6),
      rmsDb: round(rmsDb(clean), 3),
    };
    report.processed = true;

    // ---- download: clean stem -> .wav file -> read back + checksum ----
    const downloadName = `${fixture.fixtureId}-download-clean.wav`;
    const downloadPath = path.join(dir, downloadName);
    const download = encodeWAV([clean], fixture.sampleRate, { bitDepth: 16, ditherAmt: 0 });
    const downloadBytes = Buffer.from(await download.blob.arrayBuffer());
    fs.writeFileSync(downloadPath, downloadBytes);
    const reread = readWav(downloadPath);
    report.download = {
      fileName: downloadName,
      bytes: downloadBytes.length,
      sha256: sha256(downloadBytes),
      // Re-hash the bytes on disk: the reported checksum must describe
      // the file a user would actually receive, not just the Blob.
      sha256OnDisk: sha256(fs.readFileSync(downloadPath)),
      clippedSamples: download.clippedSamples,
      frames: reread.samples.length,
      sampleRate: reread.sampleRate,
      nonFiniteSamples: nonFinite(reread.samples),
      peak: round(peak(reread.samples), 6),
    };

    // ---- metrics vs known synthetic reference ----
    const inputSiSdr = siSdr(decoded.samples, fixture.reference);
    const outputSiSdr = siSdr(reread.samples, fixture.reference);
    report.metrics = {
      reference: 'synthetic clean talker (known ground truth)',
      inputSiSdrDb: round(inputSiSdr),
      outputSiSdrDb: round(outputSiSdr),
      siSdrDeltaDb: round(outputSiSdr - inputSiSdr),
      inputSdrDb: round(sdr(decoded.samples, fixture.reference)),
      outputSdrDb: round(sdr(reread.samples, fixture.reference)),
    };
    report.status = 'completed';
    if (opts.keepArtifacts) report.artifactDir = dir;
    return report;
  } finally {
    if (!opts.keepArtifacts) fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  runB3E2E({ keepArtifacts: process.argv.includes('--keep') })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (report.status !== 'completed') {
        console.error(`B3 E2E skipped fail-closed: ${report.skipReason || 'unknown reason'}`);
        process.exitCode = 2;
      }
    })
    .catch((err) => {
      console.error(`B3 E2E failed: ${err && err.stack ? err.stack : err}`);
      process.exitCode = 1;
    });
}

module.exports = { runB3E2E, syntheticFixture, modelGateSync, sha256, FIXTURE_ID, MODEL_ID };
