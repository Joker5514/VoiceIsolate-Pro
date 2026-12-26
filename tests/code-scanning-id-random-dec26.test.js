/**
 * Code-scanning triage (Dec 26 2026, lane E): alerts #5835/#5839
 * (node_insecure_random_generator) flagged the Math.random fallback in the
 * local ID generators. IDs must come from WebCrypto, never Math.random.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { installMemoryIdb } = require('./helpers/memory-idb.js');

installMemoryIdb();

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('local ID generation does not use Math.random', () => {
  test.each(['src/core/ProjectStore.js', 'src/core/FileLibrary.js'])(
    '%s uses WebCrypto only',
    (file) => {
      const src = read(file);
      expect(src).not.toMatch(/Math\.random/);
      expect(src).toMatch(/crypto\.randomUUID/);
      expect(src).toMatch(/crypto\.getRandomValues/);
    },
  );

  test('createProject mints unique IDs', async () => {
    const ProjectStore = await import('../src/core/ProjectStore.js');
    const a = await ProjectStore.createProject({ name: 'A' });
    const b = await ProjectStore.createProject({ name: 'B' });
    expect(a.projectId).toBeTruthy();
    expect(b.projectId).toBeTruthy();
    expect(a.projectId).not.toBe(b.projectId);
  });
});
