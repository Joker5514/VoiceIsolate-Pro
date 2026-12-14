'use strict';

/**
 * The single dynamic same-origin request the privacy-runtime smoke tolerates.
 *
 *   GET /api/client-config
 *
 * What it is: a body-less, same-origin GET that returns the app's public client
 * configuration as JSON: { rcApiKeyAndroid, rcApiKeyIos, googleOAuthClientId,
 * googleApiKey, googleAppId }. These are the RevenueCat public SDK keys and the
 * Google Drive picker client id / API key / app id, all public by design (they
 * ship to every browser). The request sends no audio and no user data: captured
 * on 2026-12-13 against server.js it had no cookies, no auth header, no query,
 * no body, and only the browser's default headers plus a same-origin Referer
 * (see echo-artifacts/mission-100/pass6/client-config-capture.txt).
 *
 * Why it exists: the values come from environment variables at runtime
 * (server.js and the Vercel function), not from the build, so the browser asks
 * for them once at boot (GoogleDriveBridge.loadDriveClientConfig, landing.js,
 * app.js). Randy decided to keep it (no build-time baking, vercel-build.js is
 * untouched) and allowlist exactly this request instead.
 *
 * It is deliberately NOT a wildcard: any other path, a trailing slash, a query
 * string (even an empty "?"), a fragment, a body, a different method (HEAD
 * included) or another origin is still a failure. tests/privacy-runtime-config-
 * allowlist.test.js pins that.
 */
const CONFIG_PATH = '/api/client-config';

/**
 * @param {{ method: string, url: string, bodyBytes?: number }} req
 * @param {string} origin the app origin, e.g. http://127.0.0.1:3000
 * @returns {boolean}
 */
function isAllowedConfigRequest(req, origin) {
  if (!req || req.method !== 'GET') return false;
  if (req.bodyBytes && req.bodyBytes > 0) return false;
  const raw = String(req.url);
  // Raw-string checks: URL() normalises away an empty "?" and "#".
  if (raw.includes('?') || raw.includes('#')) return false;
  let u;
  try { u = new URL(raw); } catch { return false; }
  return u.origin === origin && u.pathname === CONFIG_PATH && raw === origin + CONFIG_PATH;
}

module.exports = { CONFIG_PATH, isAllowedConfigRequest };
