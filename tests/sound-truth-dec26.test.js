/**
 * Dec 26 sound-truth P0 regression pack (audit lane-sound S1-S5, S10).
 *
 *  S1 meters lie: speech frames were defined from the processed stem, so
 *     gating gaps read Voice 100 / Noise 0 / SNR clamp even with the
 *     whisper 100% removed. Speech is now defined from the ORIGINAL,
 *     clarity is retention-gated, destroyed speech warns.
 *  S2 GTCRN cascade: full-wet, unnormalized, default-on. Now mix<=0.65 +
 *     targetRms normalization + retention guard with BSRNN passthrough.
 *  S3 Engineer stack: whisper-confidence cut scaled by modeStrength
 *     (Light != Forensic), snrFloor units fixed (dBFS -> STFT magnitudes)
 *     with a faint-speech guard, speech-aware noise floor, narrowband
 *     focus-shelf bypass.
 *  S4/S5 loudness: export normalization to -16 LUFS / -1.5 dBTP ceiling;
 *     gate threshold relative to source level.
 *  S10 fixture: faint speech + continuous vehicle noise, 8 kHz-origin
 *     (band-limited <4 kHz) at about -41 dBFS.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

let Stats;
let Gtcrn;

beforeAll(async () => {
  Stats = await import('../src/core/SessionStats.js');
  Gtcrn = await import('../src/core/GtcrnEnhancer.js');
});

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
}

describe('S1 meters tell the truth', () => {
  test('whisper 100% removed: clarity drops, retention honest, warning fires', () => {
    // Audit repro shape: 30 loud-vowel frames kept, 30 faint-whisper frames
    // fully removed, 40 noise-gap frames gated. Old code: Voice 100.0,
    // Noise 0.0, SNR 60, retention 93.7.
    const Eo = []; const Ep = []; const Er = [];
    for (let i = 0; i < 30; i++) { Eo.push(1); Ep.push(1); Er.push(0); }
    for (let i = 0; i < 30; i++) { Eo.push(0.01); Ep.push(0); Er.push(0.01); }
    for (let i = 0; i < 40; i++) { Eo.push(0.001); Ep.push(0); Er.push(0.001); }
    const st = Stats.statsFromFrames(Eo, Ep, Er);
    expect(st.rawVoicePct).toBeGreaterThan(99); // the old lying number, kept for diagnosis
    expect(st.voicePct).toBeLessThanOrEqual(55); // retention-gated headline
    expect(st.clarityPct).toBe(st.voicePct);
    expect(st.speechRetentionPct).toBeLessThanOrEqual(55);
    expect(st.whisperRetentionPct).toBeLessThanOrEqual(55);
    expect(st.snrDb).toBeLessThanOrEqual(40); // defensible ceiling, not 60 clamp
    expect(st.destroyedSpeechWarning).toBe(true);
    expect(st.warning).toMatch(/Speech loss detected/);
  });

  test('speech kept (uniformly attenuated) does not warn and stays clear', async () => {
    const SR = 16000;
    const r = rng(5);
    const n = SR * 6;
    const s = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      s[i] = ((t % 1) < 0.55 ? 1 : 0) * 0.2 * r();
    }
    const p = Float32Array.from(s, (v) => v * 0.45);
    const rm = Float32Array.from(s, (v, i) => v - p[i]);
    const st = await Stats.computeStemStats(s, p, rm, SR);
    expect(st.voicePct).toBeGreaterThan(99);
    expect(st.speechRetentionPct).toBeGreaterThan(99);
    expect(st.destroyedSpeechWarning).toBe(false);
  });
});

describe('S2 GTCRN cascade gentleness + retention guard', () => {
  test('cascade defaults: mix <= 0.65, targetRms normalization on', () => {
    expect(Gtcrn.GTCRN_CASCADE_DEFAULTS.mix).toBeLessThanOrEqual(0.65);
    expect(Gtcrn.GTCRN_CASCADE_DEFAULTS.targetRms).toBeGreaterThan(0);
    expect(Gtcrn.GTCRN_CASCADE_DEFAULTS.retentionThresholdPct).toBeGreaterThan(0);
  });

  test('MLWorker constructs cascade with defaults and guards passthrough', () => {
    const w = fs.readFileSync(path.join(__dirname, '../src/workers/MLWorker.js'), 'utf8');
    const cascade = w.slice(w.indexOf('async function runGtcrnCascade'),
      w.indexOf('async function runVadTrimReport'));
    expect(cascade).toContain('GTCRN_CASCADE_DEFAULTS');
    expect(cascade).toContain('mix: cascadeDefaults.mix');
    expect(cascade).toContain('targetRms: cascadeDefaults.targetRms');
    expect(cascade).toContain('cascadeRetentionPct');
    expect(cascade).toContain('bsrnn-passthrough');
    expect(cascade).toContain('retention guard');
  });

  test('retention guard scores destroyed faint frames low, uniform gain high', () => {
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
    const preE = [...Array(30).fill(1), ...Array(30).fill(0.01), ...Array(40).fill(0.001)];
    const destroyedE = [...Array(30).fill(1), ...Array(30).fill(0), ...Array(40).fill(0)];
    const uniformE = preE.map((e) => e * 0.25);
    const destroyed = Gtcrn.cascadeRetentionPct(mk(preE), mk(destroyedE), SR);
    const uniform = Gtcrn.cascadeRetentionPct(mk(preE), mk(uniformE), SR);
    expect(destroyed).toBeLessThan(Gtcrn.GTCRN_CASCADE_DEFAULTS.retentionThresholdPct);
    expect(uniform).toBeGreaterThan(95);
  });

  test('targetRms gain clamp can lift a -41 dBFS stem to -20 dBFS', () => {
    const core = fs.readFileSync(path.join(__dirname, '../src/core/GtcrnEnhancer.js'), 'utf8');
    expect(core).toContain('Math.min(16, Math.max(0.25, this.targetRms / r))');
  });
});

function loadEngineer() {
  const source = fs.readFileSync(
    path.join(__dirname, '../src/workers/EngineerSpectralControls.js'), 'utf8');
  const self = {};
  vm.runInNewContext(source, { self, globalThis: self, Float32Array, Math, Number, Object });
  return self;
}

const GEO = Object.freeze({ fftSize: 4096, hop: 1024, bins: 2049, sampleRate: 48000 });
const BIN_HZ = GEO.sampleRate / GEO.fftSize;

function engineerConfig(spectral) {
  return { version: 1, revision: 'sound-truth-test', spectral };
}

/**
 * Frames: faint speech harmonics below 4 kHz + continuous low vehicle
 * noise, nothing above 8 kHz (8 kHz-origin narrowband), speech on/off.
 */
