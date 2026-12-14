/**
 * Mission-100 pass 3: integrated LUFS must be correct at every input rate.
 * BS.1770: a 997 Hz sine at -20 dBFS in one channel reads -23.01 LUFS
 * (0 dBFS sine -> -3.01). On main 8e6a302 the 48 kHz-only K-weighting read
 * -20.41 at 22.05 kHz and -22.80 at 44.1 kHz (measured by the pass-3 sweep).
 */
let L;
beforeAll(async () => { L = await import('../src/core/Loudness.js'); });

function sine(sr, sec, amp, f = 997) {
  const n = Math.round(sr * sec);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * f * i) / sr);
  return x;
}

test.each([22050, 32000, 44100, 48000, 88200, 96000])('997 Hz at -20 dBFS reads -23.01 LUFS at %i Hz', (sr) => {
  expect(Math.abs(L.measureIntegratedLufs([sine(sr, 5, 0.1)], sr) - -23.01)).toBeLessThan(0.05);
});

test('48 kHz keeps the published BS.1770 coefficients exactly', () => {
  const c = L.kWeightCoefficients(48000);
  expect(c.shelfB).toEqual([1.53512485958697, -2.69169618940638, 1.19839281085285]);
  expect(c.hpA).toEqual([1, -1.99004745483398, 0.99007225036621]);
});

test('derived 48 kHz design matches the published table to 1e-6 (design check)', () => {
  const pub = L.kWeightCoefficients(48000);
  const der = L.kWeightCoefficients(48000.0000001);
  for (const k of ['shelfB', 'shelfA', 'hpA']) {
    pub[k].forEach((v, i) => expect(Math.abs(v - der[k][i])).toBeLessThan(1e-6));
  }
});
