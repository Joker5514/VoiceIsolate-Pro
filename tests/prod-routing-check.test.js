'use strict';

/**
 * Dec 26 cleanup — prod-verify network routing assertions.
 * Unknown paths must be real 404s (no soft-200), /api/health a JSON 404 on
 * the static origin, /app/ a 200. A soft-200 failure must point at the
 * Vercel dashboard preset/rewrites, never invite a catch-all rewrite.
 */

function fakeResponse(status, { contentType = 'text/html', body = '' } = {}) {
  return {
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => body,
  };
}

function fakeFetch(routes) {
  return async (url) => {
    const { pathname } = new URL(url);
    const route = routes[pathname];
    if (!route) throw new Error(`unexpected fetch ${pathname}`);
    if (route instanceof Error) throw route;
    return route;
  };
}

const HEALTHY = {
  '/app/': fakeResponse(200),
  '/api/health': fakeResponse(404, {
    contentType: 'application/json; charset=utf-8',
    body: JSON.stringify({ error: 'not_found', path: '/api/health' }),
  }),
  '/__vip_prod_verify_unknown__': fakeResponse(404),
};

describe('prod routing check', () => {
  let checkProdRouting;
  beforeAll(async () => {
    ({ checkProdRouting } = await import('../scripts/prod-routing-check.mjs'));
  });

  test('passes when /app/ is 200, /api/health is JSON 404, unknown is 404', async () => {
    const { ok, results } = await checkProdRouting({
      baseUrl: 'https://example.test',
      fetchImpl: fakeFetch(HEALTHY),
    });
    expect(ok).toBe(true);
    expect(results.map((r) => [r.id, r.status, r.ok])).toEqual([
      ['app', 200, true],
      ['api-health', 404, true],
      ['unknown', 404, true],
    ]);
  });

  test('soft-200 unknown path fails and names the Vercel preset, not a catch-all fix', async () => {
    const { ok, results } = await checkProdRouting({
      baseUrl: 'https://example.test/',
      fetchImpl: fakeFetch({ ...HEALTHY, '/__vip_prod_verify_unknown__': fakeResponse(200) }),
    });
    expect(ok).toBe(false);
    const unknown = results.find((r) => r.id === 'unknown');
    expect(unknown.ok).toBe(false);
    expect(unknown.detail).toContain('expected 404, got 200');
    expect(unknown.detail).toMatch(/Vercel dashboard/);
    expect(unknown.detail).toMatch(/Do not add a catch-all/);
  });

  test('/api/health answering HTML (soft-404) fails the JSON assertion', async () => {
    const { ok, results } = await checkProdRouting({
      baseUrl: 'https://example.test',
      fetchImpl: fakeFetch({ ...HEALTHY, '/api/health': fakeResponse(200, { body: '<html>landing</html>' }) }),
    });
    expect(ok).toBe(false);
    const health = results.find((r) => r.id === 'api-health');
    expect(health.detail).toContain('expected 404, got 200');
    expect(health.detail).toMatch(/JSON/);
  });

  test('a redirecting /app/ and a network error are failures, not passes', async () => {
    const { ok, results } = await checkProdRouting({
      baseUrl: 'https://example.test',
      fetchImpl: fakeFetch({
        ...HEALTHY,
        '/app/': fakeResponse(308),
        '/__vip_prod_verify_unknown__': new Error('socket hang up'),
      }),
    });
    expect(ok).toBe(false);
    expect(results.find((r) => r.id === 'app').detail).toContain('expected 200, got 308');
    const unknown = results.find((r) => r.id === 'unknown');
    expect(unknown.status).toBeNull();
    expect(unknown.detail).toContain('socket hang up');
  });
});
