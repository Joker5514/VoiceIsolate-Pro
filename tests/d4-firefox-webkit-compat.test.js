/**
 * D4 static pins: Firefox/WebKit compatibility gaps that unit tests can hold
 * without claiming a Safari device run.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('D4 Firefox/WebKit compatibility pins', () => {
  test('decode resume timeout is best-effort and duration probe uses callback+promise decode', () => {
    const src = read('src/pipeline/media-decode.js');
    expect(src).toMatch(/resumeAudioContextForDecode/);
    expect(src).toMatch(/stateBefore === 'suspended'/);
    expect(src).toMatch(/decodeAudioDataCompat/);
    expect(src).toMatch(/await resumeAudioContextForDecode\(ctx, signal\)/);
    expect(src).toMatch(/decodeAudioDataCompat\(ctx, bytes\.slice\(0\)\)/);
    expect(src).not.toMatch(/ctx\.decodeAudioData\(bytes\.slice\(0\)\)/);
    expect(src).toMatch(/mediaElementCanPlay/);
    expect(src).toMatch(/canPlayType/);
  });

  test('service worker fetches by URL so WebKit worker scripts are not rewritten to 503', () => {
    const sw = read('public/app/sw.js');
    expect(sw).toMatch(/fetch\(url\.href/);
    expect(sw).not.toMatch(/fetch\(request, \{ cache: 'no-cache' \}/);
  });

  test('dev server pins application/wasm for public wasm responses', () => {
    const server = read('server.js');
    expect(server).toMatch(/filePath\.endsWith\('\.wasm'\)/);
    expect(server).toMatch(/Content-Type', 'application\/wasm'/);
  });

  test('compat smoke and docs keep unverified browsers labeled', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['test:browser-compat']).toBe('node scripts/browser-compat-smoke.cjs');
    expect(pkg.scripts['pretest:browser-compat']).toBe('playwright install chromium firefox webkit');
    const smoke = read('scripts/browser-compat-smoke.cjs');
    expect(smoke).toMatch(/not a Safari device run/);
    expect(smoke).toMatch(/WAV decode unverified/);
    expect(smoke).toMatch(/allow-missing-browsers/);
    expect(smoke).toMatch(/browser\.close/);
    expect(smoke).toMatch(/clearTimeout/);
    const matrix = read('docs/guides/DEVICE_TEST_MATRIX.md');
    expect(matrix).toMatch(/Safari devices, listening, and full upload→Process→export journeys remain unverified/);
    expect(matrix).not.toMatch(/Firefox \/ Safari \(desktop \+ mobile web\).*never verified/);
  });

  test('shipping invariants stay in place', () => {
    const defaults = read('src/core/ml-defaults.js');
    expect(defaults).toMatch(/DEFAULT_ML_MODEL_IDS = Object\.freeze\(\['bsrnn_vocals'\]\)/);
    const htd = read('src/core/Htd11kSeparator.js');
    expect(htd).toMatch(/defaultEnabled: false/);
    expect(htd).toMatch(/optInKey: 'vip-htd11k-separation'/);
    const asr = read('src/core/AsrWorkerCore.js');
    expect(asr).toMatch(/ASR_OPT_IN_KEY = 'vip-asr-transcription'/);
    expect(asr).toMatch(/getItem\?\.\(ASR_OPT_IN_KEY\) === '1'/);
    const sortformer = read('src/core/SortformerDiarization.js');
    expect(sortformer).toMatch(/optInKey:'vip-sortformer-diarization'/);
  });
});
