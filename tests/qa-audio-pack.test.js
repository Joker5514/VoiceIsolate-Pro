/**
 * tests/qa-audio-pack.test.js — issue #788 repo side: deterministic
 * synthetic QA audio pack generator. Synthetic fixtures only; this gate
 * proves pack shape/determinism, never real-audio quality.
 */
'use strict';

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  PACK_CLASSES, SAMPLE_RATE, encodeWav16,
} = require('../scripts/quality/generate-qa-audio-pack.cjs');

const GENERATOR = path.join(__dirname, '..', 'scripts', 'quality', 'generate-qa-audio-pack.cjs');

/**
 * Run the generator CLI in a plain Node child process. The seeded fixture
 * synthesis is ~10 s in plain Node but deoptimizes badly inside Jest's VM
 * module context (measured >200 s per pack), so the pack is built the same
 * way a QA engineer runs it and the manifest is read back from disk.
 */
function generatePack(dir) {
  execFileSync(process.execPath, [GENERATOR, dir], { stdio: 'pipe' });
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vip-qa-pack-'));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('QA audio pack generator (#788)', () => {
  let dir;
  let manifest;

  beforeAll(() => {
    dir = tmpDir();
    manifest = generatePack(dir);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('covers the ten QA matrix classes exactly once', () => {
    const classes = manifest.clips.map((c) => c.class);
    expect(classes).toEqual(PACK_CLASSES.map((c) => c.class));
    expect(new Set(classes).size).toBe(10);
    expect(classes).toEqual(expect.arrayContaining([
      'clean', 'music-mix', 'cafe-babble', 'multi-speaker-overlap',
      'whisper', 'reverb', 'clipped', 'stationary-noise', 'short', 'long',
    ]));
  });

  test('every clip is a valid 16-bit mono WAV at the pack sample rate', () => {
    for (const clip of manifest.clips) {
      const buf = fs.readFileSync(path.join(dir, clip.file));
      expect(buf.toString('ascii', 0, 4)).toBe('RIFF');
      expect(buf.toString('ascii', 8, 12)).toBe('WAVE');
      expect(buf.readUInt16LE(20)).toBe(1); // PCM
      expect(buf.readUInt16LE(22)).toBe(1); // mono
      expect(buf.readUInt32LE(24)).toBe(SAMPLE_RATE);
      expect(buf.readUInt16LE(34)).toBe(16);
      expect(buf.length).toBe(44 + clip.durationSeconds * SAMPLE_RATE * 2);
      expect(clip.bytes).toBe(buf.length);
      expect(clip.sha256).toBe(sha256(buf));
      expect(clip.synthetic).toBe(true);
      expect(clip.peak).toBeGreaterThan(0);
      expect(clip.peak).toBeLessThanOrEqual(1);
    }
  });

  test('short and long clips are genuine renders with ordered durations', () => {
    const byClass = Object.fromEntries(manifest.clips.map((c) => [c.class, c]));
    expect(byClass.short.durationSeconds).toBe(1.5);
    expect(byClass.long.durationSeconds).toBe(30);
    expect(byClass.clean.durationSeconds).toBe(6);
    // Not a truncation/loop of the 6 s clip: checksums all differ.
    expect(byClass.short.sha256).not.toBe(byClass.clean.sha256);
    expect(byClass.long.sha256).not.toBe(byClass.clean.sha256);
  });

  test('clipped clip respects its hard-clip ceiling', () => {
    const clipped = manifest.clips.find((c) => c.class === 'clipped');
    expect(clipped.peak).toBeLessThanOrEqual(0.3 + 1e-6);
    expect(clipped.peak).toBeGreaterThan(0.29);
  });

  test('reference WAVs exist where ground truth exists and hash-match', () => {
    for (const clip of manifest.clips) {
      expect(clip.reference).not.toBeNull();
      const buf = fs.readFileSync(path.join(dir, clip.reference.file));
      expect(clip.reference.sha256).toBe(sha256(buf));
      expect(clip.reference.bytes).toBe(buf.length);
    }
  });

  test('manifest is honest about synthetic scope and unrepresented classes', () => {
    expect(manifest.synthetic).toBe(true);
    expect(manifest.notice).toMatch(/Not recordings/);
    expect(manifest.notice).toMatch(/not listening evidence/);
    expect(manifest.notRepresented.join(' ')).toMatch(/non-English/);
    const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    expect(onDisk).toEqual(manifest);
  });

  test('generation is deterministic across runs', () => {
    const dir2 = tmpDir();
    try {
      const again = generatePack(dir2);
      expect(again.clips.map((c) => c.sha256))
        .toEqual(manifest.clips.map((c) => c.sha256));
      expect(again.clips.map((c) => c.reference.sha256))
        .toEqual(manifest.clips.map((c) => c.reference.sha256));
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  test('encodeWav16 clamps out-of-range samples instead of wrapping', () => {
    const buf = encodeWav16(new Float32Array([2, -2, 0.5, 0]), 48000);
    expect(buf.readInt16LE(44)).toBe(32767);
    expect(buf.readInt16LE(46)).toBe(-32767);
    expect(buf.readInt16LE(48)).toBe(16384);
    expect(buf.readInt16LE(50)).toBe(0);
  });
});
