#!/usr/bin/env node
'use strict';
/**
 * Deterministic synthetic QA audio pack generator (issue #788, repo side).
 *
 * The Drive QA folder referenced by #788 contains no test-audio pack, which
 * blocks the file-import QA matrix. This generator produces that pack
 * locally from the repo's seeded synthetic fixtures (scripts/quality/
 * scenarios.cjs) so the matrix can run anywhere, with a checksum manifest.
 *
 * Honesty bounds:
 * - Every clip is SYNTHETIC speech-like audio (source-filter synthesis),
 *   not a recording. It is not the licensed evaluation corpus (VIP-006),
 *   proves nothing about real-world audio quality, and does not replace
 *   listening tests.
 * - It does not upload anything anywhere. Putting the pack (or the shipped
 *   ONNX backups) into the Drive QA folder remains an owner action.
 * - Classes that synthetic fixtures cannot honestly represent (for example
 *   non-English speech) are omitted rather than faked; the manifest lists
 *   them under `notRepresented`.
 *
 *   node scripts/quality/generate-qa-audio-pack.cjs [outDir]
 *
 * Default outDir: qa-audio-pack/ (generated output; do not commit it).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('./lib/signals.cjs');
const { scenarios } = require('./scenarios.cjs');

const SAMPLE_RATE = S.SR;

/** QA matrix classes from #788 mapped to seeded scenario ids. */
const PACK_CLASSES = [
  { class: 'clean', scenario: 'clean-speech', seconds: 6 },
  { class: 'music-mix', scenario: 'music-0db', seconds: 6 },
  { class: 'cafe-babble', scenario: 'babble-0db', seconds: 6 },
  { class: 'multi-speaker-overlap', scenario: 'overlap-2spk', seconds: 6 },
  { class: 'whisper', scenario: 'whisper-clean', seconds: 6 },
  { class: 'reverb', scenario: 'reverb-0.5s', seconds: 6 },
  { class: 'clipped', scenario: 'clipped', seconds: 6 },
  { class: 'stationary-noise', scenario: 'hvac-5db', seconds: 6 },
  { class: 'short', scenario: 'clean-speech', seconds: 1.5 },
  { class: 'long', scenario: 'clean-speech', seconds: 30 },
];

const NOT_REPRESENTED = [
  'non-English speech (synthetic formant synthesis is not a language)',
  'licensed real-world recordings (VIP-006 corpus; owner-provisioned)',
];

/** Encode mono Float32 PCM as a 16-bit WAV buffer. Deterministic: clamp +
 * round, no dither, so identical input always yields identical bytes. */
function encodeWav16(samples, sampleRate = SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function peak(samples) {
  let p = 0;
  for (let i = 0; i < samples.length; i++) p = Math.max(p, Math.abs(samples[i]));
  return p;
}

/**
 * Generate the pack into outDir. Returns the manifest object (also written
 * to <outDir>/manifest.json). Scenario fixtures are rebuilt per duration so
 * short/long clips are genuine renders, not truncations of the 6 s clip.
 */
function buildPack(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const byDuration = new Map();
  const scenarioFor = (id, seconds) => {
    if (!byDuration.has(seconds)) {
      byDuration.set(seconds, new Map(scenarios(seconds).map((s) => [s.id, s])));
    }
    const scenario = byDuration.get(seconds).get(id);
    if (!scenario) throw new Error(`unknown scenario id: ${id}`);
    return scenario;
  };

  const clips = PACK_CLASSES.map(({ class: cls, scenario: id, seconds }) => {
    const built = scenarioFor(id, seconds).build();
    // Some mixes peak above 0 dBFS; the WAV encoder would hard-clip them,
    // which would silently change the fixture class. Scale input and
    // reference by the same gain instead, preserving SNR and ground truth.
    const rawPeak = Math.max(peak(built.input), built.ref ? peak(built.ref) : 0);
    const gain = rawPeak > 0.99 ? 0.99 / rawPeak : 1;
    if (gain !== 1) {
      for (let i = 0; i < built.input.length; i++) built.input[i] *= gain;
      if (built.ref) for (let i = 0; i < built.ref.length; i++) built.ref[i] *= gain;
    }
    const wav = encodeWav16(built.input);
    const file = `${cls}.wav`;
    fs.writeFileSync(path.join(outDir, file), wav);
    const entry = {
      class: cls,
      scenario: id,
      file,
      synthetic: true,
      sampleRate: SAMPLE_RATE,
      channels: 1,
      bitsPerSample: 16,
      durationSeconds: built.input.length / SAMPLE_RATE,
      peak: Number(peak(built.input).toFixed(6)),
      normalizationGain: Number(gain.toFixed(6)),
      bytes: wav.length,
      sha256: sha256(wav),
      reference: null,
    };
    if (built.ref) {
      const refWav = encodeWav16(built.ref);
      const refFile = `${cls}.ref.wav`;
      fs.writeFileSync(path.join(outDir, refFile), refWav);
      entry.reference = { file: refFile, bytes: refWav.length, sha256: sha256(refWav) };
    }
    return entry;
  });

  const manifest = {
    pack: 'voiceisolate-pro-qa-audio-pack',
    synthetic: true,
    notice: 'Synthetic speech-like fixtures for file-import QA only. '
      + 'Not recordings, not the licensed VIP-006 corpus, not listening evidence.',
    sampleRate: SAMPLE_RATE,
    clips,
    notRepresented: NOT_REPRESENTED,
  };
  fs.writeFileSync(
    path.join(outDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

if (require.main === module) {
  const outDir = path.resolve(process.argv[2] || 'qa-audio-pack');
  const manifest = buildPack(outDir);
  console.log(`wrote ${manifest.clips.length} synthetic QA clips + manifest.json to ${outDir}`);
  for (const clip of manifest.clips) {
    console.log(`  ${clip.file}  ${clip.durationSeconds}s  sha256:${clip.sha256.slice(0, 12)}…`);
  }
}

module.exports = { PACK_CLASSES, NOT_REPRESENTED, SAMPLE_RATE, encodeWav16, buildPack };
