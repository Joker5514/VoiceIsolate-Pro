/**
 * Model-proxy hardening regressions (Dec 26 2026 triage):
 * - CodeQL js/path-injection (alert #8): traversal / separator filenames must
 *   be rejected before reaching fs paths or the upstream Blob URL.
 * - CodeQL js/missing-rate-limiting (alert #9): the proxy routes are rate
 *   limited; exceeding the budget returns 429.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.MODEL_PROXY_RATE_LIMIT_MAX = '3';

const request = require('supertest');

describe('Model proxy security', () => {
  let app;

  beforeAll(async () => {
    const serverModule = await import('../server.js');
    app = serverModule.app;
  });

  test('rejects parent-traversal model filename with 400', async () => {
    const res = await request(app).get('/app/models/..%2f..%2fsecret.onnx');
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/Invalid model filename/);
  });

  test('rejects embedded dot-dot model filename with 400', async () => {
    const res = await request(app).get('/models/evil..onnx');
    expect(res.statusCode).toBe(400);
  });

  test('rate limits the proxy after the configured budget (429)', async () => {
    // Two requests already spent above (shared limiter across both mounts is
    // per-IP; budget is 3). One more is allowed through to the handler, the
    // next must be limited.
    const third = await request(app).get('/models/evil..onnx');
    expect(third.statusCode).toBe(400);
    const fourth = await request(app).get('/models/evil..onnx');
    expect(fourth.statusCode).toBe(429);
  });
});
