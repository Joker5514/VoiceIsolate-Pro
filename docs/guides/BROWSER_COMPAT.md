# Firefox / WebKit compatibility (D4)

This note records what Linux Playwright Firefox and WebKit can measure
on the shared web shell. It does **not** claim Safari device support,
listening quality, or a full upload → Process → export journey.

## Measured capability probes

`pnpm test:browser-compat` starts the Express dev server and, when the
engine launches, checks:

- strict CSP (`wasm-unsafe-eval`, no `script-src` `'unsafe-inline'`)
- COOP `same-origin` / COEP `require-corp` / `crossOriginIsolated`
- AudioWorklet `addModule` for Gate, DeEsser, and TruePeakLimiter
- ORT wasm served as `application/wasm` and compilable
- file input `accept` includes `.wav` and `audio/wav`
- product WAV decode through `decodeBlobToAudioBuffer`
- classic `MLWorker` `init` → `ready` on the WASM backend

## Known engine differences

| Topic | Chromium | Firefox | WebKit (Playwright Linux) |
|---|---|---|---|
| `AudioContext.resume()` | usually settles | may hang without an audio device | may fail with “Failed to start the audio device” |
| WAV `decodeAudioData` | works | works while suspended | `canPlayType('audio/wav')` can be empty here; decode stays unverified |
| Media-element fallback | used after decode failure | used after decode failure | `play()` of an unplayable WAV crashed this WebKit; fallback is skipped when `canPlayType` is empty |
| Service worker `fetch(Request)` | works | works | reusing a worker `Request` returned 503 for `MLWorker.js`; SW now fetches by URL |
| `showOpenFilePicker` | present | absent | absent |
| File `accept` | MIME + extensions | MIME + extensions | MIME + extensions |

Landing decode now treats a hung resume as non-fatal and still calls
`decodeAudioData`. Engineer already used a bounded resume that continues
after timeout (`public/app/mobile-upload-fix.js`).

## Still unverified

- Safari on macOS / iOS devices
- Firefox or Safari listening / A-B quality
- Full Firefox/WebKit upload → Process → Live-Mix → export journeys
- Packaged Electron and Android WebView (other D lanes)
- Any claim that Linux Playwright WebKit equals Safari

Default isolation remains `bsrnn_vocals`. HTD stays opt-in. ASR stays
flag-off. Sortformer stays held.
