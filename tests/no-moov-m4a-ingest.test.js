'use strict';
/**
 * Unfinalized BlackBox .m4a (Dec 18, 2026): ftyp + mdat with placeholder
 * largesize, no moov, raw AAC-LC access units. Previously refused
 * INGESTION_METADATA_REQUIRED. Recovery segments raw frames, synthesizes
 * ASC (AAC-LC 16 kHz mono), and feeds the WebCodecs sample pipeline.
 */
let car; let preflight;
beforeAll(async () => {
  car = await import('../src/pipeline/CompressedAudioReader.js');
  preflight = await import('../src/pipeline/IngestionPreflight.js');
});

function syntheticNoMoovM4a(frameCount = 64, frameSize = 256) {
  const frames = [];
  for (let i = 0; i < frameCount; i++) {
    const frame = Buffer.alloc(frameSize, 0x2d);
    frame[0] = 0x01; frame[1] = 0x26; frame[2] = 0x35; frame[3] = 0xa9;
    frame[frameSize - 1] = 0x07; // END element + zero alignment
    frames.push(frame);
  }
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0); ftyp.write('ftypmp42', 4, 'ascii');
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(1, 0); mdat.write('mdat', 4, 'ascii');
  mdat.write('????????', 8, 'ascii'); // placeholder largesize
  const file = new Blob([Buffer.concat([ftyp, mdat, ...frames])], { type: 'audio/x-m4a' });
  Object.defineProperty(file, 'name', { value: 'blackbox-unfinalized.m4a' });
  return file;
}

test('no-moov m4a recovers raw AAC samples with synthesized ASC', async () => {
  const info = await car.parseMp4Audio(syntheticNoMoovM4a());
  expect(info).not.toBeNull();
  expect(info.recovered).toBe('no-moov-raw-aac');
  expect(info.sampleRate).toBe(16000);
  expect(info.channels).toBe(1);
  expect([...info.description]).toEqual([0x14, 0x08]);
  expect(info.samples).toHaveLength(64);
  expect(info.samples[0]).toMatchObject({ offset: 40, size: 256, time: 0, duration: 1024 });
  expect(info.samples[63].offset).toBe(40 + 63 * 256);
});

test('no-moov m4a layout and preflight give measured duration, not refuse', async () => {
  const layout = await car.readCompressedLayout(syntheticNoMoovM4a(), { kind: 'mp4' });
  expect(layout.duration).toBeCloseTo((64 * 1024) / 16000, 3);
  expect(layout.channels).toBe(1);
  const plan = await preflight.preflightIngestion(syntheticNoMoovM4a());
  expect(plan.known).toBe(true);
  expect(plan.duration).toBeGreaterThan(0);
  expect(plan.strategy).not.toBe('refuse');
});

test('random payload without AAC frame pattern is not recovered', async () => {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0); ftyp.write('ftypmp42', 4, 'ascii');
  const mdat = Buffer.alloc(16);
  mdat.writeUInt32BE(1, 0); mdat.write('mdat', 4, 'ascii');
  mdat.write('????????', 8, 'ascii');
  const junk = Buffer.alloc(8192, 0xff);
  const file = new Blob([Buffer.concat([ftyp, mdat, junk])], { type: 'audio/x-m4a' });
  Object.defineProperty(file, 'name', { value: 'junk.m4a' });
  await expect(car.parseMp4Audio(file)).resolves.toBeNull();
});
