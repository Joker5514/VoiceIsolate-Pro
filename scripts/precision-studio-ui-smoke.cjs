#!/usr/bin/env node
'use strict';

const { spawn } = require('child_process');
const http = require('http');
const path = require('path');
const { launchChromium } = require('./lib/launch-chromium.cjs');

// The neural Engineer shell (4eb7a5d, 33278cc) hides the hero pill row
// (.vip-hero-tier { display: none }) and shows the .nc-tab strip, which drives
// the same [data-hero-tier] pills. Click the control a user can see, and prove
// it is visible and that the tab and the pill both report the new tier.
async function pickTier(page, tier) {
  const tab = page.locator('.nc-tab[data-nc-tier="' + tier + '"]');
  await tab.first().waitFor({ state: 'visible', timeout: 10000 });
  const visible = await tab.evaluateAll((els) => els.filter((e) => e.checkVisibility()).length);
  if (visible !== 1) throw new Error('expected one visible tier tab for ' + tier + ' (got ' + visible + ')');
  await tab.filter({ visible: true }).click({ timeout: 3000 });
  await page.waitForFunction((t) => {
    const pill = document.querySelector('[data-hero-tier="' + t + '"]');
    const nc = document.querySelector('.nc-tab[data-nc-tier="' + t + '"]');
    return pill?.getAttribute('aria-pressed') === 'true' && nc?.getAttribute('aria-selected') === 'true';
  }, tier, { timeout: 3000 });
}

const ROOT = path.join(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function waitForServer(base, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const ping = () => {
      http.get(`${base}/`, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve();
        else retry();
      }).on('error', retry);
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) reject(new Error('server did not start'));
      else setTimeout(ping, 250);
    };
    ping();
  });
}

