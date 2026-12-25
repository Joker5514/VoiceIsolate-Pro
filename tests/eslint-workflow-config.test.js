/**
 * ESLint workflow stays runnable (Dec 25, 2026 lane).
 *
 * The Dec 24 scheduled ESLint run died at startup (no runner, 0 steps —
 * the known CI billing lock), but the workflow also could not have
 * succeeded with a runner:
 *  - it installed pnpm 10 while package.json pins pnpm@11.3.0 and
 *    engines require pnpm >=11 (pnpm 10 then tries to self-switch);
 *  - pnpm-workspace.yaml allowBuilds had no '@parcel/watcher' decision
 *    (jest-haste-map dependency), so every pnpm 11 install exited 1
 *    with ERR_PNPM_IGNORED_BUILDS and wrote a placeholder into the file;
 *  - it mutated the manifest in CI (pnpm install -D formatter) instead
 *    of installing the lockfile as committed;
 *  - it linted the whole tree (`eslint .`, 71 errors in tests/mockups)
 *    instead of the package.json "lint" scope (0 errors), so SARIF was
 *    noise and the step needed continue-on-error to hide it.
 * These tests pin the workflow, manifest, and workspace config together
 * so none of those drift back.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/eslint.yml'), 'utf8');
const workspace = fs.readFileSync(path.join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('workflow pnpm version matches packageManager pin', () => {
  const pinned = pkg.packageManager.replace(/^pnpm@/, '');
  expect(workflow).toContain(`version: ${pinned}`);
  expect(workflow).not.toMatch(/version: 10\s*$/m);
});

test('workflow installs the committed lockfile and does not mutate the manifest', () => {
  expect(workflow).toContain('pnpm install --frozen-lockfile');
  expect(workflow).not.toMatch(/pnpm install -D/);
  expect(pkg.devDependencies['@microsoft/eslint-formatter-sarif']).toBeDefined();
});

test('workflow lint scope matches the package.json lint script scope', () => {
  const lintScope = pkg.scripts.lint.replace(/^eslint\s+/, '').trim();
  expect(workflow).toContain(`pnpm exec eslint ${lintScope} --format @microsoft/eslint-formatter-sarif`);
  expect(workflow).not.toMatch(/eslint \. --format/);
});

test('allowBuilds has no undecided placeholder entries', () => {
  expect(workspace).not.toContain('set this to true or false');
  expect(workspace).toMatch(/'@parcel\/watcher': (true|false)/);
  const block = workspace.match(/allowBuilds:\n((?:[ \t]+.*\n)+)/)[1];
  for (const line of block.trim().split('\n')) {
    expect(line.trim()).toMatch(/^'?[^':]+'?: (true|false)$/);
  }
});
