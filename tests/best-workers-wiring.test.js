const fs = require('fs'); const path = require('path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const { analyzeHybridRoute } = require('../src/core/HybridRoute.js');
const { createAsrEngine, ASR_MANIFEST, asrEnabled } = require('../src/core/AsrWorkerCore.js');
const SR = 48000, N = SR;
const tone = (hz, amp, ph=0) => Float32Array.from({length:N},(_,i)=>amp*Math.sin(2*Math.PI*hz*i/SR+ph));

test('GTCRN auto on speech lane, opt-out, never music lane', () => {
  const mono = analyzeHybridRoute([tone(200,.1)], SR, { mode:'auto' });
  expect(mono.gtcrnEnabled).toBe(true);
  expect(analyzeHybridRoute([tone(200,.1)], SR, { gtcrnOptIn:false }).gtcrnEnabled).toBe(false);
  const L=tone(110,.2), R=tone(165,.2,1);
  const music = analyzeHybridRoute([L,R], SR, { mode:'music', htdOptIn:true });
  expect(music.effectiveLane).toBe('htd11k'); // attempted, worker fallback honest
  expect(music.gtcrnEnabled).toBe(false);
});
test('worker wiring: ina gate, HTD attempt, GTCRN cascade, VAD trim, Silero 576', () => {
  const w = read('src/workers/MLWorker.js');
  for (const s of ['vipGtcrn','vipIna','vipHtd11k','vipSileroVad','runInaGate','runHtdAttempt','runGtcrnCascade','runVadTrimReport','[1, 576]','SILERO_CONTEXT + SILERO_CHUNK','gtcrn: gtcrnReport','vadTrim: vadTrimReport']) expect(w).toContain(s);
  expect(w).not.toContain("[1, SILERO_CHUNK]");
  const pub = read('public/app/ml-worker.js');
  expect(pub).toContain('SILERO_CONTEXT + SILERO_CHUNK');
  expect(pub).not.toContain('[1, SILERO_CHUNK]');
  for (const f of ['GtcrnEnhancer','InaSegmenter','Htd11kWorkerCore','SileroVadTrim'])
    expect(fs.existsSync(path.join(root,'src/workers',f+'.js'))).toBe(true);
});
test('landing route + toggles + cache revision', () => {
  const landing = read('public/landing.js'), html = read('public/index.html');
  expect(html).toContain('gtcrnToggleBtn'); expect(html).toContain('htdOptInBtn');
  expect(landing).toContain('analyzeHybridRoute'); expect(landing).toContain('route: source._route');
  expect(landing).toContain('vip-gtcrn-cascade'); expect(landing).toContain('vip-htd11k-separation');
  expect(read('src/pipeline/StemSeparation.js')).toContain('fallbackNoCache');
});
test('ASR lazy opt-in only, not hosted', async () => {
  expect(ASR_MANIFEST['moonshine-tiny-en'].hosted).toBe(false);
  expect(ASR_MANIFEST['moonshine-tiny-en'].status).toBe('pinned-not-hosted');
  expect(asrEnabled({ localStorage:{ getItem:()=>null } })).toBe(false);
  let fetched=false;
  const eng = createAsrEngine({ ort:{InferenceSession:{}}, fetchFn: async()=>{fetched=true; throw new Error('x');} });
  const st = await eng.init();
  expect(st.status).toBe('disabled'); expect(fetched).toBe(false);
});
