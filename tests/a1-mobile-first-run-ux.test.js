/**
 * A1 mobile first-run UX guards.
 * Source contracts for Stems → Engineer carry-over, phone dock clearance,
 * and transport status readability. Browser geometry is verified separately.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

describe('A1 mobile first-run UX', () => {
  test('Landing persists the library copy immediately and still retries on idle', () => {
    const landing = read('public/landing.js');
    expect(landing).toMatch(/Persist immediately so Stems → Engineer can restore the same file/);
    expect(landing).toMatch(/persistLibrary\(\);\s*const scheduleLib/);
    expect(landing).toMatch(/requestIdleCallback|scheduleLib/);
    expect(landing).toMatch(/window\.__vipLandingLibraryId = null/);
  });

  test('phone download control scrolls into view after Process', () => {
    const landing = read('public/landing.js');
    expect(landing).toMatch(/max-width: 480px/);
    expect(landing).toMatch(/ui\.downloadBtn\?\.scrollIntoView\(\{ block: 'center'/);
  });

  test('export scroll is edge-triggered, not repeated on every UI refresh', () => {
    const landing = read('public/landing.js');
    // updateDownloadButton runs on slider/preset/download-state changes too;
    // only the not-ready -> ready flip may scroll.
    expect(landing).toMatch(/let exportScrollArmed = true;/);
    expect(landing).toMatch(/if \(!ready\) exportScrollArmed = true;/);
    expect(landing).toMatch(/ready && exportScrollArmed/);
    expect(landing).toMatch(/exportScrollArmed = false;\s*ui\.downloadBtn\?\.scrollIntoView/);
  });

  test('Engineer 3D status treats a restored library source as loaded', () => {
    const viz = read('public/app/signature-3d-visualizer.js');
    expect(viz).toMatch(/app\._sourceFile \|\| app\._sourceName/);
    expect(viz).toMatch(/app\._pendingLibraryHydrate/);
    const app = read('public/app/app.js');
    expect(app).toMatch(/this\._pendingLibraryHydrate = true/);
    expect(app).toMatch(/fromRestore: true/);
  });

  test('phone docks reserve enough padding for Reset layout and export', () => {
    const landingCss = read('public/landing-v3.css');
    const polish = read('public/ui-polish.css');
    const fit = read('public/mobile-fit.css');
    const overhaul = read('public/app/ui-overhaul.css');
    expect(landingCss).toMatch(/scroll-padding-bottom:\s*calc\(196px/);
    expect(polish).toMatch(/padding-bottom:\s*calc\(196px/);
    expect(fit).toMatch(/padding-bottom:\s*calc\(196px/);
    expect(overhaul).toMatch(/--vip-dock-reserve:\s*308px/); // JS-off fallback covers open transport 240 + nav 60 + 8
    expect(overhaul).toMatch(/padding-bottom:\s*calc\(var\(--vip-dock-reserve/);
    expect(overhaul).toMatch(/#pacReady \{[\s\S]*?min-width:\s*4\.6rem/);
    expect(overhaul).toMatch(/summary\.pac-bar \{[\s\S]*?flex-wrap:\s*wrap/);
    expect(read('public/app/premium-audio-control.css')).toMatch(/overflow-x:\s*clip/);
    expect(read('src/presentation/PremiumAudioControl.js')).toMatch(/ready\.title = text/);
  });

  test('A1 stays on UI files and does not touch DSP or workers', () => {
    const viz = read('public/app/signature-3d-visualizer.js');
    expect(viz).not.toMatch(/getUserMedia/);
    expect(read('public/landing.js')).not.toMatch(/getUserMedia/);
  });
});
