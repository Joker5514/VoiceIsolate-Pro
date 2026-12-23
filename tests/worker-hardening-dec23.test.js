/**
 * Worker hardening (2026-12-23):
 *  - classic-worker wrappers are generated from src/core (single source)
 *  - model loaders reject SPA-HTML false-200 payloads; SHA-256 is load-bearing
 *  - unpinned placeholders (bsrnn_complex / sam_audio / universal_separator)
 *    fail closed before fetch; callers take the named fallback
 *  - SAM3/ASR fail closed with honest reasons (no shipped/hosted weights)
 *  - dead dsp-processor / voice-isolate-processor are not probed or loaded
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const HTML = Buffer.from('<!doctype html><html><head><title>VoiceIsolate</title></head></html>');

describe('classic-worker wrappers: src/core is the single source', () => {
  test('no drift between cores and generated wrappers (incl. Htd11kWorkerCore)', async () => {
    const gen = await import('../scripts/generate-classic-worker-wrappers.mjs');
    expect(gen.findWrapperDrift(ROOT)).toEqual([]);
    const htd = gen.CLASSIC_WORKER_WRAPPERS.find((w) => w.core.includes('Htd11kWorkerCore'));
    expect(htd.wrapper).toBe('src/workers/Htd11kWorkerCore.js');
    expect(read('src/workers/MLWorker.js')).toContain("importScripts('/src/workers/Htd11kWorkerCore.js')");
  });

  test('generator refuses core syntax the classic transform cannot carry', async () => {
    const gen = await import('../scripts/generate-classic-worker-wrappers.mjs');
    expect(() => gen.renderClassicWorkerWrapper(
      "import x from './y.js';\nexport const A = 1;\n",
      { core: 'src/core/X.js', scope: 'scope.vipX={A};' },
    )).toThrow(/cannot carry/);
  });
});

function loadMlWorker(fetchImpl) {
  const sandbox = {
    importScripts: () => {},
    console,
    Math,
    crypto: crypto.webcrypto,
    fetch: fetchImpl,
    TextDecoder,
    TextEncoder,
    self: {
      postMessage: () => {},
      navigator: { hardwareConcurrency: 4 },
    },
    ort: {
      InferenceSession: { create: async () => ({ run: async () => ({}) }) },
      Tensor: class Tensor { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } },
    },
    Float32Array, Uint32Array, Uint8Array, Object, Promise, Error, ArrayBuffer, JSON,
  };
  sandbox.navigator = sandbox.self.navigator;
  sandbox.self.ort = sandbox.ort;
  vm.createContext(sandbox);
  vm.runInContext(read('src/workers/MLWorker.js'), sandbox, { filename: 'MLWorker.js' });
  return sandbox;
}

describe('MLWorker model loading fails closed', () => {
  test('unpinned bsrnn_complex is refused before any fetch, naming the BSRNN fallback', async () => {
    let fetches = 0;
    const sb = loadMlWorker(async () => { fetches++; throw new Error('must not fetch'); });
    await expect(sb.fetchModelBytes({
      id: 'bsrnn_complex', url: '/app/models/bsrnn_vocals_complex.onnx',
      sha256: null, shipped: false, fallback: 'bsrnn_vocals (4096-point shipped spectral-mask model)',
    })).rejects.toThrow(/no pinned SHA-256.*Fallback: bsrnn_vocals/);
    expect(fetches).toBe(0);
  });

  test('demucs false-200 SPA HTML is rejected by content-type', async () => {
    const sb = loadMlWorker(async () => ({
      ok: true, status: 200,
      headers: { get: () => 'text/html; charset=utf-8' },
      arrayBuffer: async () => HTML.buffer.slice(HTML.byteOffset, HTML.byteOffset + HTML.byteLength),
    }));
    await expect(sb.fetchModelBytes({
      id: 'demucs', url: '/app/models/demucs_v4_quantized.onnx',
      sha256: '19be0f2c8e617e5ee2da0c2861f2f96e1a7f656ebf4b696b485e16f64b3bdac2',
      sizeBytes: 148932181, shipped: false, fallback: 'bsrnn_vocals',
    })).rejects.toThrow(/SPA HTML fallback.*false 200/);
  });

  test('HTML magic is rejected even with an octet-stream content-type', async () => {
    const sb = loadMlWorker(async () => { throw new Error('no fetch in this test'); });
    const bytes = HTML.buffer.slice(HTML.byteOffset, HTML.byteOffset + HTML.byteLength);
    await expect(sb.verifyIntegrity(
      { id: 'ecapa_tdnn', sha256: sha256(HTML), fallback: '24-D mel voiceprint' },
      bytes, 'application/octet-stream',
    )).rejects.toThrow(/payload is HTML\/text, not an ONNX model/);
  });

  test('size mismatch against a pinned sizeBytes is rejected before SHA', async () => {
    const sb = loadMlWorker(async () => { throw new Error('no fetch in this test'); });
    await expect(sb.verifyIntegrity(
      { id: 'demucs', sha256: 'a'.repeat(64), sizeBytes: 148932181 },
      new ArrayBuffer(1200), 'application/octet-stream',
    )).rejects.toThrow(/size mismatch: expected 148932181 bytes, got 1200/);
  });

  test('genuine pinned bytes pass; wrong bytes fail the SHA pin', async () => {
    const sb = loadMlWorker(async () => { throw new Error('no fetch in this test'); });
    const model = Buffer.from([0x08, 0x07, 0x12, 0x00, 0x1a, 0x00]); // protobuf-ish binary
    const entry = { id: 'bsrnn_vocals', sha256: sha256(model), sizeBytes: model.length };
    const buf = model.buffer.slice(model.byteOffset, model.byteOffset + model.byteLength);
    await expect(sb.verifyIntegrity(entry, buf, 'application/octet-stream')).resolves.toBeUndefined();
    await expect(sb.verifyIntegrity(
      { ...entry, sha256: 'b'.repeat(64) }, buf, 'application/octet-stream',
    )).rejects.toThrow(/Integrity failure/);
  });
});

describe('SpeakerEmbeddingWorker (ecapa) false-200 guard', () => {
  function loadSpeaker(fetchImpl) {
    const sandbox = {
      importScripts: () => {},
      console,
      crypto: crypto.webcrypto,
      fetch: fetchImpl,
      TextDecoder,
      ort: { env: { wasm: {} }, InferenceSession: { create: async () => ({}) }, Tensor: class {} },
      Float32Array, Uint8Array, Object, Promise, Error, ArrayBuffer, Math, JSON,
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(read('src/workers/SpeakerEmbeddingWorker.js'), sandbox, { filename: 'SpeakerEmbeddingWorker.js' });
    return sandbox;
  }
  const entry = {
    id: 'ecapa_tdnn', url: '/app/models/ecapa_tdnn.onnx', sizeBytes: 24861931,
    sha256: 'f901ae3571912bad4e11e157744cb8b7d77a0b46923b83c410bdbb6c77d69736',
  };

  test('SPA HTML 200 reports unavailable, never ready', async () => {
    const sb = loadSpeaker(async () => ({
      ok: true, status: 200,
      headers: { get: () => 'text/html; charset=utf-8' },
      arrayBuffer: async () => HTML.buffer.slice(HTML.byteOffset, HTML.byteOffset + HTML.byteLength),
    }));
    const res = await sb.init(entry);
    expect(res.type).toBe('unavailable');
    expect(res.reason).toMatch(/SPA HTML fallback/);
  });

  test('truncated/HTML-sized payload reports size mismatch', async () => {
    const sb = loadSpeaker(async () => ({
      ok: true, status: 200,
      headers: { get: () => 'application/octet-stream' },
      arrayBuffer: async () => new ArrayBuffer(1200),
    }));
    const res = await sb.init(entry);
    expect(res.type).toBe('unavailable');
    expect(res.reason).toMatch(/size mismatch/);
  });
});

describe('SAM3 / ASR fail closed with honest reasons', () => {
  test('SAM3 asset probe treats SPA HTML 200 as absent', async () => {
    const { probeSam3ModelAsset, probeSam3Runtime } = await import('../src/sam3_integration/runtime.js');
    const htmlFetch = async () => ({
      ok: true, status: 200, headers: { get: () => 'text/html; charset=utf-8' },
    });
    await expect(probeSam3ModelAsset('/app/models/sam3/model.onnx', htmlFetch))
      .resolves.toMatchObject({ present: false, reason: 'spa-html-fallback' });
    const binFetch = async () => ({
      ok: true, status: 200, headers: { get: () => 'application/octet-stream' },
    });
    await expect(probeSam3ModelAsset('/app/models/sam3/model.onnx', binFetch))
      .resolves.toMatchObject({ present: true });
    const rt = probeSam3Runtime(globalThis);
    expect(rt.status).not.toBe('ready');
    expect(rt.reasons).toContain('sam3-weights-not-shipped');
    expect(rt.modelAsset.present).toBe(false);
  });

  test('ASR pinned-not-hosted refuses before fetch and fabricates nothing', async () => {
    const { loadAsrModelFiles, createAsrEngine, ASR_MANIFEST } = require('../src/core/AsrWorkerCore.js');
    expect(ASR_MANIFEST['moonshine-tiny-en'].hosted).toBe(false);
    let fetches = 0;
    await expect(loadAsrModelFiles('moonshine-tiny-en', {
      fetchFn: async () => { fetches++; throw new Error('must not fetch'); },
    })).rejects.toThrow(/pinned-not-hosted.*not hosted same-origin/);
    expect(fetches).toBe(0);
    const eng = createAsrEngine({
      ort: { InferenceSession: { create: async () => ({}) } },
      enabled: true,
      fetchFn: async () => { fetches++; throw new Error('must not fetch'); },
    });
    const st = await eng.init();
    expect(st.status).toBe('unavailable');
    expect(st.reason).toMatch(/not hosted/);
    expect(fetches).toBe(0);
    await expect(eng.transcribeBranch(new Float32Array(16000), 16000, {}))
      .resolves.toMatchObject({ status: 'unavailable', segments: [] });
  });
});

describe('dead worklets are guarded, not probed or loaded', () => {
  test('debug menu/audit no longer health-probe dsp-processor', () => {
    const menu = read('public/app/debug-menu.js');
    const audit = read('public/app/debug-audit.js');
    expect(menu).not.toContain("checkWorker('./dsp-processor.js'");
    expect(menu).toMatch(/dsp-processor \(retired\)/);
    expect(audit).not.toMatch(/checkFile\(18, '\.\/dsp-processor\.js'/);
    expect(audit).toMatch(/dsp-processor\.js retired/);
  });

  test('voice-isolate-processor throws by design; nothing loads either dead worklet', () => {
    const vip = read('public/app/voice-isolate-processor.js');
    expect(vip).toMatch(/throw new Error/);
    expect(vip).toMatch(/retired/);
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p) : (e.name.endsWith('.js') ? [p] : []);
    });
    const loaders = [...walk(path.join(ROOT, 'public/app')), ...walk(path.join(ROOT, 'src'))]
      .filter((p) => !p.endsWith('voice-isolate-processor.js') && !p.endsWith('dsp-processor.js'))
      .filter((p) => /addModule\([^)]*(dsp-processor|voice-isolate-processor)/.test(fs.readFileSync(p, 'utf8')));
    expect(loaders).toEqual([]);
  });

  test('manifest pins: BSRNN default shipped+pinned; placeholders unpinned+unshipped', () => {
    const { MODEL_MANIFEST } = require('../src/core/ModelManifest.js');
    expect(MODEL_MANIFEST.bsrnn_vocals.shipped).not.toBe(false);
    expect(MODEL_MANIFEST.bsrnn_vocals.sha256).toMatch(/^[0-9a-f]{64}$/);
    for (const id of ['bsrnn_complex', 'sam_audio', 'universal_separator']) {
      expect(MODEL_MANIFEST[id].sha256).toBeNull();
      expect(MODEL_MANIFEST[id].shipped).toBe(false);
    }
    for (const id of ['demucs', 'ecapa_tdnn']) {
      expect(MODEL_MANIFEST[id].sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(MODEL_MANIFEST[id].shipped).toBe(false);
    }
  });
});