function narrowbandFrames({ frames = 80, speechMag = 0.35, noiseMag = 0.3 } = {}) {
  const r = rng(9);
  const out = [];
  for (let f = 0; f < frames; f++) {
    const on = (f % 20) < 12;
    const re = new Float32Array(GEO.bins);
    const im = new Float32Array(GEO.bins);
    const source = new Float32Array(GEO.bins);
    for (let k = 0; k < GEO.bins; k++) {
      const hz = k * BIN_HZ;
      let mag = 0;
      if (hz < 4000) {
        mag = noiseMag * Math.exp(-hz / 900) * (0.7 + Math.abs(r()));
        if (on && hz > 250 && hz < 3800) {
          const h = hz / 160;
          const near = Math.abs(h - Math.round(h));
          mag += speechMag * Math.exp(-near * near * 30) * Math.exp(-hz / 3000);
        }
      }
      const phase = r() * 2 * Math.PI;
      re[k] = mag * Math.cos(phase);
      im[k] = mag * Math.sin(phase);
      source[k] = mag;
    }
    out.push({ re, im, source });
  }
  return out;
}

function runEngineer(helper, spectral, frames) {
  const proc = helper.createEngineerFrameProcessor(engineerConfig(spectral), GEO);
  expect(proc).not.toBeNull();
  const gains = [];
  for (const fr of frames) {
    const before = Float32Array.from(fr.source);
    proc.applyFrame(fr.re, fr.im, fr.source, 0, false, 0, null);
    gains.push({ before, after: fr.re.map((v, k) => Math.hypot(v, fr.im[k])) });
  }
  return { proc, gains };
}

function bandGain(gains, loHz, hiHz, { speechOnly = false } = {}) {
  let inE = 0; let outE = 0;
  gains.forEach(({ before, after }, f) => {
    if (speechOnly && (f % 20) >= 12) return;
    for (let k = 0; k < GEO.bins; k++) {
      const hz = k * BIN_HZ;
      if (hz < loHz || hz > hiHz) continue;
      inE += before[k] * before[k];
      outE += after[k] * after[k];
    }
  });
  return inE > 0 ? Math.sqrt(outE / inE) : 0;
}

const VOICE_CLARITY = {
  nrAmount: 52, nrSensitivity: 48, nrSpectralSub: 35, nrFloor: -68,
  nrSmoothing: 32, voiceFocusLo: 100, voiceFocusHi: 4200,
  whisperLift: 8, whisperMode: 1, whisperClarity: 65,
  whisperSensitivity: 55, whisperThreshold: 50, snrFloor: -52,
};

