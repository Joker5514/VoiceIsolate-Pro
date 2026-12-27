/**
 * tests/electron-vip-csp.test.js
 *
 * VIP-025 / tracker #886: the vip:// custom protocol serves ONE strict
 * Content Security Policy on every response. The Engineer shell's inline
 * blocks and import map were extracted to same-origin files, retiring the
 * scoped 'unsafe-inline' exception. Pins:
 *  - no 'unsafe-inline' / 'unsafe-eval' scripts, no inline handlers;
 *  - WASM, workers/worklets, auth and Drive flows still allowed;
 *  - no Google Fonts origins and no CDN model hosts;
 *  - shipped HTML carries no inline <script> and no on* handlers, so the
 *    strict policy cannot silently break a surface;
 *  - main.cjs wiring: bypassCSP false, packaged builds cannot be flipped
 *    into dev mode by env, vip:// host pinned to "app", error responses
 *    carry the headers, device permissions denied by default.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const csp = require('../electron/vip-csp.cjs');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function directives(policy) {
  const out = {};
  for (const part of policy.split(';')) {
    const [name, ...rest] = part.trim().split(/\s+/);
    if (name) out[name] = rest.join(' ');
  }
  return out;
}

describe('vip:// Content Security Policy (VIP-025)', () => {
  test('strict policy carries no inline-script or eval allowance', () => {
    const d = directives(csp.VIP_CSP);
    expect(d['script-src']).not.toContain("'unsafe-inline'");
    expect(d['script-src']).not.toContain("'unsafe-eval'");
    expect(d['script-src']).toContain("'self'");
    expect(d['script-src']).toContain("'wasm-unsafe-eval'");
    expect(d['script-src-attr']).toBe("'none'");
  });

  test('policy keeps WASM, workers, auth and Drive flows working', () => {
    const d = directives(csp.VIP_CSP);
    expect(d['worker-src']).toContain("'self'");
    expect(d['worker-src']).toContain('blob:');
    expect(d['worker-src']).toContain("'wasm-unsafe-eval'");
    expect(d['connect-src']).toContain('https://www.googleapis.com');
    expect(d['connect-src']).toContain('https://identitytoolkit.googleapis.com');
    expect(d['frame-src']).toContain('https://accounts.google.com');
    expect(d['frame-src']).toContain('https://docs.google.com');
    expect(d['default-src']).toBe("'self'");
  });

  test('policy never references Google Fonts or CDN model hosts', () => {
    expect(csp.VIP_CSP).not.toContain('fonts.googleapis.com');
    expect(csp.VIP_CSP).not.toContain('fonts.gstatic.com');
    expect(csp.VIP_CSP).not.toContain('blob.vercel-storage.com');
  });

  test('every response gets the same strict policy and hardening set', () => {
    const headers = csp.vipSecurityHeaders();
    expect(headers['Content-Security-Policy']).toBe(csp.VIP_CSP);
    expect(headers['Cross-Origin-Opener-Policy']).toBe('same-origin');
    expect(headers['Cross-Origin-Embedder-Policy']).toBe('require-corp');
    expect(headers['Cross-Origin-Resource-Policy']).toBe('same-origin');
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(headers['X-Frame-Options']).toBe('DENY');
    expect(headers['Permissions-Policy']).toContain('microphone=()');
    expect(headers['Content-Security-Policy']).toContain("object-src 'none'");
    expect(headers['Content-Security-Policy']).toContain("frame-ancestors 'none'");
  });

  test('shipped HTML has no inline scripts or inline handlers to break', () => {
    const htmlFiles = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.html')) htmlFiles.push(full);
      }
    };
    walk(path.join(ROOT, 'public'));
    expect(htmlFiles.length).toBeGreaterThan(0);
    for (const file of htmlFiles) {
      const html = fs.readFileSync(file, 'utf8');
      const rel = path.relative(ROOT, file);
      for (const m of html.matchAll(/<script([^>]*)>/g)) {
        expect(`${rel}: ${m[0]}`).toMatch(/src=/);
      }
      expect(html).not.toMatch(/\son[a-z]+=/i);
      expect(html).not.toContain('type="importmap"');
    }
  });

  test('extracted Engineer boot files exist and are wired from the shell', () => {
    const html = read('public/app/index.html');
    for (const f of ['three-loader.js', 'engineer-boot.js', 'module-error-guard.js',
      'boot-splash-dismiss.js', 'resize-observer-guard.js']) {
      expect(fs.existsSync(path.join(ROOT, 'public/app', f))).toBe(true);
      expect(html).toContain(`src="./${f}"`);
    }
    // Import map retired: the loader imports the vendored path directly.
    expect(read('public/app/three-loader.js')).toContain("import('/lib/three.module.min.js')");
    // Dead paywall stripped Dec 26: nothing shipped may load it (its only
    // API call was /api/checkout on a static origin with no API deployed).
    expect(fs.existsSync(path.join(ROOT, 'public/app/paywall.js'))).toBe(false);
    expect(html).not.toContain('paywall');
  });
});

describe('main.cjs wiring', () => {
  const src = read('electron/main.cjs');

  test('protocol handler sets the CSP from vip-csp.cjs, errors included', () => {
    expect(src).toMatch(/require\('\.\/vip-csp\.cjs'\)/);
    expect(src).toMatch(/vipSecurityHeaders\(\)/);
    // 404/405 responses carry the headers too.
    expect(src).toMatch(/status: 404,[\s\S]{0,160}vipSecurityHeaders\(\)/);
    expect(src).toMatch(/status: 405/);
  });

  test('CSP is enforced (bypassCSP stays false)', () => {
    expect(src).toMatch(/bypassCSP:\s*false/);
  });

  test('packaged builds cannot be flipped into dev mode by the environment', () => {
    expect(src).toMatch(/const isDev = !app\.isPackaged;/);
    expect(src).not.toMatch(/VIP_ELECTRON_DEV === '1' \|\|/);
  });

  test('vip:// host is pinned to the app origin', () => {
    expect(src).toMatch(/u\.hostname !== 'app'/);
  });

  test('device permissions are denied by default', () => {
    expect(src).toMatch(/setPermissionRequestHandler/);
    expect(src).toMatch(/setPermissionCheckHandler/);
    expect(src).toMatch(/isAllowedAppPermissionRequest/);
    expect(src).toMatch(/requestingUrl/);
    expect(read('electron/navigation-policy.cjs')).toMatch(/isMainFrame !== true/);
    expect(src).toMatch(/will-attach-webview/);
  });

  test('the hardened SAM proxy is still the only renderer path to the local worker', () => {
    expect(src).toMatch(/sam-proxy\.cjs/);
  });
});
