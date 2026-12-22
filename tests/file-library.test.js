/**
 * FileLibrary unit tests — pure logic + IDB-mocked import path.
 */
'use strict';

const { installMemoryIdb } = require('./helpers/memory-idb.js');

installMemoryIdb();

/** @type {typeof import('../src/core/FileLibrary.js')} */
let FileLibrary;
/** @type {typeof import('../src/core/ProjectStore.js')} */
let ProjectStore;

beforeAll(async () => {
  FileLibrary = await import('../src/core/FileLibrary.js');
  ProjectStore = await import('../src/core/ProjectStore.js');
});

function makeFile(bytes, name, type) {
  const blob = new Blob([new Uint8Array(bytes)], { type });
  if (typeof File !== 'undefined') {
    return new File([blob], name, { type });
  }
  return Object.assign(blob, { name });
}

describe('FileLibrary', () => {
  test('importFile library mode writes metadata and blob (idb fallback)', async () => {
    const file = makeFile([1, 2, 3, 4], 'clip.wav', 'audio/wav');
    const meta = await FileLibrary.importFile(file, { mode: 'library' });
    expect(meta.id).toBeTruthy();
    expect(meta.originalFilename).toBe('clip.wav');
    expect(meta.inLibrary).toBe(true);
    expect(meta.blobRef).toBeTruthy();
    expect(meta.blobRef.backend).toBe('idb');

    const listed = await FileLibrary.listLibraryFiles();
    expect(listed.some((f) => f.id === meta.id)).toBe(true);

    const opened = await FileLibrary.openSourceFile(meta.id);
    expect(opened).toBeTruthy();
    expect(opened.meta.id).toBe(meta.id);
    expect(opened.file.size).toBe(4);
  }, 15000);

  test('temporary mode is not listed in library catalog', async () => {
    const file = makeFile([9], 'tmp.wav', 'audio/wav');
    const meta = await FileLibrary.importFile(file, { mode: 'temporary' });
    expect(meta.inLibrary).toBe(false);
    const listed = await FileLibrary.listLibraryFiles();
    expect(listed.some((f) => f.id === meta.id)).toBe(false);

    const opened = await FileLibrary.openSourceFile(meta.id);
    expect(opened?.meta.id).toBe(meta.id);
  }, 15000);

  test('deleteFilePermanently removes catalog entry', async () => {
    const file = makeFile([7, 7], 'gone.mp3', 'audio/mpeg');
    const meta = await FileLibrary.importFile(file, { mode: 'library' });
    await FileLibrary.deleteFilePermanently(meta.id);
    const listed = await FileLibrary.listLibraryFiles();
    expect(listed.some((f) => f.id === meta.id)).toBe(false);
    const opened = await FileLibrary.openSourceFile(meta.id);
    expect(opened).toBeNull();
  }, 15000);

  test('ProjectStore create + link', async () => {
    const p = await ProjectStore.createProject({ name: 'Test Proj' });
    expect(p.projectId).toBeTruthy();
    await ProjectStore.linkSourceFile(p.projectId, 'file-1');
    const got = await ProjectStore.getProject(p.projectId);
    expect(got.sourceFileIds).toContain('file-1');
    expect(got.name).toBe('Test Proj');
  }, 15000);

  test('restoreSessionBootstrap does not hydrate by default', async () => {
    const file = makeFile([1, 2, 3], 'soft.wav', 'audio/wav');
    const meta = await FileLibrary.importFile(file, { mode: 'library' });
    const boot = await FileLibrary.restoreSessionBootstrap({ hydrateActive: false });
    expect(boot.activeMeta?.id || boot.files.some((f) => f.id === meta.id)).toBeTruthy();
    expect(boot.hydrated).toBe(false);
    expect(boot.active).toBeNull();
  }, 15000);

  test('blobToFile does not throw on large-ish blobs', async () => {
    const { blobToFile } = await import('../src/core/storage/BlobStore.js');
    const big = new Blob([new Uint8Array(1024)]);
    const f = blobToFile(big, { originalFilename: 'x.wav', mimeType: 'audio/wav' });
    expect(f).toBeTruthy();
    expect(f.name === 'x.wav' || f.size === 1024).toBe(true);
  });

  test('same content re-import upserts canonical track (no duplicate)', async () => {
    const bytes = [9, 8, 7, 6, 5, 4];
    const a = makeFile(bytes, 'dup.wav', 'audio/wav');
    const b = makeFile(bytes, 'dup.wav', 'audio/wav');
    const m1 = await FileLibrary.importFile(a, { mode: 'library' });
    const m2 = await FileLibrary.importFile(b, { mode: 'library' });
    expect(m2.id).toBe(m1.id);
    const listed = await FileLibrary.listLibraryFiles();
    expect(listed.filter((f) => f.id === m1.id)).toHaveLength(1);
  }, 15000);

  test('MAX_LIBRARY_TRACKS is 5', () => {
    expect(FileLibrary.MAX_LIBRARY_TRACKS).toBe(5);
  });
});

