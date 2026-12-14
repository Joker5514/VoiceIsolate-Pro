/**
 * Randy (pt45u): "Turn Meeting off until Room Echo Reduction is requalified.
 * Don't remap it to a different profile just to make e2e-ui green."
 * Meeting must be disabled with its reason visible and in the accessible name,
 * derived from PRESETS[...].disabled (not a hardcoded flag) so it re-enables
 * once the preset is requalified. Fails on main 8e6a302 (no such module, button
 * stays enabled).
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

let mod;
let presets;
beforeAll(async () => {
  mod = await import('../public/app/lib/profile-presets.js');
  ({ getCalibratedPresets: presets } = await import('../src/core/PresetCalibration.js'));
});

function dom() {
  const html = read('public/app/index.html');
  const block = html.match(/<div class="vip-profiles" id="engineerProfiles"[\s\S]*?<\/div>/)[0];
  return new JSDOM('<body><div id="row">' + block + '</div></body>').window.document;
}

test('Meeting maps to Room Echo Reduction, which is disabled in the real PRESETS', () => {
  const p = presets();
  expect(mod.PROFILE_PRESETS.meeting).toBe('Room Echo Reduction');
  expect(p['Room Echo Reduction'].disabled).toBe(true);
  expect(mod.PROFILE_PRESETS.meeting).not.toBe('Voice Clarity'); // not remapped
});

test('Meeting is disabled with the reason in title, accessible name and visible text; others stay enabled', () => {
  const doc = dom();
  const p = presets();
  const out = mod.markDisabledProfiles(doc, p);
  const reason = p['Room Echo Reduction'].disabledReason;
  expect(out.map((d) => d.profile)).toEqual(['meeting']);
  const meeting = doc.querySelector('[data-profile="meeting"]');
  expect(meeting.disabled).toBe(true);
  expect(meeting.getAttribute('aria-pressed')).toBe('false');
  expect(meeting.title).toBe(reason);
  expect(meeting.getAttribute('aria-label')).toBe('Meeting. Disabled. ' + reason);
  expect(doc.getElementById('disabledProfilesNote').textContent).toContain(reason);
  for (const prof of ['quick', 'studio', 'forensic']) {
    const b = doc.querySelector('[data-profile="' + prof + '"]');
    expect(b.disabled).toBe(false);
    expect(b.hasAttribute('aria-label')).toBe(false);
  }
});

test('derived, not hardcoded: re-enables when the preset is no longer disabled', () => {
  const doc = dom();
  const p = presets();
  mod.markDisabledProfiles(doc, p);
  const requalified = { ...p, 'Room Echo Reduction': { ...p['Room Echo Reduction'], disabled: false } };
  expect(mod.markDisabledProfiles(doc, requalified)).toEqual([]);
  const meeting = doc.querySelector('[data-profile="meeting"]');
  expect(meeting.disabled).toBe(false);
  expect(meeting.hasAttribute('aria-label')).toBe(false);
  expect(doc.getElementById('disabledProfilesNote')).toBeNull();
});

test('wiring: app.js marks profiles from PRESETS, keyboard path refuses a disabled profile', () => {
  expect(read('public/app/app.js')).toMatch(/markDisabledProfiles\(document, PRESETS\)/);
  expect(read('public/app/premium-workspace.js')).toMatch(/if \(target && target\.disabled\) return;/);
  expect(read('public/app/lib/signal-canvas-integration.js')).toMatch(/const presets = PROFILE_PRESETS;/);
});
