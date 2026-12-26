/**
 * Production routing / worklet-path safety (static evidence).
 * Guards against HTML-as-JS and retired worklet URLs.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
const vercelIgnore = fs.readFileSync(path.join(ROOT, '.vercelignore'), 'utf8');
const deadWorklet = fs.readFileSync(
  path.join(ROOT, 'public/app/voice-isolate-processor.js'),
  'utf8',
);
const mlHost = fs.readFileSync(path.join(ROOT, 'src/pipeline/MLWorkerHost.js'), 'utf8');
const playback = fs.readFileSync(path.join(ROOT, 'src/pipeline/PlaybackMixer.js'), 'utf8');

describe('Production routing safety', () => {
  test('vercel outputDirectory is public (authoritative deploy source)', () => {
    expect(vercel.outputDirectory).toBe('public');
  });

  test('static Vercel deployment does not rewrite to an ignored serverless handler', () => {
    const rewrites = vercel.rewrites || [];
    const apiRewrite = rewrites.find((rule) =>
      rule.source === '/api/:path*' || rule.destination === '/api/handler',
    );

    expect(vercelIgnore).toMatch(/^api\/$/m);
    expect(vercelIgnore).toMatch(/^api-routes\/$/m);
    expect(apiRewrite).toBeUndefined();
  });

  test('no SPA catch-all: unknown paths are real 404s, not soft-200 homepage', () => {
    // The landing is a static multi-page site (/, /app/, /download/,
    // /privacy/) with no client-side routing, so a catch-all rewrite to
    // /index.html only manufactured soft-404s (Dec 26 2026 audit M7).
    const catchAll = (vercel.rewrites || []).find((r) => r.destination === '/index.html');
    expect(catchAll).toBeUndefined();
    // Vercel serves public/404.html with a 404 status for unknown paths.
    const notFound = fs.readFileSync(path.join(ROOT, 'public/404.html'), 'utf8');
    expect(notFound).toMatch(/404/);
    expect(notFound).toMatch(/href="\/app\/"/);
    // Directory routes without trailing slash redirect instead of 404ing.
    const redirects = Object.fromEntries((vercel.redirects || []).map((r) => [r.source, r.destination]));
    expect(redirects['/app']).toBe('/app/');
    expect(redirects['/privacy']).toBe('/privacy/');
    expect(redirects['/download']).toBe('/download/');
  });

  test('sitemap lists only real routes and robots.txt points at it', () => {
    const sitemap = fs.readFileSync(path.join(ROOT, 'public/sitemap.xml'), 'utf8');
    const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    expect(locs).toEqual([
      'https://voice-isolate-pro.vercel.app/',
      'https://voice-isolate-pro.vercel.app/app/',
      'https://voice-isolate-pro.vercel.app/download/',
      'https://voice-isolate-pro.vercel.app/privacy/',
    ]);
    const robots = fs.readFileSync(path.join(ROOT, 'public/robots.txt'), 'utf8');
    expect(robots).toContain('Sitemap: https://voice-isolate-pro.vercel.app/sitemap.xml');
  });

  test('COOP/COEP isolation headers remain configured', () => {
    const all = JSON.stringify(vercel.headers || []);
    expect(all).toContain('Cross-Origin-Opener-Policy');
    expect(all).toContain('same-origin');
    expect(all).toContain('Cross-Origin-Embedder-Policy');
    expect(all).toContain('require-corp');
  });

  test('global *.js header rule does not force Content-Type (avoids HTML-as-JS)', () => {
    const jsRule = (vercel.headers || []).find((h) => h.source === '/(.*\\.js)');
    expect(jsRule).toBeTruthy();
    const keys = (jsRule.headers || []).map((x) => x.key);
    expect(keys).not.toContain('Content-Type');
    expect(keys).toContain('Cross-Origin-Resource-Policy');
  });

  test('retired voice-isolate-processor is real JS that throws (not SPA HTML)', () => {
    expect(deadWorklet).toMatch(/throw new Error/);
    expect(deadWorklet).toMatch(/retired|removed|GateProcessor/i);
    expect(deadWorklet).not.toMatch(/<!DOCTYPE html>/i);
  });

  test('canonical ML worker path is /src/workers/MLWorker.js', () => {
    expect(mlHost).toContain('/src/workers/MLWorker.js');
    expect(mlHost).not.toMatch(/['"]\/app\/ml-worker\.js['"]/);
  });

  test('playback worklets are Gate + DeEsser + TruePeakLimiter only', () => {
    expect(playback).toContain('/src/workers/GateProcessor.js');
    expect(playback).toContain('/src/workers/DeEsserProcessor.js');
    expect(playback).toContain('/src/workers/TruePeakLimiterProcessor.js');
  });

  test('microphone is denied in vercel Permissions-Policy', () => {
    const all = JSON.stringify(vercel.headers || []);
    expect(all).toMatch(/microphone=\(\)/);
  });
});
