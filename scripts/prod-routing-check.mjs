#!/usr/bin/env node
/**
 * Production routing contract — network tier of `pnpm prod:verify`.
 *
 * The static site has no client-side routing and deliberately no SPA
 * catch-all rewrite (a catch-all manufactures soft-404s). Nothing in this
 * repository can make an unknown path answer 200: `vercel.json` has no
 * catch-all, `public/404.html` exists, and `middleware.js` scopes a real
 * JSON 404 to `/api/*`. So when this check fails on the unknown path while
 * `/api/health` still 404s as JSON, the cause is Vercel dashboard state —
 * framework preset, dashboard rewrites/redirects, or a stale deployed SHA —
 * not application code. Fix it in the Vercel project settings (Framework
 * Preset = Other, no dashboard rewrites); do NOT add a catch-all rewrite,
 * which would bake the soft-404 into the repo.
 *
 * Contract (redirects are not followed, so a bounce to the homepage fails
 * instead of masquerading as success):
 *   GET /app/                          -> 200
 *   GET /api/health                    -> 404, JSON body (static origin, no API deployed)
 *   GET /__vip_prod_verify_unknown__   -> 404 (never a soft-200)
 *
 * Usage: node scripts/prod-routing-check.mjs [--base-url https://…]
 *        VIP_PROD_URL=https://… node scripts/prod-routing-check.mjs
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BASE_URL = 'https://voice-isolate-pro.vercel.app';
export const UNKNOWN_PATH = '/__vip_prod_verify_unknown__';

export const ROUTING_CHECKS = [
  { id: 'app', path: '/app/', expectStatus: 200 },
  { id: 'api-health', path: '/api/health', expectStatus: 404, expectJson: true },
  { id: 'unknown', path: UNKNOWN_PATH, expectStatus: 404 },
];

const PRESET_HINT =
  'unknown path is not a real 404 while the repo has no catch-all rewrite: ' +
  'check the Vercel dashboard (Framework Preset = Other, no dashboard ' +
  'rewrites/redirects, deployed SHA is current). Do not add a catch-all ' +
  'rewrite to vercel.json — that manufactures the soft-404.';

async function fetchCheck(baseUrl, check, fetchImpl, timeoutMs) {
  const url = new URL(check.path, baseUrl).href;
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: check.expectJson ? 'application/json' : '*/*' },
    });
  } catch (err) {
    return { ...check, url, ok: false, status: null, detail: `request failed: ${err?.message || err}` };
  }
  const problems = [];
  if (response.status !== check.expectStatus) {
    problems.push(`expected ${check.expectStatus}, got ${response.status}`);
  }
  if (check.expectJson) {
    const contentType = response.headers?.get?.('content-type') || '';
    if (!/application\/json/i.test(contentType)) {
      problems.push(`expected JSON content-type, got ${contentType || '(none)'}`);
    }
    try {
      const body = JSON.parse(await response.text());
      if (!body || typeof body !== 'object' || !('error' in body)) {
        problems.push('JSON body has no "error" field');
      }
    } catch {
      problems.push('body is not parseable JSON');
    }
  }
  if (check.id === 'unknown' && problems.length) problems.push(PRESET_HINT);
  return {
    ...check,
    url,
    ok: problems.length === 0,
    status: response.status,
    detail: problems.join('; ') || `status ${response.status} as expected`,
  };
}

/**
 * @param {{ baseUrl?: string, fetchImpl?: typeof fetch, timeoutMs?: number }} opts
 * @returns {Promise<{ baseUrl: string, ok: boolean, results: object[] }>}
 */
export async function checkProdRouting({ baseUrl = DEFAULT_BASE_URL, fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  const normalized = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const results = [];
  for (const check of ROUTING_CHECKS) {
    results.push(await fetchCheck(normalized, check, fetchImpl, timeoutMs));
  }
  return { baseUrl: normalized, ok: results.every((r) => r.ok), results };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const baseArg = args.find((a) => a.startsWith('--base-url'));
  const baseUrl = (baseArg
    ? (baseArg.includes('=') ? baseArg.split('=')[1] : args[args.indexOf(baseArg) + 1])
    : null) || process.env.VIP_PROD_URL || DEFAULT_BASE_URL;
  const { ok, results } = await checkProdRouting({ baseUrl });
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id} GET ${r.path} — ${r.detail}`);
  }
  console.log(`[prod-routing] ${ok ? 'PASS' : 'FAIL'} against ${baseUrl}`);
  process.exit(ok ? 0 : 1);
}
