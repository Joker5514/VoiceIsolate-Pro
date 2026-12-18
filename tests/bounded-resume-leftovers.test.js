/**
 * Bounded-resume leftovers (swarm test/debug Dec 17, 2026):
 * ensureWorkletModule and mobile-upload-fix.js must never await a hung
 * resume()/addModule() forever, and must resume iOS 'interrupted' contexts.
 * Plus the /app -> /app/ redirect so relative scripts in public/app/index.html
 * never resolve against / and receive landing HTML ("Unexpected token <").
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const mobileFix = fs.readFileSync(path.join(ROOT, 'public/app/mobile-upload-fix.js'), 'utf8');
const playback = fs.readFileSync(path.join(ROOT, 'src/pipeline/PlaybackMixer.js'), 'utf8');
const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));

let ensureWorkletModule;
beforeAll(async () => {
  ({ ensureWorkletModule } = await import('../src/pipeline/PlaybackMixer.js'));
});

function fakeCtx({ state = 'suspended', resume, addModule } = {}) {
  return {
    state,
    resume: resume || jest.fn(async function () { this.state = 'running'; }),
    audioWorklet: { addModule: addModule || jest.fn(async () => {}) },
  };
}

describe('ensureWorkletModule bounded waits', () => {
  test('resumes an iOS interrupted context before addModule', async () => {
    const ctx = fakeCtx({ state: 'interrupted' });
    await ensureWorkletModule(ctx, '/src/workers/GateProcessor.js');
    expect(ctx.resume).toHaveBeenCalled();
    expect(ctx.audioWorklet.addModule).toHaveBeenCalled();
  });

  test('a hanging resume does not stall addModule', async () => {
    const ctx = fakeCtx({ resume: jest.fn(() => new Promise(() => {})) });
    await ensureWorkletModule(ctx, '/src/workers/GateProcessor.js', {
      resumeTimeoutMs: 20,
      addModuleTimeoutMs: 1000,
    });
    expect(ctx.audioWorklet.addModule).toHaveBeenCalled();
  });

  test('a hanging addModule times out instead of hanging forever', async () => {
    const ctx = fakeCtx({
      state: 'running',
      addModule: jest.fn(() => new Promise(() => {})),
    });
    await expect(
      ensureWorkletModule(ctx, '/src/workers/GateProcessor.js', {
        resumeTimeoutMs: 20,
        addModuleTimeoutMs: 20,
      }),
    ).rejects.toMatchObject({ code: 'WORKLET_ADD_MODULE_TIMEOUT' });
  });

  test('no unbounded resume/addModule awaits remain in PlaybackMixer', () => {
    expect(playback).not.toMatch(/await (?:this\.)?ctx\.resume\(\)/);
    expect(playback).not.toMatch(/await (?:this\.)?ctx\.audioWorklet\.addModule\(/);
  });
});

describe('mobile-upload-fix bounded resume', () => {
  test('all resume sites go through boundedResume', () => {
    expect(mobileFix).toContain('function boundedResume(ctx)');
    expect(mobileFix).toContain('await boundedResume(ctx);');
    expect(mobileFix).toContain('await boundedResume(freshCtx);');
    expect(mobileFix).toContain('await boundedResume(window._vipAudioCtx);');
    expect(mobileFix).not.toMatch(/await (?:ctx|freshCtx|window\._vipAudioCtx)\.resume\(\)/);
  });

  test('boundedResume handles suspended and interrupted, with a timeout', () => {
    expect(mobileFix).toMatch(/ctx\.state !== 'suspended' && ctx\.state !== 'interrupted'/);
    expect(mobileFix).toContain('RESUME_TIMEOUT_MS');
    expect(mobileFix).toContain('Promise.race');
  });
});

describe('/app routing', () => {
  test('vercel redirects /app to /app/ (relative scripts resolve under /app/)', () => {
    const rule = (vercel.redirects || []).find((r) => r.source === '/app');
    expect(rule).toBeDefined();
    expect(rule.destination).toBe('/app/');
  });
});
