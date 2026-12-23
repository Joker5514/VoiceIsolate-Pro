'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

let integrity;
let MODEL_MANIFEST;

beforeAll(async () => {
  integrity = await import('../scripts/validate-model-integrity.mjs');
  ({ MODEL_MANIFEST } = await import('../src/core/ModelManifest.js'));
});

function writeOnnx(dir, rel, contents) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, contents);
  return abs;
}

function fixtureEntry(id, bytes) {
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  return {
    id,
    name: id,
    url: `/app/models/${id}.onnx`,
    sizeBytes: bytes.length,
    sha256: hash,
    io: { input: 'input', output: 'output' },
  };
}

describe('model integrity validator', () => {
  test('uses ModelManifest.js shipped entries and passes the real source tree', () => {
    const result = integrity.validateModelIntegrity();
    expect(result.shippedIds.sort()).toEqual(
      ['bsrnn_vocals', 'rnnoise', 'vad', 'vad_int8', 'dfn3_enc', 'dfn3_erb_dec', 'dfn3_df_dec', 'ina_smn', 'gtcrn', 'htd_11k'].sort(),
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.notices.some((n) => /remote hashes were not downloaded/.test(n))).toBe(true);
    expect(result.rewrites.hasAppModelsRewrite).toBe(false);
    expect(result.rewrites.usesBlobStorage).toBe(false);
    expect(result.rewrites.count).toBe(0);
    expect(result.rewrites.destinations).toEqual([]);
  });

  test('does not treat optional/unshipped Demucs as required', () => {
    expect(integrity.isRequiredShippedModel(MODEL_MANIFEST.demucs)).toBe(false);
    expect(integrity.isRequiredShippedModel(MODEL_MANIFEST.bsrnn_complex)).toBe(false);
    expect(integrity.isRequiredShippedModel(MODEL_MANIFEST.ecapa_tdnn)).toBe(false);
    expect(integrity.shippedModelIds()).not.toContain('demucs');
  });

  test('a composite entry owns no file and must name shipped parts', () => {
    expect(integrity.isCompositeModel(MODEL_MANIFEST.deepfilternet3)).toBe(true);
    expect(integrity.isRequiredShippedModel(MODEL_MANIFEST.deepfilternet3)).toBe(false);
    const manifest = { ...MODEL_MANIFEST, dfn3_df_dec: undefined };
    delete manifest.dfn3_df_dec;
    const missing = integrity.validateModelIntegrity({ manifest, vercelJson: null });
    expect(missing.errors).toContain('composite model deepfilternet3 names missing part dfn3_df_dec');
    const unshipped = integrity.validateModelIntegrity({
      manifest: { ...MODEL_MANIFEST, dfn3_enc: { ...MODEL_MANIFEST.dfn3_enc, shipped: false } },
      vercelJson: null,
    });
    expect(unshipped.errors).toContain('shipped composite model deepfilternet3 part dfn3_enc is not a shipped file');
    const empty = integrity.validateModelIntegrity({
      manifest: { ...MODEL_MANIFEST, deepfilternet3: { ...MODEL_MANIFEST.deepfilternet3, parts: {} } },
      vercelJson: null,
    });
    expect(empty.errors).toContain('composite model deepfilternet3 names no parts');
  });

  test('rejects unpinned models that are not explicitly optional', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-unpinned-'));
    const result = integrity.validateModelIntegrity({
      root,
      manifest: {
        probe: {
          id: 'probe',
          name: 'probe',
          url: '/app/models/probe.onnx',
          sizeBytes: null,
          sha256: null,
          io: { input: 'input', output: 'output' },
        },
      },
      vercelJson: {
        rewrites: [
          { source: '/app/models/:filename', destination: 'https://x.blob.vercel-storage.com/:filename' },
        ],
      },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/probe/);
  });

  test('negative: missing file reports id, expected size/hash, and delivery path', () => {
    const bytes = Buffer.from('ok-model');
    const entry = fixtureEntry('probe', bytes);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-missing-'));
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
      vercelJson: {
        rewrites: [
          {
            source: '/app/models/:filename',
            destination: 'https://example.blob.vercel-storage.com/:filename',
          },
        ],
      },
    });
    expect(result.ok).toBe(false);
    const msg = result.errors.join('\n');
    expect(msg).toContain('model probe');
    expect(msg).toContain(`expected size ${entry.sizeBytes} hash ${entry.sha256}`);
    expect(msg).toContain('actual size missing');
    expect(msg).toContain(entry.url);
  });

  test('negative: truncated file fails size and hash', () => {
    const bytes = Buffer.alloc(64, 7);
    const entry = fixtureEntry('probe', bytes);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-trunc-'));
    writeOnnx(root, 'public/app/models/probe.onnx', bytes.subarray(0, 8));
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
      vercelJson: {
        rewrites: [
          { source: '/app/models/:filename', destination: 'https://x.blob.vercel-storage.com/:filename' },
        ],
      },
    });
    expect(result.ok).toBe(false);
    const msg = result.errors.join('\n');
    expect(msg).toContain('model probe');
    expect(msg).toContain('expected size 64');
    expect(msg).toContain('actual size 8');
  });

  test('negative: hash-mismatched file of the expected size', () => {
    const good = Buffer.alloc(32, 1);
    const bad = Buffer.alloc(32, 2);
    const entry = fixtureEntry('probe', good);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-hash-'));
    writeOnnx(root, 'public/app/models/probe.onnx', bad);
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
      vercelJson: {
        rewrites: [
          { source: '/app/models/:filename', destination: 'https://x.blob.vercel-storage.com/:filename' },
        ],
      },
    });
    expect(result.ok).toBe(false);
    const actualHash = crypto.createHash('sha256').update(bad).digest('hex');
    expect(result.errors.join('\n')).toContain(actualHash);
    expect(result.errors.join('\n')).toContain(entry.sha256);
  });

  test('--require-build checks build output independently of source', () => {
    const bytes = Buffer.from('build-model');
    const entry = fixtureEntry('probe', bytes);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-build-'));
    writeOnnx(root, 'public/app/models/probe.onnx', bytes);
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
      requireBuild: true,
      vercelJson: {
        rewrites: [
          { source: '/app/models/:filename', destination: 'https://x.blob.vercel-storage.com/:filename' },
        ],
      },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/build/);
  });

  test('malformed vercel.json is a validation error, not a silent skip', () => {
    const bytes = Buffer.from('ok-model');
    const entry = fixtureEntry('probe', bytes);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-vercel-'));
    writeOnnx(root, 'public/app/models/probe.onnx', bytes);
    fs.writeFileSync(path.join(root, 'vercel.json'), '{ not json');
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/vercel\.json exists but is unreadable/);
  });

  test('--download-remote fails closed instead of claiming remote hashes', () => {
    const result = integrity.validateModelIntegrity({ downloadRemote: true });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/download-remote is not implemented/);
  });

  test('rewrite ownership is logical, not a hardcoded blob host name', () => {
    const state = integrity.inspectVercelModelRewrites({
      rewrites: [
        {
          source: '/app/models/:filename',
          destination: 'https://another-store.blob.vercel-storage.com/:filename',
        },
      ],
    });
    expect(state.hasAppModelsRewrite).toBe(true);
    expect(state.usesBlobStorage).toBe(true);
  });

  test('a Vercel Blob model rewrite fails closed even when local files match', () => {
    const bytes = Buffer.from('ok-model');
    const entry = fixtureEntry('probe', bytes);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-models-blob-rewrite-'));
    writeOnnx(tmp, 'public/app/models/probe.onnx', bytes);
    const result = integrity.validateModelIntegrity({
      root: tmp,
      manifest: { probe: entry },
      vercelJson: {
        rewrites: [
          { source: '/models/:filename', destination: 'https://x.public.blob.vercel-storage.com/:filename' },
        ],
      },
    });
    expect(result.ok).toBe(false);
    expect(result.rewrites.usesBlobStorage).toBe(true);
    expect(result.errors.join('\n')).toMatch(/must not rewrite \/app\/models\/ or \/models\/ to Vercel Blob/);
  });

  test('ships the three diarization models as static public/models files', () => {
    const files = {
      'pyannote-segmentation-3.0.onnx': {
        size: 5986908,
        sha256: '057ee564753071c0b09b5b611648b50ac188d50846bff5f01e9f7bbf1591ea25',
      },
      'wespeaker-resnet34.onnx': {
        size: 26535549,
        sha256: '3955447b0499dc9e0a4541a895df08b03c69098eba4e56c02b5603e9f7f4fcbb',
      },
      'silero-vad.onnx': {
        size: 2327524,
        sha256: '1a153a22f4509e292a94e67d6f9b85e8deb25b4988682b7e174c65279d8788e3',
      },
    };
    for (const [name, expected] of Object.entries(files)) {
      const abs = path.join(__dirname, '..', 'public', 'models', name);
      expect(fs.existsSync(abs)).toBe(true);
      const buf = fs.readFileSync(abs);
      expect(buf.length).toBe(expected.size);
      expect(crypto.createHash('sha256').update(buf).digest('hex')).toBe(expected.sha256);
    }
    const sileroApp = fs.readFileSync(path.join(__dirname, '..', 'public', 'app', 'models', 'silero_vad.onnx'));
    const sileroDiar = fs.readFileSync(path.join(__dirname, '..', 'public', 'models', 'silero-vad.onnx'));
    expect(crypto.createHash('sha256').update(sileroApp).digest('hex')).toBe(
      crypto.createHash('sha256').update(sileroDiar).digest('hex'),
    );
    const full = integrity.validateModelIntegrity();
    expect(full.ok).toBe(true);
    expect(full.checked.filter((c) => c.role === 'diarization').map((c) => c.id).sort()).toEqual([
      'diarization:embedding',
      'diarization:segmentation',
      'diarization:vad',
    ].sort());
  });

  test('a truncated diarization model fails the build validator', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-diar-trunc-'));
    const src = path.join(__dirname, '..', 'public', 'models', 'wespeaker-resnet34.onnx');
    writeOnnx(root, 'public/models/wespeaker-resnet34.onnx', fs.readFileSync(src).subarray(0, 1024));
    const diarizationManifest = {
      embedding: {
        id: 'embedding',
        file: 'wespeaker-resnet34.onnx',
        url: '/models/wespeaker-resnet34.onnx',
        sizeBytes: 26535549,
        sha256: '3955447b0499dc9e0a4541a895df08b03c69098eba4e56c02b5603e9f7f4fcbb',
      },
    };
    const bytes = Buffer.from('ok-model');
    const entry = fixtureEntry('probe', bytes);
    writeOnnx(root, 'public/app/models/probe.onnx', bytes);
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
      diarizationManifest,
      vercelJson: null,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/diarization:embedding/);
    expect(result.errors.join('\n')).toMatch(/expected size 26535549/);
    expect(result.errors.join('\n')).toMatch(/actual size 1024/);
  });

  test('a missing diarization model fails the build validator', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-diar-missing-'));
    const bytes = Buffer.from('ok-model');
    const entry = fixtureEntry('probe', bytes);
    writeOnnx(root, 'public/app/models/probe.onnx', bytes);
    const result = integrity.validateModelIntegrity({
      root,
      manifest: { probe: entry },
      diarizationManifest: {
        segmentation: {
          id: 'segmentation',
          file: 'pyannote-segmentation-3.0.onnx',
          url: '/models/pyannote-segmentation-3.0.onnx',
          sizeBytes: 5986908,
          sha256: '057ee564753071c0b09b5b611648b50ac188d50846bff5f01e9f7bbf1591ea25',
        },
      },
      vercelJson: null,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toMatch(/diarization:segmentation/);
    expect(result.errors.join('\n')).toMatch(/actual size missing/);
  });
});
