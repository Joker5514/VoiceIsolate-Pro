'use strict';
// Browser-recorded / streamed WebM reports duration === Infinity until the
// element has seeked to the end. The metadata probe must resolve the real
// length, and must stay fail-closed (null) when it cannot.
let md;
beforeAll(async () => { md = await import('../src/pipeline/media-decode.js'); });

class FakeMedia extends EventTarget {
  constructor({ initial, resolved = null, seekFires = true, errorOnSeek = false, throwOnSeek = false }) {
    super();
    this.readyState = 1; // HAVE_METADATA: _waitForMetadata resolves immediately
    this.preload = '';
    this.muted = false;
    this._duration = initial;
    this._resolved = resolved;
    this._seekFires = seekFires;
    this._errorOnSeek = errorOnSeek;
    this._throwOnSeek = throwOnSeek;
    this.seeks = [];
  }
  get duration() { return this._duration; }
  set currentTime(v) {
    if (this._throwOnSeek) throw new Error('seek not allowed');
    this.seeks.push(v);
    if (this._errorOnSeek) { setTimeout(() => this.dispatchEvent(new Event('error')), 0); return; }
    if (!this._seekFires) return;
    setTimeout(() => { this._duration = this._resolved; this.dispatchEvent(new Event('durationchange')); }, 0);
  }
  removeAttribute() {}
  load() {}
}

function installDocument(media) {
  const created = [];
  globalThis.document = { createElement: (kind) => { created.push(kind); return media; } };
  return created;
}
function namedBlob(name, type) {
  const b = new Blob([Buffer.from('x')], { type });
  Object.defineProperty(b, 'name', { value: name });
  return b;
}
afterEach(() => { delete globalThis.document; });

describe('probeContainerDuration — Infinity duration', () => {
  test('Infinity is resolved to the real finite duration by seeking to the end', async () => {
    const media = new FakeMedia({ initial: Infinity, resolved: 3.01 });
    const created = installDocument(media);
    const d = await md.probeContainerDuration(namedBlob('voice.webm', 'audio/webm'), null, 1000);
    expect(d).toBeCloseTo(3.01, 5);
    expect(media.seeks).toEqual([1e101]);
    expect(created).toEqual(['audio']);
  });

  test('a video container probes through a video element', async () => {
    const media = new FakeMedia({ initial: Infinity, resolved: 12 });
    const created = installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('screen.mkv', 'video/x-matroska'), null, 1000)).resolves.toBe(12);
    expect(created).toEqual(['video']);
  });

  test('a normal finite duration is returned unchanged and never seeks', async () => {
    const media = new FakeMedia({ initial: 42.5, resolved: 999 });
    installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('a.mp3', 'audio/mpeg'), null, 1000)).resolves.toBe(42.5);
    expect(media.seeks).toEqual([]);
  });

  test('NaN duration stays unknown (null) and never seeks', async () => {
    const media = new FakeMedia({ initial: NaN });
    installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('a.ogg', 'audio/ogg'), null, 1000)).resolves.toBeNull();
    expect(media.seeks).toEqual([]);
  });

  test('a seek that never reports a length times out to null (fail closed)', async () => {
    const media = new FakeMedia({ initial: Infinity, seekFires: false });
    installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), null, 40)).resolves.toBeNull();
  });

  test('a seek that errors leaves the duration unknown (null)', async () => {
    const media = new FakeMedia({ initial: Infinity, errorOnSeek: true });
    installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), null, 1000)).resolves.toBeNull();
  });

  test('a seek the element refuses leaves the duration unknown (null)', async () => {
    const media = new FakeMedia({ initial: Infinity, throwOnSeek: true });
    installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), null, 1000)).resolves.toBeNull();
  });

  test('a zero result after the seek is not a usable duration', async () => {
    installDocument(new FakeMedia({ initial: Infinity, resolved: 0 }));
    await expect(md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), null, 1000)).resolves.toBeNull();
  });

  test('a user abort during the seek rejects with AbortError instead of guessing', async () => {
    const media = new FakeMedia({ initial: Infinity, seekFires: false });
    installDocument(media);
    const controller = new AbortController();
    const pending = md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), controller.signal, 5000);
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('probeMediaMetadata reports the resolved duration', async () => {
    installDocument(new FakeMedia({ initial: Infinity, resolved: 7 }));
    await expect(md.probeMediaMetadata(namedBlob('a.webm', 'audio/webm'), null, 1000))
      .resolves.toMatchObject({ duration: 7, source: 'media-metadata' });
  });
});