describe('S3/S10 Engineer stack on faint narrowband speech', () => {
  test('Light whisper mode cuts faint bins far less than Forensic', () => {
    const helper = loadEngineer();
    const faint = () => narrowbandFrames({ speechMag: 0.1, noiseMag: 0.35 });
    const light = runEngineer(helper, { ...VOICE_CLARITY, whisperMode: 1, whisperLift: 0 }, faint());
    const forensic = runEngineer(helper, { ...VOICE_CLARITY, whisperMode: 3, whisperLift: 0 }, faint());
    const lightGain = bandGain(light.gains, 2500, 3800, { speechOnly: true });
    const forensicGain = bandGain(forensic.gains, 2500, 3800, { speechOnly: true });
    // Old stack: ~x0.23 combined on HF faint bins in both modes.
    expect(lightGain).toBeGreaterThan(forensicGain * 1.12); // measured ~1.17x on this fixture
    expect(lightGain).toBeGreaterThan(0.45);
    const dLight = light.proc.getGuardDiagnostics();
    const dForensic = forensic.proc.getGuardDiagnostics();
    expect(dLight.effectiveClarityFloor).toBeGreaterThan(dForensic.effectiveClarityFloor);
  });

  test('narrowband source: focus shelf does not cut the consonant octave, no HF boost', () => {
    const helper = loadEngineer();
    const { proc, gains } = runEngineer(helper, VOICE_CLARITY, narrowbandFrames());
    expect(proc.getGuardDiagnostics().narrowband).toBe(1);
    // 4.2-8 kHz is empty in the source; the pass must not boost it.
    expect(bandGain(gains, 4200, 8000)).toBe(0);
    // Speech band survives materially better than the old x0.23 stack.
    expect(bandGain(gains, 300, 3800, { speechOnly: true })).toBeGreaterThan(0.5);
  });

  test('snrFloor units: noise-only bins below floor are cut, speech-evidence bins protected', () => {
    const helper = loadEngineer();
    // crowdNull on activates the snrFloor term. Faint bins at STFT mag 0.35
    // are below the -52 dBFS floor in STFT units (2.56 at fft 4096): with
    // the old dead units nothing happened; now noise-only bins cut while
    // bins above their tracked noise floor (speech) are protected.
    const { gains } = runEngineer(helper,
      { ...VOICE_CLARITY, crowdNull: 60, whisperMode: 0, whisperLift: 0 },
      narrowbandFrames());
    const gapGain = bandGain(gains.filter((_, f) => (f % 20) >= 12), 300, 3800);
    const speechGain = bandGain(gains, 300, 3800, { speechOnly: true });
    expect(speechGain).toBeGreaterThan(gapGain);
  });
});

describe('S4/S5 loudness + relative gate', () => {
  test('quiet export normalizes to -16 LUFS under -1.5 dBTP', async () => {
    const SR = 48000;
    const x = new Float32Array(SR * 2);
    for (let i = 0; i < x.length; i++) x[i] = 0.1 * Math.sin((2 * Math.PI * 997 * i) / SR);
    const before = Stats.measureExportLoudness([x], SR);
    expect(before.lufs).toBeLessThan(-22);
    const report = await Stats.normalizeExportChannels([x], SR);
    expect(report.applied).toBe(true);
    expect(report.gainDb).toBeGreaterThan(6);
    expect(report.afterLufs).toBeGreaterThan(-16.3);
    expect(report.afterLufs).toBeLessThan(-15.7);
    expect(report.truePeakDb).toBeLessThanOrEqual(-1.5);
    // Input untouched.
    expect(Math.max(...x.slice(0, 1000))).toBeLessThanOrEqual(0.1);
  });

  test('peaky export: ceiling binds at -1.5 dBTP, after-LUFS reported honestly', async () => {
    const SR = 48000;
    const x = new Float32Array(SR * 2);
    for (let i = 0; i < x.length; i++) {
      x[i] = 0.05 * Math.sin((2 * Math.PI * 997 * i) / SR);
      if (i % 12000 === 0) x[i] = 0.99; // sparse peaks: loudness low, peak high
    }
    const report = await Stats.normalizeExportChannels([x], SR);
    expect(report.applied).toBe(true);
    expect(report.truePeakDb).toBeLessThanOrEqual(-1.4);
    expect(report.afterLufs).toBeLessThanOrEqual(-15.7);
  });

  test('silence is not normalized', async () => {
    const report = await Stats.normalizeExportChannels([new Float32Array(48000)], 48000);
    expect(report.applied).toBe(false);
    expect(report.gainDb).toBe(0);
  });

  test('gate threshold is relative to source level', () => {
    // Truck case: preset -58 on a -41.3 dB source ate tails.
    expect(Stats.relativeGateThresholdDb(-58, -41.3)).toBeCloseTo(-66.3, 1);
    // Loud source: preset stands.
    expect(Stats.relativeGateThresholdDb(-58, -20)).toBe(-58);
    // Very quiet source: floored at -70.
    expect(Stats.relativeGateThresholdDb(-58, -60)).toBe(-70);
    // Unknown level: preset unchanged.
    expect(Stats.relativeGateThresholdDb(-58, null)).toBe(-58);
  });

  test('app export path normalizes and mixer gate is relative (wiring)', () => {
    const app = fs.readFileSync(path.join(__dirname, '../public/app/app.js'), 'utf8');
    expect(app).toContain('normalizeExportChannels');
    expect(app).toContain('_normalizeExportLoudness(mixBuf, signal)');
    expect(app).toContain('targetLufs: -16');
    expect(app).toContain('destroyedSpeechWarning');
    const mixer = fs.readFileSync(path.join(__dirname, '../src/pipeline/PlaybackMixer.js'), 'utf8');
    expect(mixer).toContain('relativeGateThresholdDb');
    expect(mixer).toContain('setGateSourceLevelDb');
  });
});

