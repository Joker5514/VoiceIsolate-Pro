/**
 * VIP-031 box 4: speaker labels stay clusters, and energy confidence is never
 * presented as identity certainty.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let classifySpeakerEvidence;
let SPEAKER_UNCERTAINTY_NOTE;

beforeAll(async () => {
  ({ classifySpeakerEvidence, SPEAKER_UNCERTAINTY_NOTE } = await import('../src/core/SpeakerUncertainty.js'));
});

describe('classifySpeakerEvidence', () => {
  test('empty detection makes no identity claim', () => {
    const result = classifySpeakerEvidence({ speakers: [], segments: [] });
    expect(result.level).toBe('none');
    expect(result.identityClaim).toBe(false);
    expect(result.note).toMatch(/Nothing here identifies a person/);
  });

  test('cluster labels stay weak even when energy confidence is high', () => {
    const result = classifySpeakerEvidence({
      speakers: [{ speakerId: 'S1' }, { speakerId: 'S2' }],
      segments: [
        { speakerId: 'S1', confidence: 0.96 },
        { speakerId: 'S2', confidence: 0.94 },
      ],
      method: 'kmeans',
    });
    expect(result.level).toBe('weak');
    expect(result.identityClaim).toBe(false);
    expect(result.note).toBe(SPEAKER_UNCERTAINTY_NOTE);
    expect(result.reasons).toEqual(expect.arrayContaining([
      'cluster-label-not-identity',
      'energy-confidence-not-identity',
      'no-calibrated-identity-model',
    ]));
  });

  test('an embedding method is still uncalibrated without labeled eval', () => {
    const result = classifySpeakerEvidence({
      speakers: [{ speakerId: 'S1' }],
      segments: [{ speakerId: 'S1', confidence: 0.7 }],
      method: 'onnx',
    });
    expect(result.identityClaim).toBe(false);
    expect(result.reasons).toContain('embedding-method-still-uncalibrated');
    expect(result.reasons).toContain('low-energy-confidence');
    expect(result.reasons).toContain('single-cluster-unverified');
  });

  test('null and empty confidence values are ignored, not treated as zero', () => {
    const result = classifySpeakerEvidence({
      speakers: [{ speakerId: 'S1' }, { speakerId: 'S2' }],
      segments: [
        { speakerId: 'S1', confidence: 0.96 },
        { speakerId: 'S1', confidence: null },
        { speakerId: 'S2', confidence: '' },
        { speakerId: 'S2' },
      ],
      method: 'kmeans',
    });
    expect(result.meanEnergyConfidence).toBeCloseTo(0.96);
    expect(result.reasons).not.toContain('low-energy-confidence');
  });

  test('out-of-range confidence is clamped to 0..1 before averaging', () => {
    const result = classifySpeakerEvidence({
      speakers: [{ speakerId: 'S1' }, { speakerId: 'S2' }],
      segments: [
        { speakerId: 'S1', confidence: 1.4 },
        { speakerId: 'S2', confidence: -0.5 },
      ],
      method: 'kmeans',
    });
    expect(result.meanEnergyConfidence).toBeCloseTo(0.5);
    expect(result.identityClaim).toBe(false);
    expect(result.reasons).toContain('low-energy-confidence');
  });
});

describe('speaker uncertainty is visible on both shells', () => {
  test('Landing speaker status uses the shared uncertainty note', () => {
    const landing = read('public/landing.js');
    expect(landing).toContain("from '/src/core/SpeakerUncertainty.js'");
    expect(landing).toContain('speakerControls.render(speakers, { segments, method })');
    expect(landing).toContain('uncertainty.note');
    expect(read('public/index.html')).toContain('Labels are not verified identities');
  });

  test('Engineer Voice Matrix no longer prints energy confidence as a percent identity', () => {
    const ec = read('public/app/engineer-console.js');
    expect(ec).toContain("from '/src/core/SpeakerUncertainty.js'");
    expect(ec).toContain('uncertainty.note');
    expect(ec).not.toMatch(/Math\.round\(s\.conf \* 100\)/);
  });

  test('engineer-console top-level import loads as a module under strict CSP', () => {
    // B1 (#1073): engineer-boot.js is a same-origin module script and
    // dynamic-imports engineer-console.js, so its top-level
    // /src/core/SpeakerUncertainty.js import is a module import covered by
    // script-src 'self' — not an inline/classic script needing unsafe-inline.
    const boot = read('public/app/engineer-boot.js');
    expect(boot).toContain("import('./engineer-console.js')");
    const html = read('public/app/index.html');
    expect(html).toContain('<script type="module" src="./engineer-boot.js"></script>');
    const headers = read('server/securityHeaders.js');
    const scriptSrc = headers.match(/"script-src [^"]*"/)?.[0] || '';
    expect(scriptSrc).toContain(`"script-src 'self'`);
    expect(scriptSrc).not.toContain("'unsafe-inline'");
  });
});
