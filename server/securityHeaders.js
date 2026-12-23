/**
 * VoiceIsolate Pro — Security Headers Middleware (Layer 0)
 *
 * Single source of truth for every HTTP security header served by the
 * Express dev server. Production (Vercel) does NOT mirror these 1:1 — it
 * deliberately *extends* this policy in vercel.json with explicitly-scoped
 * third-party origins that only exist in the deployed app:
 *   - script-src adds https://www.gstatic.com (Firebase). Same-origin Vercel
 *     runtime scripts are already covered by 'self'.
 *   - connect-src adds Vercel Blob (*.public.blob.vercel-storage.com),
 *     Firebase (identitytoolkit / firestore / securetoken),
 *     Google Drive/Picker (www.googleapis.com / apis.google.com / accounts.google.com),
 *     and api.revenuecat.com (in-app purchase validation).
 * Audio processing still never leaves the device. Optional user-initiated Drive
 * file I/O is documented in ADR-002. Keep Express vs Vercel CSP in sync
 * intentionally: a new prod origin belongs in vercel.json with a comment.
 *
 * Enforced policy:
 *   - Cross-Origin-Opener-Policy: same-origin   (cross-origin isolation)
 *   - Cross-Origin-Embedder-Policy: require-corp
 *   - Strict Content-Security-Policy with NO 'unsafe-inline' scripts
 *   - X-Content-Type-Options: nosniff
 *   - Permissions-Policy denies the microphone — live-mic ingestion is
 *     architecturally forbidden (see CLAUDE.md §1.1)
 *
 * The legacy Engineer Mode shell (public/app/, public/index.html) still
 * contains inline <script> blocks and an inline import map. Until that UI is
 * migrated to src/presentation, those exact paths receive a scoped
 * 'unsafe-inline' script-src exception. New surfaces never get it.
 */
'use strict';

/** Paths still allowed inline scripts during the legacy-UI migration.
 *  The landing page (/) is already inline-free and runs strict CSP. */
// Only /app still ships inline scripts (import map + boot blocks in
// public/app/index.html). /blueprint and /docs contain no <script> at all
// (verified Dec 23 2026), so they run the strict policy like the landing.
const LEGACY_INLINE_PREFIXES = ['/app'];

function isLegacyInlinePath(reqPath) {
  return LEGACY_INLINE_PREFIXES.some(
    (p) => reqPath === p || reqPath.startsWith(`${p}/`)
  );
}

function buildCsp({ allowLegacyInline }) {
  const scriptSrc = allowLegacyInline
    ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://www.gstatic.com https://apis.google.com https://accounts.google.com"
    : "script-src 'self' 'wasm-unsafe-eval' https://www.gstatic.com https://apis.google.com https://accounts.google.com";
  return [
    "default-src 'self'",
    scriptSrc,
    // Style attribute usage is pervasive in the canvas-driven UI; styles are
    // not a script-execution vector under this script-src.
    // Fonts are self-hosted under /fonts (Geist, GeistMono, InstrumentSerif —
    // licenses in public/fonts/). Google Fonts origins were removed (VIP-024,
    // issue #789): no shipped asset references fonts.googleapis.com/gstatic.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    // Dev server: allow Google auth/Drive when testing Drive import/export locally.
    "connect-src 'self' data: blob: https://www.googleapis.com https://content.googleapis.com https://oauth2.googleapis.com https://accounts.google.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://firestore.googleapis.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-src https://accounts.google.com https://apis.google.com https://docs.google.com",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * Express middleware factory.
 * @param {object} [options]
 * @param {boolean} [options.legacyInline=true] Honor the scoped legacy
 *   inline-script exception. Set false once public/app is migrated.
 * @returns {import('express').RequestHandler}
 */
export function securityHeaders(options = {}) {
  const { legacyInline = true } = options;

  return function securityHeadersMiddleware(req, res, next) {
    // ── Cross-origin isolation (required for high-resolution timers/WASM threads)
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    // ── Hardening
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    // Microphone is DENIED for all origins: live-mic processing is forbidden.
    res.setHeader('Permissions-Policy', 'microphone=(), camera=(), geolocation=()');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
    }

    // ── Content Security Policy
    const allowLegacyInline = legacyInline && isLegacyInlinePath(req.path);
    res.setHeader('Content-Security-Policy', buildCsp({ allowLegacyInline }));

    next();
  };
}

export default securityHeaders;
