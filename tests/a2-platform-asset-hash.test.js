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

  test('comparePlatformAssetHashes fails closed on a mismatched Android file', async () => {
    const { comparePlatformAssetHashes } = await import('../scripts/hash-platform-assets.mjs');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-a2-hash-'));
    const web = path.join(dir, 'web');
    const android = path.join(dir, 'android');
    const write = (root, rel, body) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    };
    const files = [
      'index.html', 'landing.js', 'landing-v3.css', 'ui-polish.css',
      'mobile-fit.css', 'stems-overhaul.css', 'app/index.html', 'app/app.js',
      'app/engineer-console.js', 'app/engineer-console.css',
      'app/premium-audio-control.css', 'app/signature-3d-visualizer.js',
      'app/ui-overhaul.css', 'src/workers/MLWorker.js', 'lib/ort.min.js',
      'lib/ort-wasm-simd-threaded.jsep.wasm',
    ];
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
