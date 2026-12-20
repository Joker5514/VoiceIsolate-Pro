'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('Dec 20 100% fixes', () => {
  test('SPA rewrite does not soft-404 assets/api/health', () => {
    const cfg = JSON.parse(read('vercel.json'));
    const re = new RegExp('^' + cfg.rewrites[0].source + '$');
    for (const p of ['/api/nope', '/health', '/app/nope.js', '/app/models/x.onnx', '/src/x.js', '/landing.js', '/manifest.json'])
      expect(re.test(p)).toBe(false);
    expect(re.test('/about')).toBe(true);
  });
  test('app viewport-fit cover for notched phones', () => {
    expect(read('public/app/index.html')).toContain('viewport-fit=cover');
  });
  test('notarize bundle id matches electron-builder appId', () => {
    expect(read('electron/notarize.cjs')).toContain('com.voiceisolatepro.app');
    expect(read('electron/electron-builder.yml')).toContain('appId: com.voiceisolatepro.app');
  });
  test('release build does not fire on every main push', () => {
    const y = read('.github/workflows/release-build.yml');
    expect(y).not.toMatch(/branches:\s*\n\s*- main/);
    expect(y).toContain("tags:");
  });
  test('speaker session cache key includes ONNX opt-in and reset clears cache', () => {
    const s = read('src/pipeline/SpeakerDetectionSession.js');
    expect(s).toContain("onnxOptIn ? 'onnx' : 'kmeans'");
    expect(s).toMatch(/reset\(\) \{\s*\n\s*this\._cache = null;/);
  });
});
