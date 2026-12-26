/**
 * Regression guard for the full-Jest "hang" (Dec 26): fricative fixture
 * synthesis inside Jest's vm realm took >10x plain Node, and three suites
 * each built the set twice, so no suite completed for minutes. The set is
 * now synthesized once in a plain-Node child, disk-cached, and memoized.
 */
'use strict';

const crypto = require('node:crypto');
const { buildFricativeFixtures } = require('../scripts/quality/fricative-fixtures.cjs');

describe('fricative fixtures cache', () => {
  test('build is memoized and returns the full deterministic set', () => {
    const a = buildFricativeFixtures();
    const b = buildFricativeFixtures();
    expect(b).toBe(a);
    expect(a).toHaveLength(74);
    expect(a[0].id).toBe('s-quiet-f150');
    expect(a[0].clean).toBeInstanceOf(Float32Array);
    expect(a[0].mix).toBeInstanceOf(Float32Array);
    expect(a[0].fricMask).toBeInstanceOf(Uint8Array);
  });

  test('fixture bytes match the pre-cache synthesis hash', () => {
    const fx = buildFricativeFixtures();
    const h = crypto.createHash('sha256');
    for (const f of fx) {
      h.update(f.id);
      for (const k of ['clean', 'mix']) {
        h.update(Buffer.from(f[k].buffer, f[k].byteOffset, f[k].byteLength));
      }
    }
    expect(h.digest('hex')).toBe(
      'e2a74a705a038ac5f6cd6e2d9a7db9b670e51bfdef4c78dde17ff9e0f2fea938',
    );
  });
});
