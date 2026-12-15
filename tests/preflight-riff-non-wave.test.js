'use strict';
// A RIFF file that is not WAVE (AVI, ...) has no WAV header to validate. It
// must take the container-duration path, and when the browser cannot open it
// the error must name the unsupported container, not a "bad WAV header".
let preflight;
beforeAll(async () => { preflight = await import('../src/pipeline/IngestionPreflight.js'); });
afterEach(() => { delete globalThis.document; });

function riff(form, name, type) {
  const b = Buffer.alloc(64);
  b.write('RIFF', 0); b.writeUInt32LE(56, 4); b.write(form, 8, 4, 'ascii');
  const blob = new Blob([b], { type });
  Object.defineProperty(blob, 'name', { value: name });
  return blob;
}
function fakeDocument(duration) {
  const media = Object.assign(new EventTarget(), {
    readyState: 1, preload: '', muted: false, duration, removeAttribute() {}, load() {},
  });
  globalThis.document = { createElement: () => media };
}

test('AVI that the browser cannot open is refused as an unsupported container, not a bad WAV header', async () => {
  const err = await preflight.preflightIngestion(riff('AVI ', 'clip.avi', 'video/x-msvideo')).catch((e) => e);
  expect(err).toBeInstanceOf(Error);
  expect(err.code).toBe('UNSUPPORTED_CONTAINER');
  expect(err.message).toMatch(/'AVI'/);
  expect(err.message).toMatch(/cannot open/i);
  expect(err.message).not.toMatch(/WAV header/i);
});

test('AVI the browser can open goes through the normal duration and budget path', async () => {
  fakeDocument(30);
  const plan = await preflight.preflightIngestion(riff('AVI ', 'clip.avi', 'video/x-msvideo'));
  expect(plan).toBeTruthy();
  expect(plan.strategy).toBe('full');
  expect(plan.duration).toBe(30);
});

test('a malformed WAVE file still fails with the WAV header error', async () => {
  const bad = new Blob([Buffer.from('RIFF0000WAVEbroken')], { type: 'audio/wav' });
  Object.defineProperty(bad, 'name', { value: 'bad.wav' });
  await expect(preflight.preflightIngestion(bad)).rejects.toThrow(/invalid or incomplete WAV header/);
});

test('a malformed WAVE file is not rescued by a readable browser duration', async () => {
  fakeDocument(30);
  const bad = new Blob([Buffer.from('RIFF0000WAVEbroken')], { type: 'audio/wav' });
  Object.defineProperty(bad, 'name', { value: 'bad.wav' });
  await expect(preflight.preflightIngestion(bad)).rejects.toThrow(/invalid or incomplete WAV header/);
});

test('a non-RIFF file with unreadable duration keeps the existing metadata-required refusal', async () => {
  const blob = new Blob([Buffer.from('not media at all')], { type: 'video/webm' });
  Object.defineProperty(blob, 'name', { value: 'x.webm' });
  await expect(preflight.preflightIngestion(blob)).rejects.toMatchObject({ code: 'INGESTION_METADATA_REQUIRED' });
});

test('a RIFF file labelled .wav or audio/wav whose form type is not WAVE is still a malformed WAV', async () => {
  await expect(preflight.preflightIngestion(riff('AVI ', 'mislabelled.wav', 'audio/wav')))
    .rejects.toThrow(/invalid or incomplete WAV header/);
  await expect(preflight.preflightIngestion(riff('XXXX', 'noext', 'audio/x-wav')))
    .rejects.toThrow(/invalid or incomplete WAV header/);
});

test('an .avi labelled video/x-msvideo is not treated as a WAV even though it starts with RIFF', async () => {
  const err = await preflight.preflightIngestion(riff('AVI ', 'movie.avi', 'video/x-msvideo')).catch((e) => e);
  expect(err.message).not.toMatch(/WAV header/i);
});
