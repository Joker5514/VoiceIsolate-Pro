'use strict';

/**
 * Uncached extreme-spectral fallback.
 *
 * `_applyExtremeSpectralOffline` takes `hop`. When `_extremeNoiseProfile` is
 * still null it must track the floor with that hop. The previous call passed
 * `HOP`, which is only in scope at the caller, so this path threw
 * ReferenceError before any floor existed.
 */
const fs = require('fs');
const path = require('path');

const appJs = fs.readFileSync(path.join(__dirname, '../public/app/app.js'), 'utf8');

function extractBlock(source, signature) {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error(`missing ${signature}`);
  const brace = source.indexOf('{', start);
  let i = brace;
  let depth = 0;
  let quote = null;
  while (i < source.length) {
    const c = source[i];
    if (quote) {
      if (c === '\\') { i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; i += 1; continue; }
    if (c === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl < 0 ? source.length : nl;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 2;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
    i += 1;
  }
  throw new Error(`unbalanced ${signature}`);
}

const statesMatch = appJs.match(/const WHISPER_MODE_STATES = (\{[\s\S]*?\n\});/);
if (!statesMatch) throw new Error('WHISPER_MODE_STATES not found');
const WHISPER_MODE_STATES = new Function(`return (${statesMatch[1]});`)();

const methodSrc = extractBlock(
  appJs,
  '_applyExtremeSpectralOffline(mag, sr, p, halfN, fftSize, hop, DSP, frameStart'
);
const applyExtremeSpectralOffline = new Function(
  'WHISPER_MODE_STATES',
  `return function ${methodSrc};`
)(WHISPER_MODE_STATES);

const SR = 48000;
const FFT = 2048;
const HOP = 512;
const HALF_N = 128;

function frameOf(level) {
  return new Float32Array(HALF_N).fill(level);
}

function hostWith(profile) {
  const calls = [];
  const tracked = new Float32Array(HALF_N).fill(0.2);
  return {
    calls,
    tracked,
    _extremeNoiseProfile: profile,
    _extremeCircularMag: null,
    _extremeFrameIdx: 0,
    _extremeMaskGains: null,
    _extremeTunnelGains: null,
    _trackNoiseFloor(mag, sr, hop) {
      calls.push({ frames: mag.length, bins: mag[0].length, sr, hop });
      return tracked;
    },
    _median5() { return 0; },
  };
}

// crowdNull 100, everything else off. Crowd bins must use the tracked floor.
const PARAMS = {
  bassCrush: 0,
  musicKill: 0,
  crowdNull: 100,
  reverbStrip: 0,
  snrFloor: -120,
  whisperLift: 0,
  voiceTunnel: 0,
  whisperMode: 0,
};

describe('_applyExtremeSpectralOffline uncached noise floor', () => {
  test('tracks with the hop argument when the profile is null, then caches it', () => {
    expect(methodSrc).toMatch(
      /const noiseProfile = this\._extremeNoiseProfile \|\| this\._trackNoiseFloor\(mag, sr, hop\)/
    );
    expect(methodSrc).not.toMatch(/_trackNoiseFloor\(mag, sr, HOP\)/);

    const host = hostWith(null);
    const mag = [frameOf(1), frameOf(1)];
    expect(() => {
      applyExtremeSpectralOffline.call(host, mag, SR, PARAMS, HALF_N, FFT, HOP, null);
    }).not.toThrow();

    expect(host.calls).toEqual([
      { frames: 2, bins: HALF_N, sr: SR, hop: HOP },
    ]);
    expect(host._extremeNoiseProfile).toBe(host.tracked);

    const crowdLow = Math.round(200 / (SR / FFT));
    const crowdHigh = Math.round(2500 / (SR / FFT));
    // crowdOSF at 100% is 6; 1 - 6 * 0.2 is negative, so the floor clamp wins.
    expect(mag[0][crowdLow]).toBeCloseTo(0.005, 5);
    expect(mag[1][crowdHigh - 1]).toBeCloseTo(0.005, 5);
    expect(mag[0][1]).toBe(1);
    expect(mag[0][HALF_N - 1]).toBe(1);
  });

  test('does not rescan when a profile is already cached', () => {
    const cached = new Float32Array(HALF_N).fill(0.2);
    const host = hostWith(cached);
    const mag = [frameOf(1)];
    applyExtremeSpectralOffline.call(host, mag, SR, PARAMS, HALF_N, FFT, HOP, null);
    expect(host.calls).toEqual([]);
    expect(host._extremeNoiseProfile).toBe(cached);
    expect(mag[0][Math.round(200 / (SR / FFT))]).toBeCloseTo(0.005, 5);
  });
});
