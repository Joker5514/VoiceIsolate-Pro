'use strict';

/**
 * Dec 26 cleanup lane regressions:
 *  - dead paywall.js (28.7 KB, loaded by nothing, only /api/checkout caller
 *    on a static origin with no API deployed) is not shipped or precached;
 *  - deploy docs tell the vercel.json truth (deploymentEnabled.main: true,
 *    ungated auto-deploy) instead of claiming a CI gate that does not exist.
 *    Flipping deploymentEnabled is Randy's call; this pins docs to reality.
 */
const fs = require('fs');
const path = require('path');
const { computePrecache } = require('../scripts/sw-precache.cjs');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('dead paywall is stripped from the shipped static web', () => {
  test('public/app/paywall.js does not exist and is not precached', () => {
    expect(fs.existsSync(path.join(ROOT, 'public/app/paywall.js'))).toBe(false);
    const { precacheUrls } = computePrecache({
      root: path.join(ROOT, 'public'),
      srcDir: path.join(ROOT, 'src'),
    });
    expect(precacheUrls).not.toContain('/app/paywall.js');
    // The strip must not gut the offline graph.
    expect(precacheUrls).toContain('/app/index.html');
    expect(precacheUrls).toContain('/app/app.js');
  });

  test('nothing shipped loads a paywall script or calls /api/checkout', () => {
    const shipped = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walk(abs);
        else if (/\.(html|js)$/.test(e.name)) shipped.push(abs);
      }
    };
    walk(path.join(ROOT, 'public'));
    walk(path.join(ROOT, 'src'));
    for (const abs of shipped) {
      const src = fs.readFileSync(abs, 'utf8');
      expect({ file: path.relative(ROOT, abs), paywall: /paywall\.js/.test(src) })
        .toEqual({ file: path.relative(ROOT, abs), paywall: false });
      expect(src).not.toContain('/api/checkout');
    }
  });
});

describe('deploy docs match vercel.json (ungated auto-deploy)', () => {
  const vercel = JSON.parse(read('vercel.json'));
  const deploy = read('.github/workflows/deploy.yml');
  const runbook = read('docs/releases/RELEASE_RUNBOOK.md');

  test('deploymentEnabled.main stays true (not flipped by this cleanup)', () => {
    expect(vercel.git.deploymentEnabled.main).toBe(true);
  });

  test('deploy.yml and runbook state auto-deploy truth, no false gate claim', () => {
    for (const doc of [deploy, runbook]) {
      expect(doc).toMatch(/deploymentEnabled\.main[^\n]*true/);
      expect(doc).toMatch(/auto-deploy/);
      expect(doc).not.toMatch(/deploymentEnabled\.main[^\n]*false/);
      expect(doc).not.toMatch(/only changes when this workflow/);
      expect(doc).not.toMatch(/stays on the last verified SHA/);
    }
    // The workflow_run deploy is a second, redundant deploy — it must not
    // present itself as the thing that gates production.
    expect(deploy).toMatch(/does not gate|not a gate|redundant/i);
  });

  test('docs/ci-patches deploy copy stays identical to the workflow', () => {
    expect(read('docs/ci-patches/deploy.yml')).toBe(deploy);
  });
});
