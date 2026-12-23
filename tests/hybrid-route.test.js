const { analyzeHybridRoute, normalizeRouteMode } = require('../src/core/HybridRoute.js');
const fs = require('fs'); const path = require('path');
const SR = 48000, N = SR * 2;
const tone = (hz, amp, phase = 0) => Float32Array.from({ length: N },
  (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR + phase));
const mix = (...cs) => Float32Array.from({ length: N }, (_, i) => cs.reduce((a, c) => a + c[i], 0));
let seed = 42; const noise = (amp) => Float32Array.from({ length: N },
  () => amp * (((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x40000000) - 1));

test('stereo music -> HTD candidate, effective only with opt-in', () => {
  const L = mix(tone(110, .2), tone(440, .15), tone(880, .1));
  const R = mix(tone(165, .2, 1), tone(550, .15, 2), tone(990, .1, 3));
  const r = analyzeHybridRoute([L, R], SR, { mode: 'auto', htdOptIn: false });
  expect(r.features.channels).toBe(2);
  expect(r.features.stereoCorr).toBeLessThan(0.98);
  expect(r.lane).toBe('htd11k');
  expect(r.effectiveLane).toBe('bsrnn'); // model not bundled / opt-in off
  expect(analyzeHybridRoute([L, R], SR, { mode: 'auto', htdOptIn: true }).effectiveLane).toBe('htd11k'); // attempted lane; worker falls back loud if model absent
});
test('mono camera speech never auto-routes to HTD', () => {
  const r = analyzeHybridRoute([mix(tone(200, .05), noise(.02))], SR, { mode: 'auto', htdOptIn: true });
  expect(r.lane).toBe('bsrnn'); expect(r.reason).toMatch(/mono/);
});
test('dual-mono and quiet noisy stereo stay safe', () => {
  const m = mix(tone(220, .1), noise(.03));
  expect(analyzeHybridRoute([m, m], SR, { htdOptIn: true }).lane).toBe('bsrnn');
  expect(analyzeHybridRoute([noise(.2), noise(.2)], SR, { htdOptIn: true }).lane).toBe('bsrnn');
  expect(analyzeHybridRoute([tone(440, .001), tone(660, .001)], SR, { htdOptIn: true }).lane).toBe('bsrnn');
});
test('overrides: music forces candidate, speech-noise forces safe, bad mode = auto', () => {
  const m = tone(200, .1);
  expect(analyzeHybridRoute([m], SR, { mode: 'music', htdOptIn: true }).effectiveLane).toBe('bsrnn'); // mono never HTD, even override
  expect(analyzeHybridRoute([tone(110, .2), tone(165, .2)], SR,
    { mode: 'speech-noise', htdOptIn: true }).lane).toBe('bsrnn');
  expect(normalizeRouteMode('bogus')).toBe('auto');
});
test('wiring: StemSeparation analyzes + cache-keys route, UI toggle persisted', () => {
  const root = path.join(__dirname, '..');
  const stem = fs.readFileSync(path.join(root, 'src/pipeline/StemSeparation.js'), 'utf8');
  expect(stem).toMatch(/analyzeHybridRoute/); expect(stem).toMatch(/routeRevision/);
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  for (const id of ['routeAutoBtn', 'routeMusicBtn', 'routeSpeechBtn']) expect(html).toContain(id);
  const landing = fs.readFileSync(path.join(root, 'public/landing.js'), 'utf8');
  expect(landing).toMatch(/vip-route-mode/); expect(landing).toMatch(/addEventListener\('click'/);
  const worker = fs.readFileSync(path.join(root, 'src/workers/MLWorker.js'), 'utf8');
  expect(worker).toMatch(/runHtdAttempt/); expect(worker).toMatch(/BSRNN fallback/);
});