describe('StemSeparation reset keeps cache', () => {
  test('resetStemSeparation source does not call clearStemCache', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/pipeline/StemSeparation.js'),
      'utf8',
    );
    const m = src.match(/export function resetStemSeparation\(\) \{[\s\S]*?\n\}/);
    expect(m).toBeTruthy();
    expect(m[0]).not.toMatch(/clearStemCache\s*\(/);
  });
});

describe('session-persist helpers exist', () => {
  test('exports persistAppSession and restoreAppSession', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(process.cwd(), 'public/app/session-persist.js'),
      'utf8',
    );
    expect(src).toMatch(/export function persistAppSession/);
    expect(src).toMatch(/export function restoreAppSession/);
    expect(src).toMatch(/VIPSessionPersist/);
  });
});

describe('app.js library wiring', () => {
  test('imports FileLibrary and restores session', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = fs.readFileSync(
      path.join(process.cwd(), 'public/app/app.js'),
      'utf8',
    );
    expect(src).toMatch(/from '\/src\/core\/FileLibrary\.js'/);
    expect(src).toMatch(/_restoreLibrarySession/);
    expect(src).toMatch(/openLibraryFile/);
    expect(src).toMatch(/persistAppSession/);
    expect(src).toMatch(/_stemFileSeq/);
  });
});

describe('FileLibrary identity (F01)', () => {
  test('same name and size, different content → separate rows and blobs', async () => {
    const a = new Uint8Array(200_000);
    for (let i = 0; i < a.length; i++) a[i] = (i * 13) & 255;
    const b = a.slice();
    b[100_000] ^= 0xff; // outside the old head/tail sample windows
    const m1 = await FileLibrary.importFile(makeFile(a, 'take.wav', 'audio/wav'), { mode: 'library' });
    const m2 = await FileLibrary.importFile(makeFile(b, 'take.wav', 'audio/wav'), { mode: 'library' });
    expect(m2.id).not.toBe(m1.id);
    expect(m2.fingerprint).not.toBe(m1.fingerprint);
    const o1 = await FileLibrary.openSourceFile(m1.id);
    const o2 = await FileLibrary.openSourceFile(m2.id);
    const d1 = new Uint8Array(await o1.file.arrayBuffer());
    const d2 = new Uint8Array(await o2.file.arrayBuffer());
    expect(d1[100_000]).toBe(a[100_000]);
    expect(d2[100_000]).toBe(b[100_000]);
  }, 15000);
});

describe('storage migrations (review follow-ups)', () => {
  test('a legacy fp_ row is adopted by content on re-import, not duplicated', async () => {
    const bytes = new Uint8Array(3000).map((_, i) => (i * 7) & 255);
    const m1 = await FileLibrary.importFile(makeFile(bytes, 'old.wav', 'audio/wav'), { mode: 'library' });
    await FileLibrary.updateFileMeta(m1.id, { fingerprint: `fp_1a2b3c_${bytes.length.toString(36)}` });
    const before = (await FileLibrary.listLibraryFiles()).length;
    const m2 = await FileLibrary.importFile(makeFile(bytes, 'renamed.wav', 'audio/wav'), { mode: 'library' });
    expect(m2.id).toBe(m1.id);
    expect(m2.fingerprint).toMatch(/^c128_/);
    expect((await FileLibrary.listLibraryFiles()).length).toBe(before);
  }, 15000);

  test('a legacy row with other bytes of the same size is not adopted', async () => {
    const a = new Uint8Array(3001).map((_, i) => (i * 5) & 255);
    const b = a.slice(); b[1500] ^= 1;
    const m1 = await FileLibrary.importFile(makeFile(a, 'x.wav', 'audio/wav'), { mode: 'library' });
    await FileLibrary.updateFileMeta(m1.id, { fingerprint: `fp_99_${a.length.toString(36)}` });
    const m2 = await FileLibrary.importFile(makeFile(b, 'x.wav', 'audio/wav'), { mode: 'library' });
    expect(m2.id).not.toBe(m1.id);
  }, 15000);

  test('saving stems drops the superseded revision and keeps at most two packs per file', async () => {
    const Derived = await import('../src/core/storage/DerivedCache.js');
    const { openIdb, idbTransaction, idbPut, idbTxDone, idbGetAll } = await import('../src/core/storage/openIdb.js');
    const { writeSourceBlob, readSourceBlob } = await import('../src/core/storage/BlobStore.js');
    const db = await openIdb('vip-derived-cache', 1, () => {});
    const put = async (meta) => {
      const tx = idbTransaction(db, 'entries', 'readwrite');
      await idbPut(tx.objectStore('entries'), meta);
      await idbTxDone(tx);
    };
    const staleRef = await writeSourceBlob('derived-stale', new Blob([new Uint8Array(8)]));
    const base = { kind: 'stems', fileId: 'f-rev', modelIds: ['bsrnn_vocals'], createdAt: 1 };
    await put({ ...base, key: 'stems:f-rev:bsrnn_vocals@ir1-old', blobRef: staleRef });
    await put({ ...base, key: 'stems:f-rev:bsrnn_vocals@ir1-old:engineer-x', processingRevision: 'x', blobRef: null, createdAt: 3 });
    await put({ ...base, key: 'stems:f-rev:other@ir1-old', modelIds: ['other'], blobRef: null, createdAt: 2 });
    const clean = [new Float32Array(64).fill(0.1)];
    const meta = await Derived.saveStemsDurable('f-rev', ['bsrnn_vocals'], { clean, noise: clean, sampleRate: 48000 });
    expect(meta.key).not.toBe('stems:f-rev:bsrnn_vocals@ir1-old');
    const keys = (await idbGetAll(db.transaction('entries', 'readonly').objectStore('entries')))
      .filter((e) => e.fileId === 'f-rev').map((e) => e.key).sort();
    // Superseded revision gone; of the other variants only the newest stays
    // (MAX_STEM_PACKS_PER_FILE = 2 including the new pack).
    expect(Derived.MAX_STEM_PACKS_PER_FILE).toBe(2);
    expect(keys).toEqual([
      meta.key,
      'stems:f-rev:bsrnn_vocals@ir1-old:engineer-x',
    ].sort());
    expect(await readSourceBlob(staleRef)).toBeNull();
    expect(await Derived.loadStemsDurable('f-rev', ['bsrnn_vocals'])).toMatchObject({ sampleRate: 48000 });
  }, 15000);
});

