# `/public/lib/` — Local Vendor Bundles

Self-hosted vendor libraries loaded via `<script src="/lib/...">` or
`importScripts('/lib/...')`. Subject to the production CSP
(`connect-src 'self' blob:`); **nothing here may be loaded from a CDN
in production**.

## Contents

| File | Size | Source | Vendoring |
|---|---|---|---|
| `three.min.js` | 603 KB | Three.js r128 (3D spectrogram, Engineer Mode) | committed manually (legacy, separate from the 0.184.0 ESM pair below) |
| `three.module.min.js` + `three.core.min.js` | ~730 KB | Three.js **0.184.0** ESM (importmap) | auto-vendored, pinned |
| `ort.min.js` + `ort.js` (+ maps) | ~4.3 MB | ONNX Runtime Web **1.25.1** (`onnxruntime-web` npm) | auto-vendored, pinned |
| `ort-wasm-simd-threaded*.wasm` | ~76 MB total | ONNX Runtime Web 1.25.1 WASM backends | auto-vendored, pinned |

## Auto-vendoring

The ORT files are mirrored from `node_modules/onnxruntime-web/dist/` by
`scripts/setup-ort.js`. The script runs:

- **Locally:** on `pnpm install` (postinstall hook).
- **On Vercel:** via `buildCommand` in `vercel.json`.

**Version pins (Dec 28 2026):** `package.json` pins `onnxruntime-web`
**1.25.1** and `three` **0.184.0** exactly — the versions of the blobs
committed here and proven in prod. A package-only Dependabot bump
(ORT 1.31.1 / three 0.188.0 in #1124) silently diverged: tests resolved
the new packages while prod shipped these blobs. That bump was reverted
rather than shipped untested, and `scripts/setup-ort.js` /
`scripts/setup-three.js` now fail the install if the installed package
version differs from the vendored version.

To bump ORT or Three deliberately: update the pin in `package.json` AND
`VENDORED_ORT_VERSION` / `VENDORED_THREE_VERSION` in the setup script,
replace the blobs here from the new package (delete the old blobs first —
the scripts skip copying when blobs are present; setup-ort then removes
ORT artifacts no longer in the new dist), and re-run device acceptance
(S24) before merging. Never bump the package alone.

## Runtime configuration

`ml-worker.js` points ORT at this directory:

```js
ort.env.wasm.wasmPaths = '/lib/';
```

ORT then auto-selects the appropriate `.wasm` variant based on browser
capabilities (SIMD, threading, WebGPU JSEP, JSPI/Asyncify).
