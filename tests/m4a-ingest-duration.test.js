'use strict';
/**
 * BlackBox .m4a stems ingest (Dec 18, 2026): audio/x-m4a, 4,951,511 bytes,
 * refused INGESTION_METADATA_REQUIRED -- duration could not be read.
 * Root cause: preflight isMp4 gate excluded .m4a/audio-x-m4a, so container
 * probes ran only when the ftyp sniff hit; no bounded decode fallback.
 */
const fs = require('fs');
const path = require('path');
let preflight; let mediaDecode;
beforeAll(async () => {
  preflight = await import('../src/pipeline/IngestionPreflight.js');
  mediaDecode = await import('../src/pipeline/media-decode.js');
});
const FIX = path.join(__dirname, 'fixtures', 'mp4', 'progressive.mp4');
function m4aFixture() {
  const bytes = Buffer.from(fs.readFileSync(FIX));
  // First box free instead of ftyp: old gate skipped every container probe.
  bytes.write('free', 4, 4, 'ascii');
  const file = new Blob([bytes], { type: 'audio/x-m4a' });
  Object.defineProperty(file, 'name', { value: 'blackbox-2026-12-14-20-00.m4a' });
  return file;
}
test('m4a without ftyp first box still gets container duration', async () => {
  const plan = await preflight.preflightIngestion(m4aFixture());
  expect(plan.known).toBe(true);
  expect(plan.duration).toBeGreaterThan(0);
  expect(plan.strategy).not.toBe('refuse');
});
test('decoded duration probe is size-capped and null without OfflineAudioContext', async () => {
  expect(mediaDecode.DECODED_DURATION_PROBE_MAX_BYTES).toBe(8 * 1024 * 1024);
  const big = new Blob([new Uint8Array(mediaDecode.DECODED_DURATION_PROBE_MAX_BYTES + 1)], { type: 'audio/x-m4a' });
  await expect(mediaDecode.probeDecodedDuration(big)).resolves.toBeNull();
  const small = new Blob([new Uint8Array(16)], { type: 'audio/x-m4a' });
  await expect(mediaDecode.probeDecodedDuration(small)).resolves.toBeNull();
});
