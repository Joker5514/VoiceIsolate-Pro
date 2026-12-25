/* Extracted from public/app/index.html inline module (CSP: no inline scripts).
   Import map removed: the bare 'three' specifier is now the same vendored
   same-origin path the import map pointed at. */
/*
  Three.js is ~747 KB (three.module.min.js + three.core.min.js) and is only
  needed by the topo / swarm 3D visualizer tabs. Importing it here on every
  Engineer load spent that transfer before the audio pipeline was even
  ready. It is now pulled on first use instead: visuals-bootstrap.js calls
  VIP_ensureThree() when a 3D tab is opened and re-syncs on vip:three-ready.
  Still vendored and same-origin — no CDN (CLAUDE.md §1.1).
*/
let threePromise = null;
globalThis.VIP_ensureThree = function VIP_ensureThree() {
  if (globalThis.THREE) return Promise.resolve(globalThis.THREE);
  threePromise ||= import('/lib/three.module.min.js').then((m) => {
    globalThis.THREE = m;
    globalThis.dispatchEvent(new Event('vip:three-ready'));
    return m;
  }).catch((err) => {
    threePromise = null; // allow a retry on the next tab activation
    console.warn('[VIP][visuals] Three.js unavailable:', err?.message || err);
    return null;
  });
  return threePromise;
};

/*
  Warm the module on idle, but only where the bandwidth is cheap. Measured
  cost of a cold first-use fetch: 1.5 s on Fast 4G, 15.5 s on Slow 4G,
  18.7 s on Slow 3G. Prefetching on a fast link removes that wait entirely;
  skipping it on a slow or metered link keeps the ~750 KB saving for the
  people who most need it, and those users still get the loading state.
*/
// Positive evidence only. navigator.connection is Chromium-only, so an
// absent or unknown value means we do not know the link — and speculatively
// spending ~750 KB on an assumption is exactly what the lazy load exists to
// avoid. Those users stay lazy and get the loading state instead.
const conn = navigator.connection || null;
const cheapNetwork = conn?.saveData !== true && conn?.effectiveType === '4g';
if (cheapNetwork) {
  const warm = () => { globalThis.VIP_ensureThree(); };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(warm, { timeout: 8000 });
  else setTimeout(warm, 4000);
}
