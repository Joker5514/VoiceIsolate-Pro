/**
 * D3 regression (2026-12-25): a Windows fresh clone with
 * core.autocrlf=true CRLF-converted every JS file because .gitattributes
 * only pinned *.sh. The generated-wrapper byte comparison then rejected
 * src/workers/{GtcrnEnhancer,InaSegmenter,Htd11kWorkerCore,SileroVadTrim}.js
 * as stale and broke the Electron build.
 *
 * Fix is belt-and-suspenders:
 *  - .gitattributes pins `* text=auto eol=lf` (batch files keep CRLF,
 *    binary assets are marked binary), and
 *  - the wrapper generator/stale check LF-normalizes before comparing,
 *    so a pre-existing CRLF checkout still passes — while real content
 *    drift under CRLF is still caught.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const toCrlf = (s) => s.replace(/\r?\n/g, '\r\n');

/** Copy the 4 core/wrapper pairs into a temp root, CRLF-converted. */
function makeCrlfFixture(gen) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vip-crlf-'));
  for (const { core, wrapper } of gen.CLASSIC_WORKER_WRAPPERS) {
    for (const rel of [core, wrapper]) {
      const dest = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, toCrlf(read(rel)));
    }
  }
  return tmp;
}

describe('CRLF checkout does not stale the classic-worker wrappers', () => {
  test('CRLF-converted cores + wrappers pass the stale check', async () => {
    const gen = await import('../scripts/generate-classic-worker-wrappers.mjs');
    const tmp = makeCrlfFixture(gen);
    try {
      // Sanity: the fixture really is CRLF on disk.
      expect(fs.readFileSync(path.join(tmp, 'src/workers/GtcrnEnhancer.js'), 'utf8'))
        .toContain('\r\n');
      expect(gen.findWrapperDrift(tmp)).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('real content drift under CRLF is still caught (check not weakened)', async () => {
    const gen = await import('../scripts/generate-classic-worker-wrappers.mjs');
    const tmp = makeCrlfFixture(gen);
    try {
      const wrapper = path.join(tmp, 'src/workers/SileroVadTrim.js');
      fs.writeFileSync(wrapper, `${fs.readFileSync(wrapper, 'utf8')}// hand edit\r\n`);
      const drift = gen.findWrapperDrift(tmp);
      expect(drift.map((d) => d.wrapper)).toEqual(['src/workers/SileroVadTrim.js']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('rendering a CRLF core yields the same LF wrapper as the LF core', async () => {
    const gen = await import('../scripts/generate-classic-worker-wrappers.mjs');
    const entry = gen.CLASSIC_WORKER_WRAPPERS[0];
    const lf = gen.renderClassicWorkerWrapper(read(entry.core), entry);
    const crlf = gen.renderClassicWorkerWrapper(toCrlf(read(entry.core)), entry);
    expect(crlf).toBe(lf);
    expect(crlf).not.toContain('\r');
    expect(gen.normalizeLineEndings('a\r\nb\rc\n')).toBe('a\nb\nc\n');
  });

  test('.gitattributes pins LF for text, CRLF for batch, binary for assets', () => {
    const lines = read('.gitattributes')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
    expect(lines).toContain('* text=auto eol=lf');
    expect(lines).toContain('*.bat text eol=crlf');
    expect(lines).toContain('*.cmd text eol=crlf');
    for (const ext of ['png', 'webp', 'ico', 'mp4', 'wav', 'woff2', 'wasm', 'onnx', 'f32', 'f64']) {
      expect(lines).toContain(`*.${ext} binary`);
    }
    // The LF pin must come before the batch/binary overrides it yields to.
    expect(lines.indexOf('* text=auto eol=lf'))
      .toBeLessThan(lines.indexOf('*.bat text eol=crlf'));
  });
});
