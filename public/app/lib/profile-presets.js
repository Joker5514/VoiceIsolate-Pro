/**
 * Engineer profile buttons (#engineerProfiles) -> the preset each one applies.
 * Single source of truth for __vipApplyProfile (signal-canvas-integration.js)
 * and for marking profiles whose preset is disabled (app.js).
 * Values must be real PRESETS keys: applyPreset() ignores unknown names.
 */
export const PROFILE_PRESETS = Object.freeze({
  quick: 'Voice Clarity',
  meeting: 'Room Echo Reduction',
  studio: 'Podcast Clean',
  forensic: 'Forensic Extract',
});

/**
 * A profile whose preset is disabled in PRESETS (PresetCalibration.js) must not
 * look available: a button that points at a disabled processor is worse than
 * no button. Derived from PRESETS[name].disabled, never a hardcoded list, so it
 * re-enables automatically once the preset is re-qualified. Mirrors
 * app.js _markDisabledPresets for .btn-preset: disabled, reason in the title,
 * in the accessible name, and as visible text beside the group.
 *
 * @param {Document} doc
 * @param {Record<string, {disabled?: boolean, disabledReason?: string}>} presets
 * @param {Record<string, string>} [map]
 * @returns {{ profile: string, preset: string, reason: string }[]} disabled profiles
 */
export function markDisabledProfiles(doc, presets, map = PROFILE_PRESETS) {
  const container = doc.getElementById('engineerProfiles');
  if (!container) return [];
  const disabled = [];
  container.querySelectorAll('[data-profile]').forEach((btn) => {
    const profile = btn.dataset.profile;
    const presetName = map[profile];
    const preset = presetName ? presets[presetName] : null;
    const label = (btn.dataset.profileLabel || btn.textContent || '').trim();
    btn.dataset.profileLabel = label;
    if (preset && preset.disabled) {
      const reason = preset.disabledReason || 'Disabled pending re-qualification.';
      disabled.push({ profile, preset: presetName, reason });
      btn.disabled = true;
      btn.classList.add('is-disabled');
      btn.setAttribute('aria-pressed', 'false');
      btn.title = reason;
      btn.setAttribute('aria-label', label + '. Disabled. ' + reason);
    } else if (btn.classList.contains('is-disabled')) {
      btn.disabled = false;
      btn.classList.remove('is-disabled');
      btn.removeAttribute('title');
      btn.removeAttribute('aria-label');
    }
  });
  let note = doc.getElementById('disabledProfilesNote');
  if (!disabled.length) {
    if (note) note.remove();
    return disabled;
  }
  if (!note) {
    note = doc.createElement('p');
    note.id = 'disabledProfilesNote';
    note.className = 'hint vip-profiles__note';
    container.parentNode.insertBefore(note, container.nextSibling);
  }
  note.textContent = 'Disabled pending re-qualification: '
    + disabled.map((d) => d.profile.charAt(0).toUpperCase() + d.profile.slice(1) + ' (' + d.preset + ') \u2014 ' + d.reason).join('; ');
  return disabled;
}
