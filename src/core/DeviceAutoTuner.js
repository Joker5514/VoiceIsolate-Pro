/**
 * Device auto-tuner: scan once, pick Fast/Balanced/Quality, cache it.
 * Pure decision (`tuneDevice`) + guarded probes. Never raises the proven
 * inference-window hard cap; only ever lowers it for weak devices.
 * AUD-008/009: benchmark hook is optional injection (no production caller
 * yet); workerCount is advisory tuning output, not yet consumed by the
 * ORT/worker pool — do not treat it as a live parallelism knob.
 */
import { PerformanceTier, readDeviceSignals, selectPerformanceTier } from './PerformanceTier.js';
import { MAX_INFERENCE_WINDOW_FRAMES } from './IngestionBudget.js';

// v2: v1 profiles may carry a tier downgraded by the old probe default
// (webgpu.available=false when WebGPU was merely unprobed/unknown).
export const DEVICE_PROFILE_KEY = 'vip-device-profile-v2';
export const TuneTier = Object.freeze({ FAST: 'FAST', BALANCED: 'BALANCED', QUALITY: 'QUALITY' });

const PRESETS = Object.freeze({
  FAST: Object.freeze({ performanceTier: PerformanceTier.CONSTRAINED, profile: 'LOW', windowCapFrames: 200192, maxWorkers: 1 }),
  BALANCED: Object.freeze({ performanceTier: PerformanceTier.BALANCED, profile: 'BALANCED', windowCapFrames: 300288, maxWorkers: 2 }),
  QUALITY: Object.freeze({ performanceTier: PerformanceTier.HIGH, profile: 'HIGH', windowCapFrames: MAX_INFERENCE_WINDOW_FRAMES, maxWorkers: 4 }),
});
const ORDER = [TuneTier.FAST, TuneTier.BALANCED, TuneTier.QUALITY];
const downgrade = (t, reasons, why) => { reasons.push(why); return ORDER[Math.max(0, ORDER.indexOf(t) - 1)]; };

/**
 * @param {object} s signals: deviceMemory, hardwareConcurrency, coarsePointer,
 *  viewportWidth, saveData, webgpu {available,isFallbackAdapter,maxBufferSize},
 *  battery {level,charging}, benchmarkMsPerWindow (tiny-window inference)
 */
export function tuneDevice(s = {}) {
  const reasons = [];
  const base = selectPerformanceTier(s);
  let tier = base === PerformanceTier.CONSTRAINED ? TuneTier.FAST
    : base === PerformanceTier.BALANCED ? TuneTier.BALANCED : TuneTier.QUALITY;
  reasons.push(`base:${base.toLowerCase()}`);
  const gpu = s.webgpu || {};
  if (gpu.available === false) tier = downgrade(tier, reasons, 'no-webgpu:wasm');
  if (gpu.isFallbackAdapter) tier = downgrade(tier, reasons, 'fallback-adapter');
  const maxBuf = Number(gpu.maxBufferSize);
  if (maxBuf > 0 && maxBuf < 64 * 1024 * 1024) tier = downgrade(tier, reasons, 'small-gpu-buffer');
  const b = s.battery || {};
  if (Number.isFinite(b.level) && b.level <= 0.2 && b.charging === false) tier = downgrade(tier, reasons, 'low-battery');
  const bench = Number(s.benchmarkMsPerWindow);
  // >2s for a tiny window => slower than real time on full windows (S24 case).
  if (bench > 2000) { tier = TuneTier.FAST; reasons.push('slow-benchmark'); }
  else if (bench > 800) tier = downgrade(tier, reasons, 'mid-benchmark');
  const preset = PRESETS[tier];
  const cores = Number(s.hardwareConcurrency) || 2;
  return Object.freeze({
    tier, ...preset,
    windowCapFrames: Math.min(preset.windowCapFrames, MAX_INFERENCE_WINDOW_FRAMES),
    workerCount: Math.max(1, Math.min(preset.maxWorkers, cores - 1 || 1)), hardwareConcurrency: cores,
    provider: gpu.available ? 'webgpu' : 'wasm',
    label: `Optimized for your device: ${tier[0]}${tier.slice(1).toLowerCase()}`,
    reasons: Object.freeze(reasons),
  });
}

