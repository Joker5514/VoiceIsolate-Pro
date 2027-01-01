#!/usr/bin/env node
/* ============================================
   VoiceIsolate Pro v25 — Local Dev Server
   Express 5 + COOP/COEP for SharedArrayBuffer
   Threads from Space v13 · server.js
   Mobile-ready: Capacitor Android/iOS support
   ============================================ */
'use strict';

import express from 'express';
import rateLimit from 'express-rate-limit';
import { readFileSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { basename, dirname, join } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import apiRouter, { startOutboxDrain } from './api-routes/index.js';
import { securityHeaders } from './server/securityHeaders.js';
import { resolveModelCdnBase } from './server/modelCdn.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = dirname(__filename);

// Model provisioning is never a side effect of starting the server: uploading
// to Vercel Blob (network writes + a manifest rewrite) runs only through the
// explicit `pnpm models:upload:blob -- --yes` command.

// MODEL_CDN_BASE_URL (Cloudflare R2) wins when set; Vercel Blob is the
// transition fallback. See server/modelCdn.js.
const MODEL_CDN_BASE = resolveModelCdnBase();

const PORT       = process.env.PORT || 3000;
const APP_VERSION = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf8')).version;
const app        = express();
app.disable('x-powered-by');

// ── Security headers (Layer 0 — see server/securityHeaders.js) ──────────
app.use(securityHeaders());

// ── API Routes ──────────────────────────────────────────────────────────
app.use('/api', apiRouter);

// ── Optional Blob fallback for unshipped models not present locally (e.g. Demucs) ──
// Shipped isolation and diarization ONNX files are served from public/ below.
// This proxy only runs when the local file is missing; a blocked Blob store will 403.
// Bare model filenames only: no separators, no parent refs, no leading dot.
// Anything else is rejected before it can reach a filesystem path or the
// upstream Blob URL (CodeQL js/path-injection, alert #8).
const MODEL_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.onnx$/;

async function proxyOnnxFromBlob(req, res, next) {
  const filename = req.params.filename;
  if (!filename || !filename.endsWith('.onnx')) return next();
  if (!MODEL_FILENAME_RE.test(filename) || filename.includes('..') || basename(filename) !== filename) {
    return res.status(400).json({ error: 'Invalid model filename' });
  }
  const localPath = join(__dirname, 'public', 'app', 'models', filename);
  const altLocal = join(__dirname, 'public', 'models', filename);
  if (existsSync(localPath) || existsSync(altLocal)) return next();
  try {
    const upstream = await fetch(`${MODEL_CDN_BASE}/${encodeURIComponent(filename)}`);
    if (!upstream.ok) return res.status(upstream.status).json({ error: `Model not found: ${filename}` });
    res.setHeader('Content-Type', 'application/octet-stream');
    // Model files are content-stable per filename (manifest pins sha256);
    // long immutable cache keeps CDN egress off the origin.
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    const etag = upstream.headers.get('etag');
    if (etag) res.setHeader('ETag', etag);
    const length = upstream.headers.get('content-length');
    if (length) res.setHeader('Content-Length', length);
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (upstream.body) {
      await pipeline(Readable.fromWeb(upstream.body), res);
    } else {
      res.end(Buffer.from(await upstream.arrayBuffer()));
    }
  } catch (err) {
    next(err);
  }
}

// The proxy performs an upstream fetch + stream per request, so it gets its
// own rate limit (CodeQL js/missing-rate-limiting, alert #9). Generous enough
// for a client pulling every shipped model; static files stay unlimited.
const modelProxyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.MODEL_PROXY_RATE_LIMIT_MAX) || 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many model requests. Try again later.' },
});

app.get('/app/models/:filename', modelProxyLimiter, proxyOnnxFromBlob);
app.get('/models/:filename', modelProxyLimiter, proxyOnnxFromBlob);

// ── Model files caching ──────────────────────────────────────────────────
app.use('/app/models', express.static(join(__dirname, 'public', 'app', 'models'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.onnx')) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    }
  }
}));

app.use('/models', express.static(join(__dirname, 'public', 'models'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.onnx')) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    }
  },
}));

// ── Serve /src (4-layer Stem-Split & Live-Mix modules — see CLAUDE.md) ──
// AudioWorklet addModule requires correct JS MIME + CORP for COEP pages.
app.use('/src', express.static(join(__dirname, 'src'), {
  setHeaders: (res, filePath) => {
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (filePath.endsWith('.js')) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

// ── Serve /public ────────────────────────────────────────────────────────
app.use(express.static(join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.js') && filePath.includes('worker')) {
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    }
    // Firefox refuses streaming WASM compile unless the response is
    // application/wasm. Pin it even if the host MIME map drifts.
    if (filePath.endsWith('.wasm')) {
      res.setHeader('Content-Type', 'application/wasm');
    }
  }
}));

// ── Health check endpoint ────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// ── Start ────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`VoiceIsolate Pro Dev Server running on port ${PORT}`);
  });
  startOutboxDrain();
}
export { app };