(async () => {
  const { chromium } = require('playwright');
  const PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  const fail = [];
  const check = (ok, msg) => {
    if (ok) console.log(`  ✓ ${msg}`);
    else {
      console.log(`  ✗ ${msg}`);
      fail.push(msg);
    }
  };

  try {
    await waitForServer(BASE);
    const browser = await launchChromium({ args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    check(await page.locator('#fileInput').count() === 1, 'landing fileInput');
    check(await page.locator('#processBtn').count() === 1, 'landing processBtn');
    check(await page.locator('#waveCanvas').count() === 1, 'landing waveCanvas');
    check(await page.getByRole('heading', { name: /Clean voice/i }).count() >= 1, 'landing hero');

    // Cancellation latency is bounded by the yield budget, not by the chunk
    // count: processInChunks yields on elapsed work, so each chunk has to do
    // real work for the loop to reach a yield at all. 600 chunks × ~2 ms is
    // ~1.2 s of work that a cancel must cut short almost immediately.
    const responsiveness = await page.evaluate(async () => {
      const { processInChunks } = await import('/src/pipeline/ui-yield.js');
      const controller = new AbortController();
      const startedAt = performance.now();
      let chunks = 0;
      setTimeout(() => controller.abort('responsiveness-smoke'), 0);
      try {
        await processInChunks({
          total: 48_000 * 600,
          chunkSize: 48_000,
          signal: controller.signal,
          runChunk: () => {
            chunks += 1;
            const until = performance.now() + 2;
            while (performance.now() < until) { /* stand in for real DSP */ }
          },
        });
        return { cancelled: false, elapsedMs: performance.now() - startedAt, chunks };
      } catch (error) {
        return {
          cancelled: error?.name === 'AbortError',
          elapsedMs: performance.now() - startedAt,
          chunks,
        };
      }
    });
    check(
      responsiveness.cancelled
        && responsiveness.elapsedMs < 250
        && responsiveness.chunks <= 40,
      `cooperative cancellation <250 ms (${responsiveness.elapsedMs.toFixed(1)} ms, ${responsiveness.chunks} chunk)`,
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${BASE}/`, { waitUntil: 'load' });
    check(await page.locator('#processBtn').count() === 1, 'mobile landing processBtn');

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${BASE}/app/`, { waitUntil: 'load' });
    await page.waitForTimeout(800);
    check(await page.locator('#processBtn').count() === 1, 'studio processBtn');
    check(await page.locator('#fileInput').count() === 1, 'studio fileInput');
    check(await page.locator('[data-hero-tier="creator"]').count() === 1, 'Quick tier pill');
await pickTier(page, 'creator');
    await page.waitForTimeout(200);
    const tier = await page.evaluate(() => document.getElementById('vipHero')?.dataset.workflowTier);
    check(tier === 'creator', `Quick maps to creator (got ${tier})`);

    // Focusable content must never sit inside aria-hidden="true": it stays
    // keyboard-reachable while being erased from the accessibility tree. This
    // belongs in the browser rather than over the markup, because the shell has
    // several legitimate aria-hidden containers that CSS hides.
    //
    // The test is real focusability, not visibility. `checkVisibility()` with
    // default options ignores `visibility: hidden` and `opacity: 0`, so it
    // reports the idle processing overlay's Cancel button as visible even
    // though focus() cannot reach it. Moving focus and reading activeElement is
    // exactly the property that makes this an a11y defect, and it does not
    // depend on which checkVisibility options a Chromium version supports.
    const ariaHiddenFocusable = await page.evaluate(() => {
      // Covers the element types that are focusable without an explicit
      // tabindex, plus the host itself: `aria-hidden` sitting directly on a
      // control is the same defect as one on a wrapper.
      const FOCUSABLE = 'a[href], area[href], button, input, select, textarea,'
        + ' summary, iframe, [contenteditable], [tabindex]';
      const restore = document.activeElement;
      const out = [];
      for (const host of document.querySelectorAll('[aria-hidden="true"]')) {
        const candidates = [host, ...host.querySelectorAll(FOCUSABLE)];
        for (const el of candidates) {
          if (el === host && !el.matches(FOCUSABLE)) continue;
          if (el.hasAttribute('disabled')) continue;
          const ti = el.getAttribute('tabindex');
          if (ti !== null && Number(ti) < 0) continue;
          try { el.focus({ preventScroll: true }); } catch { continue; }
          if (document.activeElement === el) {
            const where = el === host ? 'itself' : `inside #${host.id || host.className}`;
            out.push(`${el.tagName.toLowerCase()}#${el.id || ''} ${where}`);
          }
        }
      }
      try { restore && restore.focus && restore.focus({ preventScroll: true }); } catch { /* ignore */ }
      return out;
    });
    check(
      ariaHiddenFocusable.length === 0,
      `no focusable element inside aria-hidden (${ariaHiddenFocusable.slice(0, 3).join(' | ')})`,
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'load' });
    // engineer-console.js installs the field nav two rAFs after DOMContentLoaded
    // (so first paint lands before the reparent). A fixed sleep races that under
    // CPU contention — it failed once on a loaded machine and passed 3/3 idle.
    // Wait for the element itself; the assertion below is unchanged, so this
    // makes the check reliable without weakening what it proves.
    let fieldNavPresent = true;
    try {
      await page.waitForSelector('#psFieldNav', { state: 'attached', timeout: 15000 });
    } catch {
      fieldNavPresent = false;
    }
    check(fieldNavPresent && await page.locator('#psFieldNav').count() === 1, 'field nav present');

    // Signal workspace (shown below 1024px). Its profile buttons and region
    // palette threw TypeErrors from nonexistent store methods while every
    // static check passed, so drive them with real clicks.
    await page.waitForFunction(() => window.__vipPremiumWorkspace && window.__vipApplyProfile && window._vipApp, null, { timeout: 15000 });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.evaluate(async () => {
      const { getAudioSessionStore } = await import('/src/state/audioSessionStore.js');
      window.__smokeProfileEvents = [];
      getAudioSessionStore().subscribe('PROFILE_CHANGED', (p) => window.__smokeProfileEvents.push(p));
    });
    // Meeting is disabled until Room Echo Reduction is requalified (Randy,
    // pt45u): derived from PRESETS, reason visible and in the accessible name.
    // The preset is NOT remapped to another profile to make this green. (The 1-4
    // keyboard shortcut only exists on the Electron/desktop adapter, which this
    // browser smoke does not run; its guard is pinned in the Jest test.)
    await page.evaluate(async () => {
      const { getAudioSessionStore } = await import('/src/state/audioSessionStore.js');
      document.activeElement?.blur?.();
      window.__meetingBefore = {
        events: window.__smokeProfileEvents.length,
        profile: getAudioSessionStore().getActiveProfile(),
        preset: window._vipApp._activePresetName,
      };
      document.querySelector('#engineerProfiles [data-profile="meeting"]').click(); // disabled: must not fire
    });
    await page.waitForTimeout(250);
    const meetingState = await page.evaluate(async () => {
      const b = document.querySelector('#engineerProfiles [data-profile="meeting"]');
      const { getAudioSessionStore } = await import('/src/state/audioSessionStore.js');
      const note = document.getElementById('disabledProfilesNote');
      const before = window.__meetingBefore;
      return {
        disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), title: b.title, label: b.getAttribute('aria-label'),
        note: note ? note.textContent : '',
        unchanged: window.__smokeProfileEvents.length === before.events && getAudioSessionStore().getActiveProfile() === before.profile
          && window._vipApp._activePresetName === before.preset,
      };
    });
    const presetReason = await page.evaluate(async () => (await import('/src/core/PresetCalibration.js')).getCalibratedPresets()['Room Echo Reduction']);
    check(
      presetReason.disabled === true && meetingState.disabled === true && meetingState.pressed === 'false'
        && meetingState.title === presetReason.disabledReason
        && meetingState.label === 'Meeting. Disabled. ' + presetReason.disabledReason
        && meetingState.note.includes(presetReason.disabledReason) && meetingState.unchanged,
      'profile meeting: disabled with reason in title, accessible name and visible note; click does nothing',
    );
    const expectedPreset = { studio: 'Podcast Clean', forensic: 'Forensic Extract', quick: 'Voice Clarity' };
    // Studio is the store's default profile, so start with Forensic (a real
    // change) and come back to Studio; every enabled profile still changes once
    // and a repeated click emits nothing.
    const initialProfile = await page.evaluate(async () => (await import('/src/state/audioSessionStore.js')).getAudioSessionStore().getActiveProfile());
    const clicks = ['forensic', 'studio', 'quick', 'quick'];
    for (const [i, profile] of clicks.entries()) {
      const before = await page.evaluate(() => window.__smokeProfileEvents.length);
      await page.click(`#engineerProfiles [data-profile="${profile}"]`, { timeout: 5000 });
      await page.waitForTimeout(150);
      const r = await page.evaluate(async () => {
        const { getAudioSessionStore } = await import('/src/state/audioSessionStore.js');
        return { events: window.__smokeProfileEvents.length, store: getAudioSessionStore().getActiveProfile(), preset: window._vipApp._activePresetName };
      });
      const emitted = r.events - before;
      const wantEvents = (i > 0 ? clicks[i - 1] : initialProfile) === profile ? 0 : 1;
      check(
        pageErrors.length === 0 && r.store === profile && r.preset === expectedPreset[profile] && emitted === wantEvents,
        `profile ${profile}: store ${r.store}, preset ${r.preset}, ${emitted} PROFILE_CHANGED${pageErrors.length ? `, errors: ${pageErrors.join(' | ')}` : ''}`,
      );
    }

    // Import through the real integration event, not a direct workspace call:
    // the event path runs store.importSource (so the session holds the
    // duration the palette's bounds check validates against), exactly as a
    // real file import does. A direct workspace call skips that import and
    // leaves the palette's actions gated on a zero duration.
    await page.evaluate(() => {
      const sr = 48000; const ch = new Float32Array(sr * 4);
      for (let i = 0; i < ch.length; i++) ch[i] = Math.sin(2 * Math.PI * 220 * i / sr) * 0.3;
      window.dispatchEvent(new CustomEvent('vip:engineerFileImported', { detail: { channelData: [ch], sampleRate: sr, duration: 4 } }));
    });
    const wave = page.locator('#engineerWaveCanvas');
    await wave.scrollIntoViewIfNeeded();
    const box = await wave.boundingBox();
    await page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.click('#regionActionPalette [data-action="enhance"]', { timeout: 5000 });
    await page.waitForTimeout(200);
    const action = await page.evaluate(async () => {
      const { getAudioSessionStore } = await import('/src/state/audioSessionStore.js');
      const sel = getAudioSessionStore().getSelection();
      return {
        whisperLift: window.VIP_PARAMS?.whisperLift,
        voiceTunnel: window.VIP_PARAMS?.voiceTunnel,
        selSeconds: sel && [Number(sel.start.toFixed(2)), Number(sel.end.toFixed(2))],
        paletteOpen: document.getElementById('regionActionPalette').classList.contains('vip-context-palette--visible'),
      };
    });
    check(
      pageErrors.length === 0 && action.whisperLift === 6 && action.voiceTunnel === 60 && !action.paletteOpen
        && action.selSeconds && action.selSeconds[0] > 0.7 && action.selSeconds[0] < 0.9 && action.selSeconds[1] > 1.9 && action.selSeconds[1] <= 2.1,
      `region palette Enhance Voice applies (${JSON.stringify(action)}${pageErrors.length ? `, errors: ${pageErrors.join(' | ')}` : ''})`,
    );

    const cspish = consoleErrors.filter((t) => /Content Security Policy|Refused to/i.test(t));
    check(cspish.length === 0, `no CSP console errors (${cspish.slice(0, 3).join(' | ')})`);

    await browser.close();
  } catch (err) {
    fail.push(String(err && err.stack || err));
    console.error(err);
  } finally {
    server.kill();
  }

  console.log(fail.length ? `\nFAILED ${fail.length}` : '\nPrecision Studio UI smoke: ALL CHECKS PASSED');
  process.exit(fail.length ? 1 : 0);
})();