/** User override (LOW/BALANCED/HIGH from existing select) wins over auto. */
export function applyOverride(tuning, override) {
  const map = { LOW: TuneTier.FAST, BALANCED: TuneTier.BALANCED, HIGH: TuneTier.QUALITY };
  if (!map[override]) return tuning;
  const preset = PRESETS[map[override]];
  return Object.freeze({ ...tuning, tier: map[override], ...preset,
    windowCapFrames: Math.min(preset.windowCapFrames, MAX_INFERENCE_WINDOW_FRAMES),
    workerCount: Math.max(1, Math.min(preset.maxWorkers, (Number(tuning.hardwareConcurrency)||2) - 1 || 1)),
    label: `Manual: ${override}`, reasons: Object.freeze([...tuning.reasons, 'user-override']) });
}

export const DEVICE_PROFILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
function fingerprint(s) {
  return [s.deviceMemory || 0, s.hardwareConcurrency || 0, s.coarsePointer ? 1 : 0,
    s.saveData ? 1 : 0, Math.round((Number(s.viewportWidth)||0)/200),
    // Tri-state: confirmed available / confirmed unavailable / unknown.
    s.webgpu?.available === true ? 2 : s.webgpu?.available === false ? 0 : 1,
    s.webgpu?.isFallbackAdapter ? 1 : 0,
    s.webgpu?.maxBufferSize || 0, s.modelId || '', s.diarizerOptIn ? 1 : 0,
    s.params ? JSON.stringify(s.params) : ''].join('|');
}
function validTuning(t){return t && ORDER.includes(t.tier) && Number.isFinite(t.windowCapFrames) && t.windowCapFrames>0 && t.windowCapFrames<=MAX_INFERENCE_WINDOW_FRAMES;}

export function readCachedTuning(storage, signals) {
  try {
    const raw = (storage || globalThis.localStorage)?.getItem(DEVICE_PROFILE_KEY);
    const parsed = raw && JSON.parse(raw);
    return parsed?.fingerprint === fingerprint(signals) && validTuning(parsed.tuning) && Date.now()-(parsed.at||0) < DEVICE_PROFILE_TTL_MS ? parsed.tuning : null;
  } catch { return null; }
}
export function cacheTuning(storage, signals, tuning) {
  try { (storage || globalThis.localStorage)?.setItem(DEVICE_PROFILE_KEY,
    JSON.stringify({ fingerprint: fingerprint(signals), tuning, at: Date.now() })); } catch { /* private mode */ }
}

/** Guarded async probes; every failure degrades to fewer signals, never throws. */
export async function probeDevice(g = globalThis, { benchmark } = {}) {
  // WebGPU starts UNKNOWN (available undefined), not unavailable: tuneDevice
  // downgrades only on a confirmed `available === false`. Defaulting to
  // false made every unprobed device (no navigator.gpu, e.g. Node/tests or
  // browsers without the API surface) indistinguishable from a device where
  // requestAdapter() proved there is no adapter, downgrading all of them.
  const signals = { ...readDeviceSignals(g), webgpu: {}, battery: null };
  try {
    const gpu = g.navigator?.gpu;
    if (typeof gpu?.requestAdapter === 'function') {
      const adapter = await gpu.requestAdapter();
      if (adapter) signals.webgpu = { available: true,
        isFallbackAdapter: Boolean(adapter.isFallbackAdapter),
        maxBufferSize: adapter.limits?.maxBufferSize,
        maxStorageBufferBindingSize: adapter.limits?.maxStorageBufferBindingSize };
      else signals.webgpu = { available: false }; // confirmed: no adapter
    }
  } catch { signals.webgpu = { available: false }; /* confirmed failure: wasm */ }
  try {
    const bat = await g.navigator?.getBattery?.();
    if (bat) signals.battery = { level: bat.level, charging: bat.charging };
  } catch { /* unsupported */ }
  if (typeof benchmark === 'function') {
    try { signals.benchmarkMsPerWindow = await benchmark(); } catch { /* skip */ }
  }
  return signals;
}

/** Probe (or reuse cache), tune, cache. Benchmark only on cache miss. */
export async function autoTune(g = globalThis, opts = {}) {
  const signals = await probeDevice(g, {});
  const cached = !opts.force && readCachedTuning(opts.storage, signals);
  if (cached) return { tuning: applyOverride(cached, opts.override), signals, cached: true };
  if (typeof opts.benchmark === 'function') {
    try { signals.benchmarkMsPerWindow = await opts.benchmark(); } catch { /* skip */ }
  }
  const tuning = tuneDevice(signals);
  cacheTuning(opts.storage, signals, tuning);
  return { tuning: applyOverride(tuning, opts.override), signals, cached: false };
}
