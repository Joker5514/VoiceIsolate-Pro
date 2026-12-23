const { HTD11K, htd11kEnabled, htd11kChunkPlan, htd11kPackSpectrogram, htd11kUnpackSpectrogram } = require('../src/core/Htd11kSeparator.js');

test('default off, opt-in key, vendored same-origin contract', () => {
  expect(htd11kEnabled({ localStorage: { getItem: () => null } })).toBe(false);
  expect(htd11kEnabled({ localStorage: { getItem: (k) => (k === 'vip-htd11k-separation' ? '1' : null) } })).toBe(true);
  expect(HTD11K.defaultEnabled).toBe(false);
  expect(HTD11K.license).toBe('MIT');
  expect(HTD11K.url.startsWith('/app/models/')).toBe(true); // same-origin lazy only
  expect(HTD11K.sha256).toBe('9e679e5b752f111ccb65410568702a594636b29575283d1d3bae9888abfa9902');
  expect(HTD11K.sizeBytes).toBe(25962411);
  expect(HTD11K.source).toContain('KTibow/HTD_11k_Fast');
  expect(HTD11K.shipped).toBe(true); expect(HTD11K.defaultEnabled).toBe(false);
});

test('chunk plan: 7.8s non-overlapping, last padded', () => {
  expect(htd11kChunkPlan(0)).toEqual([]);
  expect(htd11kChunkPlan(343040)).toEqual([{ start: 0, length: 343040, pad: 0 }]);
  const plan = htd11kChunkPlan(343040 * 2 + 100);
  expect(plan).toHaveLength(3);
  expect(plan[2]).toEqual({ start: 686080, length: 100, pad: 342940 });
});

test('pack/unpack round-trip [1,4,1024,336], mono duplicates', () => {
  const size = HTD11K.bins * HTD11K.frames;
  const mk = (v) => new Float32Array(size).fill(v);
  const packed = htd11kPackSpectrogram({ re: mk(1), im: mk(2) }, { re: mk(3), im: mk(4) });
  expect(packed).toHaveLength(4 * size);
  const out = htd11kUnpackSpectrogram(packed);
  expect(out.left.re[0]).toBe(1); expect(out.left.im[0]).toBe(2);
  expect(out.right.re[0]).toBe(3); expect(out.right.im[0]).toBe(4);
  const mono = htd11kUnpackSpectrogram(htd11kPackSpectrogram({ re: mk(5), im: mk(6) }, null));
  expect(mono.right.re[0]).toBe(5);
  expect(() => htd11kPackSpectrogram({ re: mk(1), im: new Float32Array(3) }, null)).toThrow();
});
