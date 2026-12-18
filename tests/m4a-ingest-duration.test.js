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

test('raw ADTS AAC named .m4a gets measured frame duration', async () => {
  const car = await import('../src/pipeline/CompressedAudioReader.js');
  // 100 ADTS frames, AAC LC 44.1kHz stereo, frameLength 100.
  const frame = Buffer.alloc(100);
  frame[0]=0xff; frame[1]=0xf1; frame[2]=(1<<6)|(4<<2)|(2>>2); frame[3]=((2&3)<<6)|(100>>11);
  frame[4]=(100>>3)&0xff; frame[5]=((100&7)<<5)|0x1f; frame[6]=0xfc;
  const file = new Blob([Buffer.concat(Array(100).fill(frame))], { type: 'audio/x-m4a' });
  Object.defineProperty(file, 'name', { value: 'blackbox-2026-12-14-20-00.m4a' });
  const dur = await car.parseAdtsDuration(file);
  expect(dur).toBeCloseTo(100*1024/44100, 3);
  const plan = await preflight.preflightIngestion(file);
  expect(plan.duration).toBeGreaterThan(0);
  expect(plan.strategy).not.toBe('refuse');
});
