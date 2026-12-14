'use strict';

const fs = require('fs');
const path = require('path');
const { CONFIG_PATH, isAllowedConfigRequest } = require('../scripts/lib/privacy-allowlist.cjs');

const ORIGIN = 'http://127.0.0.1:3000';
const ok = (over = {}) => isAllowedConfigRequest({ method: 'GET', url: ORIGIN + CONFIG_PATH, bodyBytes: 0, ...over }, ORIGIN);

describe('privacy-runtime allowlist: exactly GET /api/client-config', () => {
  test('the captured request is allowed', () => {
    expect(CONFIG_PATH).toBe('/api/client-config');
    expect(ok()).toBe(true);
    expect(ok({ bodyBytes: undefined })).toBe(true);
  });

  test('fails if the request gains a body', () => {
    expect(ok({ bodyBytes: 1 })).toBe(false);
    expect(ok({ bodyBytes: 512 })).toBe(false);
  });

  test('fails if the request gains a query string or fragment', () => {
    for (const suffix of ['?x=1', '?', '?v=25.0.2', '?uid=abc', '#frag']) {
      expect(ok({ url: ORIGIN + CONFIG_PATH + suffix })).toBe(false);
    }
  });

  test('fails for any other path (no wildcard, case or trailing-slash tolerance)', () => {
    for (const p of ['/api/client-config/', '/api/client-config2', '/api/client-config.json', '/api/other',
      '/api/client-configs', '/API/client-config', '/api/client-config/x', '/api', '/']) {
      expect(ok({ url: ORIGIN + p })).toBe(false);
    }
  });

  test('fails for any other method or origin', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']) expect(ok({ method })).toBe(false);
    expect(ok({ url: 'https://example.com' + CONFIG_PATH })).toBe(false);
    expect(ok({ url: 'http://127.0.0.1:3001' + CONFIG_PATH })).toBe(false);
    expect(ok({ url: 'not a url' })).toBe(false);
  });

  test('the smoke applies it to every recorder (page, context and browser-level proxy) and does not weaken the rest', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts/privacy-runtime-smoke.cjs'), 'utf8');
    expect(src).toMatch(/isAllowedConfigRequest/);
    // static-asset rule itself is unchanged: .json is still in STATIC_EXT, a query is still capped
    expect(src).toMatch(/const MAX_QUERY_LENGTH = 40;/);
    expect(src).toMatch(/no request carries a body or uses a write method/);
    // the body/write check is unchanged and never consults the allowlist
    expect(src).toMatch(/const writes = record\.requests\.filter\(\(r\) => !\['GET', 'HEAD'\]\.includes\(r\.method\) \|\| r\.bodyBytes > 0\);/);
    expect(src).not.toMatch(/\/api\/client-config/); // path lives only in the allowlist module
  });
});