describe('_resolveInfiniteDuration', () => {
  test('resolves on durationchange once the duration is finite', async () => {
    const media = new FakeMedia({ initial: Infinity, resolved: 5 });
    await md._resolveInfiniteDuration(media);
    expect(media.duration).toBe(5);
  });

  test('resolves on timeupdate when the duration became finite without durationchange', async () => {
    const media = new FakeMedia({ initial: Infinity, seekFires: false });
    const pending = md._resolveInfiniteDuration(media);
    media._duration = 9;
    media.dispatchEvent(new Event('timeupdate'));
    await pending;
    expect(media.duration).toBe(9);
  });

  test('ignores durationchange while the duration is still infinite', async () => {
    const media = new FakeMedia({ initial: Infinity, seekFires: false });
    let settled = false;
    const pending = md._resolveInfiniteDuration(media).then(() => { settled = true; });
    media.dispatchEvent(new Event('durationchange'));
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    media._duration = 2;
    media.dispatchEvent(new Event('durationchange'));
    await pending;
    expect(settled).toBe(true);
  });

  test('rejects with AbortError for an already-aborted signal', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(md._resolveInfiniteDuration(new FakeMedia({ initial: Infinity }), controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
  });

  test('detaches its listeners once settled', async () => {
    const media = new FakeMedia({ initial: Infinity, resolved: 1 });
    const removed = [];
    const original = media.removeEventListener.bind(media);
    media.removeEventListener = (type, fn, opts) => { removed.push(type); return original(type, fn, opts); };
    await md._resolveInfiniteDuration(media);
    expect(removed).toEqual(expect.arrayContaining(['durationchange', 'timeupdate', 'error']));
  });
});

describe('listener cleanup on timeout and abort', () => {
  function countingMedia() {
    const media = new FakeMedia({ initial: Infinity, seekFires: false });
    const live = new Set();
    const add = media.addEventListener.bind(media);
    const rem = media.removeEventListener.bind(media);
    media.addEventListener = (t, f, o) => { live.add(t + ':' + (f.name || 'fn')); add(t, f, o); };
    media.removeEventListener = (t, f, o) => { live.delete(t + ':' + (f.name || 'fn')); rem(t, f, o); };
    return { media, live };
  }

  test('a timed-out seek wait detaches its durationchange, timeupdate and error listeners', async () => {
    const { media, live } = countingMedia();
    installDocument(media);
    await expect(md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), null, 30)).resolves.toBeNull();
    const seekListeners = [...live].filter((k) => /^(durationchange|timeupdate|error):/.test(k));
    expect(seekListeners).toEqual([]);
  });

  test('a timed-out seek wait does not leave an abort listener on the caller signal', async () => {
    const { media } = countingMedia();
    installDocument(media);
    const controller = new AbortController();
    const added = [];
    const removed = [];
    const add = controller.signal.addEventListener.bind(controller.signal);
    const rem = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = (t, f, o) => { added.push(f); add(t, f, o); };
    controller.signal.removeEventListener = (t, f, o) => { removed.push(f); rem(t, f, o); };
    await expect(md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), controller.signal, 30)).resolves.toBeNull();
    expect(added.length).toBeGreaterThan(0);
    for (const fn of added) expect(removed).toContain(fn);
  });

  test('an aborted seek wait also detaches its listeners', async () => {
    const { media, live } = countingMedia();
    installDocument(media);
    const controller = new AbortController();
    const pending = md.probeContainerDuration(namedBlob('a.webm', 'audio/webm'), controller.signal, 5000);
    setTimeout(() => controller.abort(), 10);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect([...live].filter((k) => /^(durationchange|timeupdate|error):/.test(k))).toEqual([]);
  });
});
