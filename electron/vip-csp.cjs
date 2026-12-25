/**
 * VoiceIsolate Pro — Content Security Policy for the vip:// app protocol.
 *
 * The web deployment (vercel.json catch-all) has enforced this policy in
 * production; Electron's custom protocol handler historically set COOP/COEP
 * but no CSP, relying on sam-proxy.cjs hardening alone (CLAUDE.md §9). This
 * module gives the custom protocol the same script discipline as the web.
 *
 * One strict policy for every surface, mirroring server/securityHeaders.js
 * exactly: no inline scripts anywhere. The Engineer shell's former inline
 * blocks (and its import map) were extracted to same-origin files under
 * public/app/ (three-loader.js, engineer-boot.js, module-error-guard.js,
 * boot-splash-dismiss.js, resize-observer-guard.js), which retired the
 * scoped 'unsafe-inline' exception this module used to grant /app,
 * /blueprint and /docs. Do not reintroduce it: a new inline block belongs
 * in an external file, not in a CSP exception.
 *
 * Differences from the web CSP, and why:
 *  - no Vercel Blob hosts: Electron serves models from the local build via
 *    same-origin /app/models paths (model-cdn-loader rejects other URLs);
 *  - no Google Fonts origins: fonts are self-hosted under /fonts (VIP-024);
 *  - Firebase/Google auth + Drive origins stay: the desktop shell runs the
 *    same sign-in and Drive import/export flows as the web app;
 *  - 'wasm-unsafe-eval' stays: ONNX Runtime WASM needs it (same as web).
 *
 * Set on every vip:// response (documents, workers, and SVGs can all carry
 * policy; the header is inert for ordinary subresources). `bypassCSP: false`
 * in registerSchemesAsPrivileged makes Chromium enforce it.
 */
'use strict';

const SCRIPT_SRC = "script-src 'self' 'wasm-unsafe-eval' https://www.gstatic.com https://apis.google.com https://accounts.google.com";

function buildVipCsp() {
  return [
    "default-src 'self'",
    SCRIPT_SRC,
    // No inline event-handler attributes either (the one onclick in the
    // Engineer shell was rewired in engineer-boot.js).
    "script-src-attr 'none'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' data: blob: https://www.googleapis.com https://content.googleapis.com https://oauth2.googleapis.com https://accounts.google.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com",
    "worker-src 'self' blob: 'wasm-unsafe-eval'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-src https://accounts.google.com https://apis.google.com https://docs.google.com",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The one strict policy, served on every vip:// response. */
const VIP_CSP = buildVipCsp();

/**
 * @returns {Readonly<Record<string, string>>} security headers for one vip:// response
 */
function vipSecurityHeaders() {
  return {
    'Content-Security-Policy': VIP_CSP,
    // COOP/COEP required for SharedArrayBuffer (worklets / OLA).
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    // Live-microphone ingestion is architecturally forbidden (CLAUDE.md
    // section 1.1); deny the device permissions outright, web parity.
    'Permissions-Policy': 'microphone=(), camera=(), geolocation=()',
  };
}

module.exports = { VIP_CSP, vipSecurityHeaders, buildVipCsp };