describe('S10 fixture: faint speech + vehicle noise, 8 kHz-origin, -41 dBFS', () => {
  test('retention honest, clarity not 100, gate relative, export -16 LUFS, no HF creation', async () => {
    const SR = 48000;
    const r = rng(23);
    const n = SR * 8;
    const speech = new Float32Array(n);
    const noise = new Float32Array(n);
    // Vehicle noise: low-passed rumble (one-pole), continuous.
    let lp = 0;
    for (let i = 0; i < n; i++) {
      lp += 0.04 * (r() - lp);
      noise[i] = lp * 0.55;
      const t = i / SR;
      const on = (t % 1.6) < 0.9;
      // Faint band-limited speech: harmonics of 150 Hz below 4 kHz only
      // (8 kHz-origin), amplitude-modulated like phrases.
      let v = 0;
      if (on) {
        const env = 0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t);
        for (let h = 1; h * 150 < 3800; h++) {
          v += Math.sin(2 * Math.PI * 150 * h * t + h) * Math.exp(-h / 6) / h;
        }
        speech[i] = v * env * 0.9;
      }
    }
    // Scale mixture to about -41 dBFS RMS.
    const mix = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) { mix[i] = speech[i] + noise[i]; sum += mix[i] * mix[i]; }
    const rms = Math.sqrt(sum / n);
    const g = 10 ** (-41 / 20) / rms;
    for (let i = 0; i < n; i++) { mix[i] *= g; speech[i] *= g; noise[i] *= g; }
    const levelDb = 20 * Math.log10(Math.sqrt(mix.reduce((a, v) => a + v * v, 0) / n));
    expect(levelDb).toBeGreaterThan(-42);
    expect(levelDb).toBeLessThan(-40);

    // Idealized gentle separation: speech kept, vehicle noise ducked 12 dB.
    const clean = new Float32Array(n);
    const removed = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      clean[i] = speech[i] + noise[i] * 0.25;
      removed[i] = mix[i] - clean[i];
    }
    const st = await Stats.computeStemStats(mix, clean, removed, SR);
    expect(st.speechRetentionPct).toBeGreaterThan(70);
    expect(st.destroyedSpeechWarning).toBe(false);
    expect(st.voicePct).toBeLessThan(100); // vehicle noise still present: no fake 100
    expect(st.snrDb).toBeLessThanOrEqual(40);

    // Destroyed variant: faint speech removed, gaps gated -> must warn.
    const destroyed = Float32Array.from(clean, (v, i) => (speech[i] !== 0 ? 0 : noise[i] * 0.25));
    const stBad = await Stats.computeStemStats(mix, destroyed, null, SR);
    expect(stBad.destroyedSpeechWarning).toBe(true);
    expect(stBad.voicePct).toBeLessThan(st.voicePct);

    // Gate relative to this source level.
    expect(Stats.relativeGateThresholdDb(-58, levelDb)).toBeLessThan(-64);

    // Export loudness: quiet fixture reaches -16 LUFS / -1.5 dBTP.
    const report = await Stats.normalizeExportChannels([clean], SR);
    expect(report.applied).toBe(true);
    expect(report.afterLufs).toBeGreaterThan(-17); // ceiling may bind slightly on crest
    expect(report.afterLufs).toBeLessThan(-15.5);
    expect(report.truePeakDb).toBeLessThanOrEqual(-1.5);

    // No HF creation: energy at 6 kHz (above the 8 kHz-origin band) in the
    // normalized export stays negligible vs the speech band (Goertzel).
    const goertzel = (x, hz) => {
      const w = (2 * Math.PI * hz) / SR;
      const coeff = 2 * Math.cos(w);
      let s0 = 0; let s1 = 0; let s2 = 0;
      for (let i = 0; i < x.length; i++) { s0 = x[i] + coeff * s1 - s2; s2 = s1; s1 = s0; if (i === x.length - 1) break; }
      return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / x.length;
    };
    const out = report.channels[0];
    expect(goertzel(out, 6000)).toBeLessThan(goertzel(out, 900) * 0.05);
  });
});
