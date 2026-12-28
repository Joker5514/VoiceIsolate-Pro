'use strict';

/**
 * Repo hygiene pins (Dec 26 2026, lane B): scanner workflows pin actions to
 * commit SHAs like the gate/deploy/release workflows already do, the Vercel
 * CLI install is version-pinned, and Dependabot + CODEOWNERS stay present so
 * those pins actually get maintained. eslint.yml is owned by lane A and is
 * intentionally not asserted here.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('hygiene config', () => {
  test.each(['njsscan.yml', 'semgrep.yml', 'android-debug-apk.yml'])(
    '%s pins every action to a full commit SHA with a version comment',
    (name) => {
      const wf = read(`.github/workflows/${name}`);
      const uses = [...wf.matchAll(/uses:\s*([^\s#]+)(?:\s*#\s*(\S+))?/g)];
      expect(uses.length).toBeGreaterThan(0);
      for (const [, ref, comment] of uses) {
        expect(ref).toMatch(/@[0-9a-f]{40}$/);
        // Version comment required where the pinned SHA is a release tag
        // (all first-party actions + njsscan v6). returntocorp/semgrep-action
        // is pinned to a non-tag commit, so it carries no version comment
        // rather than an invented one; any comment present must be a version.
        if (/^(actions|github)\//.test(ref) || ref.startsWith('ajinabraham/')) {
          expect(comment).toMatch(/^v\d+(\.\d+){0,2}$/);
        } else if (comment !== undefined) {
          expect(comment).toMatch(/^v\d+(\.\d+){0,2}$/);
        }
      }
    },
  );

  test('deploy workflow pins the Vercel CLI version (and its docs copy matches)', () => {
    const deploy = read('.github/workflows/deploy.yml');
    expect(deploy).toMatch(/npm install -g vercel@\d+\.\d+\.\d+/);
    expect(read('docs/ci-patches/deploy.yml')).toBe(deploy);
  });

  test('dependabot covers npm (pnpm lockfile) and github-actions weekly', () => {
    const cfg = read('.github/dependabot.yml');
    expect(cfg).toContain('version: 2');
    expect(cfg).toContain('package-ecosystem: "npm"');
    expect(cfg).toContain('package-ecosystem: "github-actions"');
    expect(cfg.match(/interval: "weekly"/g)).toHaveLength(2);
  });

  test('CODEOWNERS assigns the repo owner', () => {
    expect(read('.github/CODEOWNERS')).toMatch(/^\* @Joker5514$/m);
  });

  test('manifest icon size matches the real 1024x1024 icon.jpg and favicon.ico exists', () => {
    const manifest = JSON.parse(read('public/manifest.json'));
    expect(manifest.icons[0].src).toBe('/icon.jpg');
    expect(manifest.icons[0].sizes).toBe('1024x1024');
    const ico = fs.readFileSync(path.join(ROOT, 'public/favicon.ico'));
    // ICO magic: reserved 0x0000, type 0x0001 (icon), then image count.
    expect(ico.readUInt16LE(0)).toBe(0);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBeGreaterThan(0);
  });
});
