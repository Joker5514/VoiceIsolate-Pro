#!/usr/bin/env node
/**
 * Cross-platform static build: public/ + src/ → build/
 * Replaces Unix-only mkdir/cp in package.json for Windows CI/dev.
 */
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { computePrecache, stampServiceWorker } = createRequire(import.meta.url)('./sw-precache.cjs');
const { findWrapperDrift } = await import('./generate-classic-worker-wrappers.mjs');

// Classic-worker wrappers are generated from src/core (single source).
// A stale wrapper would ship different DSP than the tested core: fail loud.
const wrapperDrift = findWrapperDrift(ROOT);
if (wrapperDrift.length) {
  for (const d of wrapperDrift) {
    console.error(`[build] ${d.wrapper} is stale vs ${d.core}. Run: pnpm workers:generate`);
  }
  process.exit(1);
}
const BUILD = path.join(ROOT, 'build');
const PUBLIC = path.join(ROOT, 'public');
const SRC = path.join(ROOT, 'src');

function cpRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) cpRecursive(from, to);
    else fs.copyFileSync(from, to);
  }
}

if (fs.existsSync(BUILD)) fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });
cpRecursive(PUBLIC, BUILD);
const buildSrc = path.join(BUILD, 'src');
if (fs.existsSync(buildSrc)) fs.rmSync(buildSrc, { recursive: true, force: true });
cpRecursive(SRC, buildSrc);

// Stamp the copied service worker from the complete served tree: any content
// change gives a new worker script, a fresh precache and cleanup of old
// caches. (Capacitor upgrades also retain WebView service-worker storage.)
const swPath = path.join(BUILD, 'app', 'sw.js');
const { cacheVersion, precacheUrls } = computePrecache({ root: BUILD });
stampServiceWorker(swPath, { cacheVersion, precacheUrls });

console.log(`[build] Copied public/ + src/ → build/ (${cacheVersion}, ${precacheUrls.length} precached)`);
