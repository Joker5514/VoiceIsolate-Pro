/**
 * /api/* soft-404 guard (Dec 26 2026 Lane F audit).
 *
 * The Vercel deployment is static-only (api/ + api-routes/ are in
 * .vercelignore), but prod answered /api/health with landing HTML + 200.
 * Root middleware.js is matcher-scoped to /api/* and returns a real 404
 * JSON body. It must never widen to page/asset paths, and it must be
 * deleted in the same change that intentionally deploys the API.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

describe('api soft-404 middleware', () => {
  let middleware;
  let config;

  beforeAll(async () => {
    const mod = await import('../middleware.js');
    middleware = mod.default;
    config = mod.config;
  });

  test('matcher is scoped to /api/* only (pages/assets untouched)', () => {
    expect(config.matcher).toBe('/api/:path*');
  });

  test.each(['/api/health', '/api/checkout', '/api/client-config', '/api/sync/pull'])(
    '%s returns real 404 JSON, not landing HTML',
    async (pathname) => {
      const res = middleware(new Request(`https://voice-isolate-pro.vercel.app${pathname}`));
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toMatch(/application\/json/);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = await res.json();
      expect(body.error).toBe('not_found');
      expect(body.path).toBe(pathname);
      expect(body.message).toMatch(/No API is deployed/);
    },
  );

  test('static-only boundary still holds: api dirs ignored, no api rewrite', () => {
    const ignore = fs.readFileSync(path.join(ROOT, '.vercelignore'), 'utf8');
    expect(ignore).toMatch(/^api\/$/m);
    expect(ignore).toMatch(/^api-routes\/$/m);
    const vercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    const apiRewrite = (vercel.rewrites || []).find((r) => String(r.source).startsWith('/api'));
    expect(apiRewrite).toBeUndefined();
  });

  test('landing copy does not promise billing/sign-in on the web origin', () => {
    const landing = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    expect(landing).not.toMatch(/billing features only contact/);
    expect(landing).toMatch(/Paid plans, license activation, and cloud sync are not sold or offered on this website/);
  });
});
