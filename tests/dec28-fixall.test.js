/**
 * Dec 28 2026 swarm-audit fix-all regression pack.
 *
 * 1. ORT/Three vendored divergence killed by pinning package.json to the
 *    shipped blobs (ORT 1.25.1 / three 0.184.0, byte-identical to the
 *    installed packages) + setup-script version guards that fail the
 *    install on any future package-only bump. Capacitor cli/ios aligned
 *    with core/android (8.7.2 at Dec 28; 9.2.1 since Jan 1 2027 migration).
 * 2. Retention guard: null retention blends 0.5 (no fail-open), faint band
 *    (gap..gap+6 dB) counts at half weight, uniform loss beyond -6 dB is
 *    penalized by an absolute floor.
 * 3. Anti-phase attenuation floor: magnitude scaling preserves enh phase,
 *    so a phase-flipped crushed bin still lands on the -15 dB floor.
 * 4. MLWorker queue: stale-generation waiters abort, queue wait bounded.
 * 5. Tablet 641-1199px: field nav shown, transport lifted above it in
 *    ui-overhaul (overrides layer); dead consensus lift deleted.
 * 6. Semgrep native pinned CLI; eslint upload-sarif SHA-pinned.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let Gtcrn;
beforeAll(async () => {
  Gtcrn = await import('../src/core/GtcrnEnhancer.js');
});

describe('1. vendored ORT/Three pins match shipped blobs', () => {
  const pkg = JSON.parse(read('package.json'));

  test('package.json pins exact shipped versions, Capacitor aligned 9.2.1', () => {
    expect(pkg.dependencies['onnxruntime-web']).toBe('1.25.1');
    expect(pkg.dependencies.three).toBe('0.184.0');
    expect(pkg.dependencies['@capacitor/core']).toBe('^9.2.1');
    expect(pkg.devDependencies['@capacitor/android']).toBe('^9.2.1');
    expect(pkg.devDependencies['@capacitor/cli']).toBe('^9.2.1');
    expect(pkg.devDependencies['@capacitor/ios']).toBe('^9.2.1');
  });

  test('setup scripts guard against package-only bumps', () => {
    expect(read('scripts/setup-ort.js')).toContain("VENDORED_ORT_VERSION = '1.25.1'");
    expect(read('scripts/setup-ort.js')).toMatch(/installed onnxruntime-web .* != vendored/);
    expect(read('scripts/setup-three.js')).toContain("VENDORED_THREE_VERSION = '0.184.0'");
    expect(read('scripts/setup-three.js')).toMatch(/installed three .* != vendored/);
  });

  test('vendored blobs byte-match the pinned installed packages', () => {
    const pairs = [
      ['public/lib/ort.min.js', 'node_modules/onnxruntime-web/dist/ort.min.js'],
      ['public/lib/ort-wasm-simd-threaded.wasm', 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'],
      ['public/lib/three.module.min.js', 'node_modules/three/build/three.module.min.js'],
      ['public/lib/three.core.min.js', 'node_modules/three/build/three.core.min.js'],
    ];
    for (const [vendored, installed] of pairs) {
      const a = fs.readFileSync(path.join(ROOT, vendored));
      const b = fs.readFileSync(path.join(ROOT, installed));
      expect(a.equals(b)).toBe(true);
    }
  });
});

describe('2. retention guard: null, faint band, absolute floor', () => {
  const SR = 48000;
  const F = Math.round(SR * 0.05);
  const mk = (energies) => {
    const out = new Float32Array(energies.length * F);
    energies.forEach((e, f) => {
      const amp = Math.sqrt(e);
      for (let i = 0; i < F; i++) out[f * F + i] = amp * ((i % 2) ? 1 : -1);
    });
    return out;
  };

  test('null/non-finite retention blends gently, never full wet', () => {
    expect(Gtcrn.computeCascadeBlendWeight(null)).toBe(0.5);
    expect(Gtcrn.computeCascadeBlendWeight(undefined)).toBe(0.5);
    expect(Gtcrn.computeCascadeBlendWeight(NaN)).toBe(0.5);
    expect(Gtcrn.GTCRN_CASCADE_DEFAULTS.unknownRetentionBlendWeight).toBe(0.5);
    const worker = read('src/workers/MLWorker.js');
    expect(worker).toContain('unknownBlendWeight: cascadeDefaults.unknownRetentionBlendWeight');
    expect(worker).not.toMatch(/retentionPct != null && typeof self\.vipGtcrn\.computeCascadeBlendWeight/);
  });

  test('faint-band frames destroyed drag retention down', () => {
    // gap=0.001 (40 frames), faint=0.0025 (gap+4 dB, 30 frames, inside the
    // old blind spot), loud=1 (30 frames). Cascade keeps loud, eats faint.
    const preE = [...Array(30).fill(1), ...Array(30).fill(0.0025), ...Array(40).fill(0.001)];
    const postE = [...Array(30).fill(1), ...Array(30).fill(0), ...Array(40).fill(0)];
    const pct = Gtcrn.cascadeRetentionPct(mk(preE), mk(postE), SR);
    // Old guard (strong frames only) scored this ~100. Half-weighted faint
    // destruction: (30*1 + 15*0) / 45 = 66.7 -> blend < 0.5, not full wet.
    expect(pct).toBeLessThan(75);
    expect(Gtcrn.computeCascadeBlendWeight(pct)).toBeLessThan(0.5);
  });

  test('uniform destruction beyond -6 dB trips the absolute floor', () => {
    const preE = [...Array(30).fill(1), ...Array(30).fill(0.01), ...Array(40).fill(0.001)];
    const guttedE = preE.map((e) => e * 0.01); // uniform -20 dB energy
    const pct = Gtcrn.cascadeRetentionPct(mk(preE), mk(guttedE), SR);
    expect(pct).toBeLessThan(Gtcrn.GTCRN_CASCADE_DEFAULTS.retentionFloorPct);
    // Uniform -6 dB (dry-anchor range) still scores high.
    const gentleE = preE.map((e) => e * 0.25);
    expect(Gtcrn.cascadeRetentionPct(mk(preE), mk(gentleE), SR)).toBeGreaterThan(95);
  });
});

describe('3. anti-phase attenuation floor', () => {
  test('phase-flipped crushed bins still land on the -15 dB floor', async () => {
    const SR = 16000;
    const n = SR * 2;
    const clean = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      clean[i] = 0.2 * Math.sin(2 * Math.PI * 440 * t)
        + 0.1 * Math.sin(2 * Math.PI * 1200 * t);
    }
    const mockOrt = {
      Tensor: class {
        constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
        dispose() {}
      },
    };
    const antiPhaseSession = {
      async run(feeds) {
        const inp = feeds.mix.data;
        const out = new Float32Array(inp.length);
        for (let i = 0; i < inp.length; i++) out[i] = inp[i] * -0.005; // crush + flip
        return {
          enh: new mockOrt.Tensor('float32', out, [1, 257, 1, 2]),
          conv_cache_out: new mockOrt.Tensor('float32', new Float32Array(feeds.conv_cache.data.length), [2, 1, 16, 16, 33]),
          tra_cache_out: new mockOrt.Tensor('float32', new Float32Array(feeds.tra_cache.data.length), [2, 3, 1, 1, 16]),
          inter_cache_out: new mockOrt.Tensor('float32', new Float32Array(feeds.inter_cache.data.length), [2, 1, 33, 16]),
        };
      },
    };
    const enh = new Gtcrn.GtcrnEnhancer({
      ort: mockOrt, session: antiPhaseSession, mix: 1, targetRms: 0, attenLimDb: 15,
    });
    const out = await enh.enhance(clean, { sampleRate: SR });
    const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
    // Old interpolation toward input cancelled through near-zero here.
    expect(rms(out) / rms(clean)).toBeGreaterThan(0.12);
  });
});

describe('4. MLWorker queue abandon guard', () => {
  const worker = read('src/workers/MLWorker.js');

  test('stale-generation waiters abort instead of running', () => {
    expect(worker).toMatch(/_runQueueGeneration\[key\] \|\| 0\) !== generation/);
    expect(worker).toContain('queue generation abandoned (hung predecessor)');
  });

  test('queue wait is bounded and abandons without quarantining waiter session', () => {
    expect(worker).toMatch(/withTimeout\(prev, sessionRunTimeoutMs\(sessionKey\) \* 4/);
    expect(worker).toContain('abandonHungInferenceRuns(sessionKey, { quarantine: false })');
  });
});

describe('5. tablet nav/transport + dead consensus rule', () => {
  const overhaul = read('public/app/ui-overhaul.css');
  const consensus = read('public/consensus-redesign.css');

  test('transport lifts above field nav across <=1199.98px, nav shown', () => {
    const band = overhaul.slice(overhaul.indexOf('@media (max-width: 1199.98px) {\n  html body.eng-console aside'));
    expect(band).toMatch(/details#section-transport\.card\.transport-card\.pac \{[\s\S]*?bottom: calc\(var\(--vip-field-nav-h\)/);
    expect(band).toMatch(/nav#psFieldNav\.ps-field-nav \{[\s\S]*?display: grid;/);
    expect(overhaul).toMatch(/--vip-dock-reserve: 308px/);
  });

  test('dead consensus transport lift is deleted', () => {
    expect(consensus).not.toMatch(/body\.eng-console #section-transport\.transport-card\{bottom:/);
    expect(consensus).toContain('owned by ui-overhaul.css');
  });
});

describe('6. semgrep native + eslint pin', () => {
  test('semgrep workflow uses pinned native CLI, no deprecated action', () => {
    const wf = read('.github/workflows/semgrep.yml');
    expect(wf).not.toContain('uses: returntocorp/semgrep-action');
    expect(wf).toMatch(/pip install semgrep==\d+\.\d+\.\d+/);
    expect(wf).toContain('semgrep ci --sarif-output=semgrep.sarif');
    expect(wf).toMatch(/upload-sarif@[0-9a-f]{40} # v\d/);
  });

  test('eslint workflow upload-sarif is SHA-pinned', () => {
    const wf = read('.github/workflows/eslint.yml');
    expect(wf).toMatch(/upload-sarif@[0-9a-f]{40} # v\d/);
    expect(wf).not.toContain('upload-sarif@v4');
  });
});
