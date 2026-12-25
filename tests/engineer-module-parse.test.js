/**
 * Every module the Engineer shell imports must parse. engineer-boot.js
 * (extracted from index.html for strict CSP in B1 #1073) catches and
 * logs import failures, and many contracts read these files as text, so a
 * syntax error otherwise ships with green unit tests.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const APP = path.join(__dirname, '..', 'public', 'app');
const boot = fs.readFileSync(path.join(APP, 'engineer-boot.js'), 'utf8');
const imported = [...new Set([...boot.matchAll(/import\(\s*'\.\/([^']+\.js)'\s*\)/g)].map((m) => m[1]))];

test('engineer-boot.js dynamically imports the Engineer modules', () => {
  expect(imported).toEqual(expect.arrayContaining(['app.js', 'vip-fixes.js', 'engineer-console.js']));
});

test.each(imported)('public/app/%s parses as an ES module', (file) => {
  const res = spawnSync(process.execPath, ['--input-type=module', '--check'], {
    input: fs.readFileSync(path.join(APP, file), 'utf8'),
    encoding: 'utf8',
  });
  expect(res.stderr).toBe('');
  expect(res.status).toBe(0);
});
