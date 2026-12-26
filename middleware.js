/**
 * VoiceIsolate Pro — Edge Middleware: real 404 for /api/* on the static site.
 *
 * Deployment boundary (see .vercelignore + api/handler.js): the Vercel
 * production deployment is STATIC ONLY. `api/` and `api-routes/` are excluded,
 * so no serverless API (health, checkout, license, sync, client-config) is
 * deployed on the web origin. Without this middleware, the hosting layer's
 * SPA-style fallback answers /api/* with the landing page HTML and a 200
 * status (soft-404), which makes API clients parse HTML as JSON and makes
 * health checks report a dead API as healthy.
 *
 * This middleware is scoped by matcher to /api/* only; every other path
 * (landing, /app/, /download/, /privacy/, static assets, models, workers)
 * is untouched, so COOP/COEP isolation and asset serving cannot regress.
 *
 * REMOVAL CONDITION: when the API is intentionally deployed on this origin
 * (api/ un-excluded, env configured, function smoke tests enabled), delete
 * this file in the same change — otherwise it will shadow the real API.
 */

export const config = {
  matcher: '/api/:path*',
};

export default function middleware(request) {
  const { pathname } = new URL(request.url);
  return new Response(
    JSON.stringify({
      error: 'not_found',
      message:
        'No API is deployed on this origin. VoiceIsolate Pro web is a static, on-device app; paid plans, license activation, and cloud sync are not offered here.',
      path: pathname,
    }),
    {
      status: 404,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    },
  );
}
