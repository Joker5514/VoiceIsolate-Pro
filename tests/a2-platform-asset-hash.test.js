/**
 * A2 native parity prep: shared shell hashes must match across present trees.
 * Absent Android/Electron trees are reported, never treated as a match.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');

describe('A2 platform asset-hash parity', () => {
  test('hash script and version-sync stay wired', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts['assets:hash-parity']).toBe('node scripts/hash-platform-assets.mjs');
    expect(pkg.scripts['provenance:prep-report']).toBe('node scripts/provenance-prep-report.mjs');
    expect(pkg.scripts['version:check']).toMatch(/check-version-sync/);
    expect(pkg.scripts['android:verify']).toMatch(/verify-android-complete/);
    expect(pkg.scripts['provenance:validate:strict']).toMatch(/--strict/);
  });

  test('default Electron tree is a packaged unpack, never web build/', async () => {
    const { defaultTrees } = await import('../scripts/hash-platform-assets.mjs');
    const trees = defaultTrees(ROOT);
    expect(trees.web).toBe(path.join(ROOT, 'build'));
    expect(trees.electron).not.toBe(trees.web);
    if (!trees.electron) {
      const report = (await import('../scripts/hash-platform-assets.mjs')).comparePlatformAssetHashes(trees);
      expect(report.ok).toBe(false);
      expect(report.trees.electron.present).toBe(false);
    } else {
      expect(trees.electron.includes(`${path.sep}build`) || trees.electron.includes('vip-electron-asar-')).toBe(true);
    }
  });

  test('shared set covers the offline shell prepare/verify require (E2 refresh)', async () => {
    const { SHARED_ASSETS } = await import('../scripts/hash-platform-assets.mjs');
    // 16-file A2 set grew to the full prepare/verify shell; pin the gaps
    // that used to ship unchecked (landing.css, engineer-boot, ORT pair…).
    expect(SHARED_ASSETS).toHaveLength(49);
    expect(new Set(SHARED_ASSETS).size).toBe(SHARED_ASSETS.length);
    for (const rel of [
      'landing.css', 'transport-polish.css', 'app/engineer-boot.js',
      'app/slider-map.js', 'app/workflow-tier.js', 'app/whisper-hunter.js',
      'app/sw.js', 'app/style.css', 'app/workstation-premium.css',
      'app/models-manifest.json', 'fonts/Geist-Variable.woff2',
      'src/workers/GateProcessor.js', 'src/workers/Htd11kWorkerCore.js',
      'src/workers/SpeakerEmbeddingWorker.js', 'src/presentation/DspSlider.js',
      'lib/ort-wasm-simd-threaded.wasm', 'lib/ort-wasm-simd-threaded.mjs',
      'lib/ort-wasm-simd-threaded.jsep.mjs', 'lib/react-mini.js',
    ]) {
      expect(SHARED_ASSETS).toContain(rel);
    }
    // Android-only / deliberately excluded files never enter parity:
    // the offline marker, Demucs/SAM weights Android must not ship.
    for (const rel of SHARED_ASSETS) {
      expect(rel).not.toMatch(/vip-android\.json|demucs|sam_audio|\.onnx$/);
    }
    // Prepare + verify merge the same list, so the three cannot drift.
    for (const script of ['prepare-android-complete.mjs', 'verify-android-complete.mjs']) {
      const src = fs.readFileSync(path.join(ROOT, 'scripts', script), 'utf8');
      expect(src).toContain("import { SHARED_ASSETS } from './hash-platform-assets.mjs'");
      expect(src).toContain('...SHARED_ASSETS');
    }
  });

  test('prepare/verify required sets are literally SHARED_ASSETS, no hardcoded subset', async () => {
    const { SHARED_ASSETS } = await import('../scripts/hash-platform-assets.mjs');
    expect(SHARED_ASSETS).toHaveLength(49);
    // The required-set array in each Android script must be the shared
    // list itself (plus Android-only extras), never a second hand-copied
    // subset of it that can drift from the 49-entry parity set.
    const requiredArray = (script, name) => {
      const src = fs.readFileSync(path.join(ROOT, 'scripts', script), 'utf8');
      const match = src.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`));
      expect(match).not.toBeNull();
      return { src, body: match[1] };
    };
    const prepare = requiredArray('prepare-android-complete.mjs', 'REQUIRED_PATHS');
    const verify = requiredArray('verify-android-complete.mjs', 'REQUIRED');
    for (const { body } of [prepare, verify]) {
      expect(body).toContain('...SHARED_ASSETS');
      for (const rel of SHARED_ASSETS) {
        expect(body).not.toContain(`'${rel}'`);
        expect(body).not.toContain(`"${rel}"`);
      }
    }
    // Prepare's old REQUIRED_ORT subset is inside SHARED_ASSETS too.
    expect(prepare.src).not.toContain('REQUIRED_ORT');
    // Verify keeps only its Android-only marker beside the shared set.
    expect(verify.body).toContain("'vip-android.json'");
  });

  test('comparePlatformAssetHashes fails closed on a mismatched Android file', async () => {
    const { comparePlatformAssetHashes, SHARED_ASSETS } = await import('../scripts/hash-platform-assets.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-a2-hash-'));
    const web = path.join(dir, 'web');
    const android = path.join(dir, 'android');
    const write = (root, rel, body) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    };
    const files = SHARED_ASSETS;
    for (const rel of files) {
      write(web, rel, `web-${rel}`);
      write(android, rel, `web-${rel}`);
    }
    write(android, 'landing.js', 'tampered');
    const report = comparePlatformAssetHashes({ web, android, electron: web });
    expect(report.mismatches.some((m) => m.platform === 'android' && m.file === 'landing.js')).toBe(true);
    expect(report.ok).toBe(false);
    const digest = crypto.createHash('sha256').update('web-landing.js').digest('hex');
    expect(report.trees.web.files['landing.js']).toBe(digest);
  });

  test('identical web/Android/Electron trees pass; a dropped shared file fails', async () => {
    const { comparePlatformAssetHashes, SHARED_ASSETS } = await import('../scripts/hash-platform-assets.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-e2-hash-'));
    const trees = {};
    for (const name of ['web', 'android', 'electron']) {
      trees[name] = path.join(dir, name);
      for (const rel of SHARED_ASSETS) {
        const abs = path.join(trees[name], rel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, `shared-${rel}`);
      }
    }
    expect(comparePlatformAssetHashes(trees).ok).toBe(true);
    fs.unlinkSync(path.join(trees.android, 'app/engineer-boot.js'));
    const report = comparePlatformAssetHashes(trees);
    expect(report.ok).toBe(false);
    expect(report.missing).toContainEqual({ platform: 'android', file: 'app/engineer-boot.js' });
  });

  test('electron asar extraction failure reason is surfaced, never a match', async () => {
    const { comparePlatformAssetHashes } = await import('../scripts/hash-platform-assets.mjs');
    const report = comparePlatformAssetHashes({
      web: null,
      android: null,
      electron: null,
      electronMeta: { asar: '/tmp/app.asar', reason: 'asar-extract-failed' },
    });
    expect(report.ok).toBe(false);
    expect(report.missing.some(
      (m) => m.platform === 'electron' && m.file === '*' && m.reason === 'asar-extract-failed',
    )).toBe(true);
  });

  test('strict provenance still fails closed on stale or unknown status', async () => {
    const { validateProvenanceFile } = await import('../scripts/validate-release-provenance.mjs');
    const result = validateProvenanceFile(path.join(ROOT, 'docs/releases/release-provenance.json'), {
      strict: true,
      root: ROOT,
    });
    expect(result.ok).toBe(false);
    expect(result.strictFailures.length).toBeGreaterThan(0);
    expect(result.strictFailures.every((f) => /unknown|stale/.test(f.message))).toBe(true);
  });
});
