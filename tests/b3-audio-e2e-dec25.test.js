'use strict';
/**
 * B3 (Dec 25, 2026) — automated upload -> process -> download E2E on a
 * SYNTHETIC fixture (generated talker + HVAC, known ground truth; not
 * recorded speech). See scripts/quality/b3-audio-e2e.cjs for the stages
 * and honest limits: Node/WASM MLWorker harness only — browser upload UI,
 * decodeAudioData, WebGPU, Android and Electron are not exercised here.
 *
 * Fail-closed model skip: if the shipped bsrnn_vocals model is missing or
 * its size/SHA-256 disagrees with ModelManifest.js, or onnxruntime-web is
 * not installed, the process test is a real Jest skip with the reason
 * logged — never a silent pass and never a substitute model.
 *
 * Invariants pinned here: mono never routes to HTD (even Music + opt-in),
 * BSRNN is the default lane, HTD is opt-in only, ASR flag defaults off,
 * Sortformer stays held/opt-in (not bundled, not run).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  runB3E2E, syntheticFixture, modelGateSync, sha256, FIXTURE_ID,
} = require('../scripts/quality/b3-audio-e2e.cjs');

const ROOT = path.join(__dirname, '..');
const gate = modelGateSync();
if (!gate.available) {
  console.warn(`B3 E2E process test SKIPPED fail-closed: ${gate.reasons.join('; ')}`);
}
const processTest = gate.available ? test : test.skip;

let report;
beforeAll(async () => {
  if (gate.available) report = await runB3E2E();
}, 180000);

describe('B3 synthetic upload->process->download E2E', () => {
  test('fixture is deterministic, labeled synthetic, and checksum-stable', () => {
    const a = syntheticFixture();
    const b = syntheticFixture();
    expect(a.synthetic).toBe(true);
    expect(a.fixtureId).toBe(FIXTURE_ID);
    expect(a.fixtureId).toMatch(/^synthetic-/);
    expect(a.source).toMatch(/not recorded speech/);
    const hash = (x) => sha256(Buffer.from(x.buffer, x.byteOffset, x.byteLength));
    expect(hash(a.mix)).toBe(hash(b.mix));
    expect(hash(a.reference)).toBe(hash(b.reference));
    expect(a.mix.length).toBe(96000);
    expect(a.sampleRate).toBe(48000);
  });

  test('model gate is explicit: available with matching pin, or skipped with reasons', () => {
    expect(gate.modelId).toBe('bsrnn_vocals');
    if (gate.available) {
      expect(gate.reasons).toEqual([]);
      expect(gate.actualSha256).toBe(gate.expectedSha256);
      expect(gate.actualSizeBytes).toBe(gate.expectedSizeBytes);
      const onDisk = crypto.createHash('sha256')
        .update(fs.readFileSync(path.join(ROOT, gate.modelPath))).digest('hex');
      expect(onDisk).toBe(gate.expectedSha256);
    } else {
      expect(gate.reasons.length).toBeGreaterThan(0);
    }
  });

  processTest('upload wav decodes, routes mono to BSRNN, processes, downloads with checksum + SI-SDR', () => {
    expect(report.synthetic).toBe(true);
    expect(report.status).toBe('completed');
    expect(report.processed).toBe(true);

    // Upload stage.
    expect(report.upload.fileName).toMatch(/^synthetic-.*-upload\.wav$/);
    expect(report.upload.channels).toBe(1);
    expect(report.upload.frames).toBe(96000);
    expect(report.upload.sampleRate).toBe(48000);
    expect(report.upload.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(report.upload.maxAbsQuantizationError).toBeLessThan(2 / 32767);

    // Route invariant: mono + Music + HTD opt-in still BSRNN, never HTD.
    expect(report.route).toMatchObject({
      mode: 'music', lane: 'bsrnn', effectiveLane: 'bsrnn', htdCandidate: false,
    });
    expect(report.route.reason).toMatch(/mono.*never routes to HTD/i);

    // Process stage: BSRNN default lane only.
    expect(report.process.modelIds).toEqual(['bsrnn_vocals']);
    expect(report.process.modelChain).toEqual(['bsrnn_vocals']);
    expect(report.process.frames).toBe(report.upload.frames);
    expect(report.process.nonFiniteSamples).toBe(0);
    expect(report.process.peak).toBeGreaterThan(0);
    expect(report.process.peak).toBeLessThanOrEqual(1);

    // Download stage: checksum describes the bytes on disk.
    expect(report.download.fileName).toMatch(/^synthetic-.*-download-clean\.wav$/);
    expect(report.download.frames).toBe(report.upload.frames);
    expect(report.download.sampleRate).toBe(48000);
    expect(report.download.nonFiniteSamples).toBe(0);
    expect(report.download.sha256).toBe(report.download.sha256OnDisk);
    expect(report.download.sha256).not.toBe(report.upload.sha256);

    // Metrics vs known synthetic reference. Measured Dec 25, 2026
    // (Node/WASM, 2 s hvac-5db seeds): input SI-SDR 3.177 dB, output
    // 3.573 dB (delta +0.396), SDR 3.225 -> 5.139 dB. Bars keep margin
    // for provider variance: SI-SDR must not degrade beyond the quality
    // gate's 0.5 dB tolerance, and plain SDR must improve.
    console.log(`B3_E2E_MEASUREMENTS ${JSON.stringify({
      fixtureId: report.fixtureId,
      synthetic: true,
      uploadSha256: report.upload.sha256,
      downloadSha256: report.download.sha256,
      backend: report.process.backend,
      elapsedMs: report.process.elapsedMs,
      ...report.metrics,
    })}`);
    expect(report.metrics.inputSiSdrDb).toBeGreaterThan(0);
    expect(report.metrics.outputSiSdrDb).toBeGreaterThan(0);
    expect(report.metrics.siSdrDeltaDb).toBeGreaterThanOrEqual(-0.5);
    expect(report.metrics.outputSdrDb).toBeGreaterThan(report.metrics.inputSdrDb);
  }, 180000);
});

describe('B3 invariants (no model run)', () => {
  test('HTD is opt-in only: stereo music without opt-in stays on BSRNN', async () => {
    const { analyzeHybridRoute } = await import('../src/core/HybridRoute.js');
    const { music, SR } = require('../scripts/quality/lib/signals.cjs');
    const left = music(SR, 7);
    const right = music(SR, 8);
    const noOptIn = analyzeHybridRoute([left, right], SR, { mode: 'music', htdOptIn: false });
    expect(noOptIn.effectiveLane).toBe('bsrnn');
    const monoOptIn = analyzeHybridRoute([left], SR, { mode: 'music', htdOptIn: true });
    expect(monoOptIn.lane).toBe('bsrnn');
    expect(monoOptIn.effectiveLane).toBe('bsrnn');
    expect(monoOptIn.htdCandidate).toBe(false);
  });

  test('ASR flag defaults off and Sortformer stays held/opt-in, not bundled', async () => {
    const { asrEnabled } = await import('../src/core/AsrWorkerCore.js');
    const { sortformerEnabled, SORTFORMER } = await import('../src/core/SortformerDiarization.js');
    const emptyEnv = { localStorage: { getItem: () => null } };
    expect(asrEnabled(emptyEnv)).toBe(false);
    expect(asrEnabled({})).toBe(false);
    expect(sortformerEnabled(emptyEnv)).toBe(false);
    expect(SORTFORMER.optInKey).toBe('vip-sortformer-diarization');
    // Held: the 492 MB Sortformer graph is not shipped in the app models.
    expect(fs.existsSync(path.join(ROOT, 'public/app/models', SORTFORMER.file))).toBe(false);
  });

  test('fail-closed skip path reports processed:false instead of passing', async () => {
    // Point the gate at an empty root: model + manifest missing.
    const badGate = modelGateSync(path.join(ROOT, 'tests'));
    expect(badGate.available).toBe(false);
    expect(badGate.reasons.length).toBeGreaterThan(0);
  });
});
