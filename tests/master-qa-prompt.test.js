/**
 * tests/master-qa-prompt.test.js — issue #790: the master QA prompt must
 * describe the shipping product. Facts are pinned to package.json, the
 * slider registry inventory, and the shipped model directory so the prompt
 * cannot silently go stale again.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(ROOT, 'docs/guides/MASTER_QA_PROMPT.md'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

describe('master QA prompt reflects the shipping product (#790)', () => {
  test('names the current package version', () => {
    expect(doc).toContain(`VoiceIsolate Pro ${pkg.version}`);
  });

  test('states the upload-only, no-microphone contract', () => {
    expect(doc).toMatch(/Upload-only, 100% local processing/);
    expect(doc).toMatch(/no microphone or\s+live-input mode/i);
    expect(doc).toMatch(/never request microphone permission/i);
    expect(doc).toMatch(/Live-Mix.*post-separation playback/s);
    expect(doc).toMatch(/never re-trigger ML\s+inference/);
  });

  test('states the 67-control Engineer registry truth', () => {
    expect(doc).toMatch(/67 registry controls/);
    expect(doc).toMatch(/66 range sliders plus\s+Whisper Mode/);
    expect(doc).toMatch(/SLIDER_REGISTRY/);
  });

  test('names canonical runtime paths', () => {
    expect(doc).toContain('src/workers/GateProcessor.js');
    expect(doc).toContain('src/workers/DeEsserProcessor.js');
    expect(doc).toContain('src/workers/MLWorker.js');
    expect(doc).toContain('/app/models/*.onnx');
  });

  test('lists exactly the shipped ONNX models', () => {
    const shipped = fs.readdirSync(path.join(ROOT, 'public/app/models'))
      .filter((f) => f.endsWith('.onnx'))
      .sort();
    expect(shipped.length).toBeGreaterThan(0);
    for (const model of shipped) {
      expect(doc).toContain(model);
    }
    const mentioned = [...doc.matchAll(/`([a-z0-9_]+\.onnx)`/g)].map((m) => m[1]);
    expect([...new Set(mentioned)].sort()).toEqual(shipped);
  });

  test('contains none of the stale prompt claims', () => {
    const stale = [
      /52 sliders?/i,
      /Live Mode ACTIVE/i,
      /demucs_v4_1/i,
      /\/worklets\/dsp-processor\.js/i,
      /getUserMedia/i,
      /bsrnn\.onnx/i,
    ];
    for (const pattern of stale) {
      expect(doc).not.toMatch(pattern);
    }
  });

  test('points at the synthetic QA pack and its honesty bounds', () => {
    expect(doc).toContain('node scripts/quality/generate-qa-audio-pack.cjs');
    expect(doc).toMatch(/not the licensed evaluation corpus/i);
    expect(doc).toMatch(/not listening\s+evidence/i);
  });

  test('keeps owner/device items explicitly out of scope', () => {
    expect(doc).toMatch(/Blinded listening comparisons/);
    expect(doc).toMatch(/Android signing\/Play submission/);
    expect(doc).toMatch(/Windows code\s+signing\/publishing/);
    expect(doc).toMatch(/CI billing health/);
  });
});
