'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('Dec 20 100% fixes', () => {
  test('no SPA catch-all soft-404s assets/api/health/unknown paths', () => {
    // Dec 26 2026: catch-all removed entirely (static multi-page site, no
    // client routing); unknown paths serve public/404.html with a real 404.
    const cfg = JSON.parse(read('vercel.json'));
    const catchAll = (cfg.rewrites || []).find((r) => r.destination === '/index.html');
    expect(catchAll).toBeUndefined();
    expect(read('public/404.html')).toMatch(/404/);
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
