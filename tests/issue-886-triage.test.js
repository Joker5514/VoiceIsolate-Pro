/**
 * Pins the 2026-12-25 #886 triage: every remaining unchecked issue item is
 * listed, and Randy-only blockers stay classified as owner work.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const triage = fs.readFileSync(
  path.join(__dirname, '..', 'docs/guides/ISSUE_886_TRIAGE.md'),
  'utf8',
);

const REMAINING = [
  'VIP-004 listening comparisons',
  'VIP-034 device-class / remaining bench',
  'VIP-015 labeled multi-speaker eval',
  'VIP-015 identification / false attribution / runtime',
  'VIP-031 uncertainty visibility',
  'VIP-013 SCNet prototype',
  'VIP-014 BS-RoFormer / improved BSRNN',
  'VIP-017 AudioSep',
  'VIP-018 CLAP routing',
  'VIP-025 packaged Electron CSP',
  'VIP-025 packaged-runtime regression tests',
  'VIP-008 configure signing secrets',
  'VIP-008 reproducible signed artifacts',
  'VIP-008 device install/upgrade verify',
  'VIP-008 distinguish unsigned/debug',
  'VIP-028 physical workflow runs',
  'VIP-028 record device evidence',
  'VIP-028 fix device blockers',
  'VIP-038 generate provenance for real artifacts',
  'VIP-038 trace deployed artifacts to source',
  'VIP-026 Stripe test mode',
  'VIP-027 auth/product decision',
  'VIP-033 export-format decision',
  'Cross-cutting format + platform matrix',
  'Cross-cutting NR/separation improvement',
  'Cross-cutting calibrated speaker uncertainty',
  'Cross-cutting runtime environments',
  'Cross-cutting CI / prod:verify',
  'Cross-cutting artifact traceability',
];

describe('Issue #886 triage', () => {
  test('lists every remaining unchecked item from the 113-box issue', () => {
    expect(REMAINING).toHaveLength(29);
    for (const item of REMAINING) {
      expect(triage).toContain(item);
    }
  });

  test('classifies owner-only blockers separately from Medusa-doable work', () => {
    expect(triage).toMatch(/Randy-only \(CI billing\)/);
    expect(triage).toMatch(/Randy-only \(keystore/);
    expect(triage).toMatch(/Randy-only \(S24/);
    expect(triage).toMatch(/Randy-only \(listening\)/);
    expect(triage).toContain('Held: B2 speaker eval');
    // B1/B3 merged after the original triage: record the merges without
    // claiming their remaining packaged/real-audio gaps are closed.
    expect(triage).toContain('B1 merged (#1073');
    expect(triage).toContain('packaged-runtime CSP remains unverified');
    expect(triage).toContain('B3 merged (#1072');
    expect(triage).toContain('not recorded speech and not a quality claim');
    expect(triage).toContain('5d8b9a534cfe7a9402b513e1b5fae0cb8d052507');
    expect(triage).toContain('B2 #1074');
    expect(triage).toContain('C3 #1071');
    expect(triage).toContain('C2 desktop auto-update #1070');
    expect(triage).toContain('D1 #1075');
  });

  test('does not claim calibrated identity; records closed issue with unticked boxes', () => {
    expect(triage).toContain('does not claim calibrated identity');
    expect(triage).toContain('Issue [#886]');
    expect(triage).toMatch(/now \*\*CLOSED\*\*/);
    expect(triage).toContain('closing did');
    expect(triage).toContain('29 boxes unticked');
  });

  test('records the dated source snapshot the remaining-item list was taken from', () => {
    expect(triage).toContain('Source snapshot used for this list (verified 2026-12-25 against the live issue');
    expect(triage).toContain('last body edit 2026-11-04');
    expect(triage).toContain('29 unchecked items');
  });
});
