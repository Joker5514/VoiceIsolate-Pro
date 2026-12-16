/**
 * Hum-removal gating contract.
 *
 * humRemoval is preset-only: it must reach MLWorker via
 * processingConfig.spectral, key the stem-cache revision, default to
 * enabled (85, historical detection-gated behavior), and an explicit 0
 * must opt out in the worker gate.
 */
'use strict';

const fs = require('fs');
const path = require('path');

let Schema;
beforeAll(async () => {
  Schema = await import('../src/core/ParameterSchema.js');
});

describe('humRemoval wiring', () => {
  test('is a spectral, worker-only param defaulting to enabled', () => {
    expect(Schema.ML_SPECTRAL_PARAM_IDS).toContain('humRemoval');
    expect(Schema.WORKER_ONLY_SPECTRAL_IDS.has('humRemoval')).toBe(true);
    expect(Schema.buildMlProcessingConfig({}).spectral.humRemoval).toBe(85);
    expect(Schema.buildMlProcessingConfig({ humRemoval: 0 }).spectral.humRemoval).toBe(0);
    expect(Schema.buildMlProcessingConfig({ humRemoval: 999 }).spectral.humRemoval).toBe(100);
  });

  test('toggling humRemoval changes the processing revision (cache key)', () => {
    const on = Schema.buildMlProcessingConfig({ humRemoval: 85 });
    const off = Schema.buildMlProcessingConfig({ humRemoval: 0 });
    expect(off.revision).not.toBe(on.revision);
    const diff = Schema.diffProcessingConfig(on, off);
    expect(diff.changed['spectral.humRemoval']).toEqual([85, 0]);
  });

  test('MLWorker gates the hum stage on explicit 0/false, undefined stays enabled', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/workers/MLWorker.js'), 'utf8');
    expect(src).toContain('const humAmt = Number(processingConfig?.spectral?.humRemoval);');
    expect(src).toContain('if (humEnabled && typeof self.removeMainsHum === \'function\')');
    // Gate semantics mirror: 0/false off, undefined/positive on.
    const gate = (cfg) => {
      const humAmt = Number(cfg?.spectral?.humRemoval);
      return cfg?.humRemoval !== false
        && cfg?.spectral?.humRemoval !== false
        && (!Number.isFinite(humAmt) || humAmt > 0);
    };
    expect(gate(null)).toBe(true);
    expect(gate({})).toBe(true);
    expect(gate({ spectral: { humRemoval: 85 } })).toBe(true);
    expect(gate({ spectral: { humRemoval: 0 } })).toBe(false);
    expect(gate({ spectral: { humRemoval: false } })).toBe(false);
    expect(gate({ humRemoval: false })).toBe(false);
  });
});

describe('preset humRemoval defaults', () => {
  test('every calibrated preset keeps detection-gated hum enabled', async () => {
    const { CALIBRATED_ENGINEER_PRESETS } = await import('../src/core/PresetCalibration.js');
    for (const [name, preset] of Object.entries(CALIBRATED_ENGINEER_PRESETS)) {
      expect([name, preset.humRemoval]).toEqual([name, 85]);
      expect(Schema.buildMlProcessingConfig(preset).spectral.humRemoval).toBe(85);
    }
  });
});