describe('library-open bug: dead rows, honest reasons, prune', () => {
  test('meta without blobRef reports missing-blob-ref', async () => {
    const meta = await FileLibrary.importFile(makeFile([31, 32, 33], 'dead-ref.wav', 'audio/wav'), { mode: 'library' });
    await FileLibrary.updateFileMeta(meta.id, { blobRef: null });
    const probe = await FileLibrary.inspectLibraryFile(meta.id);
    expect(probe.available).toBe(false);
    expect(probe.reason).toBe('missing-blob-ref');
    expect(await FileLibrary.openSourceFile(meta.id)).toBeNull();
  }, 15000);

  test('meta with missing blob reports missing-blob; unknown id missing-meta', async () => {
    const meta = await FileLibrary.importFile(makeFile([41, 42, 43], 'dead-blob.wav', 'audio/wav'), { mode: 'library' });
    await FileLibrary.updateFileMeta(meta.id, { blobRef: { backend: 'idb', path: 'source:does-not-exist' } });
    const probe = await FileLibrary.inspectLibraryFile(meta.id);
    expect(probe).toMatchObject({ available: false, reason: 'missing-blob' });
    expect(await FileLibrary.inspectLibraryFile('no-such-id')).toMatchObject({ available: false, reason: 'missing-meta' });
  }, 15000);

  test('prune removes dead metadata only and keeps live rows (over-cap legacy)', async () => {
    const deadIds = [];
    for (let i = 0; i < 7; i++) {
      const m = await FileLibrary.importFile(makeFile([60 + i, 61 + i, 62 + i], `legacy-${i}.wav`, 'audio/wav'), { mode: 'library' });
      await FileLibrary.updateFileMeta(m.id, { blobRef: null });
      deadIds.push(m.id);
    }
    const live = await FileLibrary.importFile(makeFile([51, 52, 53, 54], 'live.wav', 'audio/wav'), { mode: 'library' });
    const { pruned } = await FileLibrary.pruneDeadLibraryRows();
    // Import cap may already evict some legacy rows; prune must clear the rest.
    expect(pruned.length).toBeGreaterThan(0);
    for (const id of pruned) expect(deadIds).toContain(id);
    expect(pruned).not.toContain(live.id);
    const listed = await FileLibrary.listLibraryFiles();
    expect(listed.some((f) => f.id === live.id)).toBe(true);
    expect(listed.some((f) => deadIds.includes(f.id))).toBe(false);
    expect((await FileLibrary.openSourceFile(live.id))?.file.size).toBe(4);
  }, 15000);

  test('UI marks unavailable, offers prune, honest toast (source contract)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const ui = fs.readFileSync(path.join(process.cwd(), 'src/presentation/FileLibraryUI.js'), 'utf8');
    const app = fs.readFileSync(path.join(process.cwd(), 'public/app/app.js'), 'utf8');
    expect(ui).toMatch(/inspectLibraryFile/);
    expect(ui).toMatch(/is-unavailable/);
    expect(ui).toMatch(/pruneDeadLibraryRows/);
    expect(ui).toMatch(/unavailable/);
    expect(app).toMatch(/missing from this browser storage/);
    expect(app).not.toMatch(/it may have been deleted/);
  });
});
