let tuneDevice, applyOverride, autoTune, TuneTier;
let MAX_INFERENCE_WINDOW_FRAMES, planChunkWindow, chunkContractFor;
beforeAll(async () => {
  ({ tuneDevice, applyOverride, autoTune, TuneTier } = await import('../src/core/DeviceAutoTuner.js'));
  ({ MAX_INFERENCE_WINDOW_FRAMES, planChunkWindow, chunkContractFor } = await import('../src/core/IngestionBudget.js'));
});

const desktop = { deviceMemory: 16, hardwareConcurrency: 16, webgpu: { available: true, maxBufferSize: 2 ** 31 } };
const phone = { deviceMemory: 4, hardwareConcurrency: 8, coarsePointer: true, viewportWidth: 390, webgpu: { available: true, maxBufferSize: 256 * 1024 * 1024 } };

test('desktop quality, phone balanced, weak fast', () => {
  expect(tuneDevice(desktop).tier).toBe(TuneTier.QUALITY);
  expect(tuneDevice(phone).tier).toBe(TuneTier.BALANCED);
  expect(tuneDevice({ deviceMemory: 2, hardwareConcurrency: 4, webgpu: { available: true } }).tier).toBe(TuneTier.FAST);
});
test('no webgpu / fallback / low battery / slow benchmark downgrade', () => {
  expect(tuneDevice({ ...desktop, webgpu: { available: false } }).provider).toBe('wasm');
  expect(tuneDevice({ ...desktop, webgpu: { available: false } }).tier).toBe(TuneTier.BALANCED);
  expect(tuneDevice({ ...phone, battery: { level: 0.1, charging: false } }).tier).toBe(TuneTier.FAST);
  expect(tuneDevice({ ...desktop, benchmarkMsPerWindow: 5000 }).tier).toBe(TuneTier.FAST);
});
test('never exceeds hard cap; override wins but still capped', () => {
  for (const s of [desktop, phone, {}]) expect(tuneDevice(s).windowCapFrames).toBeLessThanOrEqual(MAX_INFERENCE_WINDOW_FRAMES);
  const o = applyOverride(tuneDevice(phone), 'HIGH');
  expect(o.tier).toBe(TuneTier.QUALITY);
  expect(o.windowCapFrames).toBe(MAX_INFERENCE_WINDOW_FRAMES);
  expect(applyOverride(tuneDevice(phone), 'AUTO').tier).toBe(TuneTier.BALANCED);
});
test('planChunkWindow honors lower cap, ignores higher cap', () => {
  const est = { outputChannels: 1, duration: 600 };
  const budget = { tier: 'HIGH', workingBytes: 3 * 1024 ** 3 };
  const c = chunkContractFor('bsrnn_vocals');
  expect(planChunkWindow(est, budget, c, 'HIGH', 200192).windowFrames).toBeLessThanOrEqual(200192);
  expect(planChunkWindow(est, budget, c, 'HIGH', 9999999).windowFrames).toBeLessThanOrEqual(MAX_INFERENCE_WINDOW_FRAMES);
});
test('autoTune caches profile, second run cached, label present', async () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const g = { navigator: { deviceMemory: 16, hardwareConcurrency: 16,
    gpu: { requestAdapter: async () => ({ limits: { maxBufferSize: 2 ** 31 } }) },
    getBattery: async () => ({ level: 1, charging: true }) }, innerWidth: 1920 };
  const first = await autoTune(g, { storage });
  const second = await autoTune(g, { storage });
  expect(first.cached).toBe(false); expect(second.cached).toBe(true);
  expect(first.tuning.label).toMatch(/Optimized for your device/);
});

test('AUD-006 override HIGH raises workerCount bounded by cores',()=>{
  expect(applyOverride(tuneDevice(phone),'HIGH').workerCount).toBe(4);
  expect(applyOverride(tuneDevice({...phone,hardwareConcurrency:2}),'HIGH').workerCount).toBe(1);
});
test('AUD-007 stale/invalid cache rejected',async()=>{
  const {cacheTuning,readCachedTuning,DEVICE_PROFILE_KEY}=await import('../src/core/DeviceAutoTuner.js');
  const store=new Map();const storage={getItem:k=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)};
  cacheTuning(storage,phone,tuneDevice(phone));
  expect(readCachedTuning(storage,phone)).toBeTruthy();
  const raw=JSON.parse(store.get(DEVICE_PROFILE_KEY));raw.at=Date.now()-8*24*3600*1000;store.set(DEVICE_PROFILE_KEY,JSON.stringify(raw));
  expect(readCachedTuning(storage,phone)).toBeNull();
  expect(readCachedTuning(storage,{...phone,saveData:true})).toBeNull();
});
