#!/usr/bin/env node
/**
 * Overlay / reachability probe for Engineer Mode.
 *
 * Measures rendered geometry at 390x844, 606x352, 1280x800, and 1440x900:
 * horizontal overflow, Save/Export/download hit-testing clear of fixed docks,
 * spectrogram vs waveform ARIA, maximize/grip/sticky, dsp-slider track,
 * preset chip text, and offerDownloadLink reveal.
 *
 * Usage: node scripts/overlay-reachability-probe.cjs
 */
'use strict';

/* global window, document, getComputedStyle */

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { launchChromium } = require('./lib/launch-chromium.cjs');

const ROOT = path.join(__dirname, '..');
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 606, height: 352 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
];
const ARTIFACT_DIR = process.env.VIP_OVERLAY_ARTIFACTS
  || path.join(ROOT, 'artifacts', 'overlay-reachability');

const fails = [];
const check = (ok, msg, detail) => {
  if (ok) { console.log(`  ✓ ${msg}`); return true; }
  console.log(`  ✗ ${msg}`);
  if (detail !== undefined) console.log(`      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 1200)}`);
  fails.push(msg);
  return false;
};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function waitForServer(base, timeoutMs = 30000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const ping = () => {
      const req = http.get(`${base}/app/`, (res) => {
        res.resume();
        if (res.statusCode && res.statusCode < 500) resolve(); else retry();
      });
      req.on('error', retry);
      req.setTimeout(1500, () => { req.destroy(); retry(); });
    };
    const retry = () => {
      if (Date.now() - start > timeoutMs) reject(new Error('server did not start'));
      else setTimeout(ping, 250);
    };
    ping();
  });
}

async function dismissSplash(page) {
  await page.waitForFunction(() => typeof window._vipApp?.handleFile === 'function', null, { timeout: 30000 });
  await page.waitForSelector('#psFieldNav', { state: 'attached', timeout: 15000 });
  await page.evaluate(() => {
    window._vipApp?._dismissBootSplash?.();
    const s = document.getElementById('bootSplash');
    if (s) { s.style.display = 'none'; s.style.pointerEvents = 'none'; }
  });
  await page.waitForTimeout(400);
}

async function hitTest(page, selector) {
  const loc = page.locator(selector).first();
  if (await loc.count()) {
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(80);
  }
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false, sel };
    const reserve = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--vip-dock-reserve')) || 0;
    if (reserve > 0) {
      const r2 = el.getBoundingClientRect();
      const limit = window.innerHeight - reserve - 8;
      if (r2.bottom > limit) window.scrollBy(0, r2.bottom - limit + 8);
    }
    const r = el.getBoundingClientRect();
    const x = Math.min(window.innerWidth - 2, Math.max(2, r.left + r.width / 2));
    const y = Math.min(window.innerHeight - 2, Math.max(2, r.top + Math.min(r.height / 2, 12)));
    const top = document.elementFromPoint(x, y);
    const docks = [...document.querySelectorAll('#section-transport, #psFieldNav')]
      .filter((d) => {
        const cs = getComputedStyle(d);
        return cs.position === 'fixed' && cs.display !== 'none' && d.getBoundingClientRect().height > 0;
      })
      .map((d) => {
        const b = d.getBoundingClientRect();
        return { id: d.id, top: b.top, bottom: b.bottom };
      });
    const occluded = docks.some((d) => r.bottom > d.top + 1 && r.top < d.bottom - 1 && r.top >= d.top - 2);
    return {
      found: true,
      sel,
      hidden: el.hidden || getComputedStyle(el).display === 'none',
      box: [r.x, r.y, r.width, r.height].map((n) => Math.round(n)),
      onTop: !!top && (el === top || el.contains(top)),
      by: top ? `${top.tagName}#${top.id}.${String(top.className).slice(0, 80)}` : null,
      occluded,
      docks,
    };
  }, selector);
}

(async () => {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const PORT = await getFreePort();
  const BASE = `http://127.0.0.1:${PORT}`;
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore',
  });
  let browser;
  try {
    await waitForServer(BASE);
    browser = await launchChromium();

    for (const vp of VIEWPORTS) {
      const label = `${vp.width}x${vp.height}`;
      console.log(`\n[Engineer @ ${label}]`);
      const ctx = await browser.newContext({
        viewport: vp,
        serviceWorkers: 'block',
      });
      const page = await ctx.newPage();
      const consoleErrors = [];
      const pageErrors = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('response', (res) => {
        if (res.status() >= 400) consoleErrors.push(`${res.status()} ${res.url()}`);
      });
      page.on('pageerror', (err) => pageErrors.push(String(err).split('\n')[0]));

      await page.goto(`${BASE}/app/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
      await dismissSplash(page);

      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        bodyScroll: document.body.scrollWidth,
        bodyClient: document.body.clientWidth,
      }));
      check(overflow.scrollWidth <= overflow.clientWidth + 1,
        `zero horizontal overflow @ ${label}`, overflow);

      if (vp.width <= 640) {
        const docks = await page.evaluate(() => {
          const nav = document.getElementById('psFieldNav');
          const transport = document.getElementById('section-transport');
          if (!nav || !transport) return { found: false };
          const nr = nav.getBoundingClientRect();
          const tr = transport.getBoundingClientRect();
          return {
            found: true,
            navH: Math.round(nr.height),
            transportBottom: Math.round(tr.bottom),
            navTop: Math.round(nr.top),
            overlap: Math.round((tr.bottom - nr.top) * 10) / 10,
            navPos: getComputedStyle(nav).position,
            transportPos: getComputedStyle(transport).position,
          };
        });
        check(docks.found && docks.navPos === 'fixed' && docks.transportPos === 'fixed' && docks.overlap <= 0.5,
          `transport sits above the field nav without overlap @ ${label}`, docks);
      }

      await page.evaluate(() => {
        document.querySelectorAll('details').forEach((d) => { d.open = true; });
        const transport = document.getElementById('section-transport');
        if (transport) transport.open = false;
      });
      await page.waitForTimeout(250);

      for (const sel of ['#saveProcBtn', '#saveOrigBtn', '#exportBtn', '#section-save']) {
        const hit = await hitTest(page, sel);
        if (sel === '#exportBtn' && hit.found && hit.hidden) {
          check(true, `${sel} is intentionally hidden @ ${label}`);
          continue;
        }
        check(hit.found && hit.onTop && !hit.occluded,
          `${sel} is reachable and not occluded by fixed docks @ ${label}`, hit);
      }

      if (vp.width <= 1199) {
        await page.evaluate(() => {
          const transport = document.getElementById('section-transport');
          if (transport) transport.open = true;
        });
        await page.waitForTimeout(300);
        const reserve = await page.evaluate(() => {
          const html = document.documentElement;
          const body = document.body;
          const transport = document.getElementById('section-transport');
          const nav = document.getElementById('psFieldNav');
          const htmlReserve = parseFloat(getComputedStyle(html).getPropertyValue('--vip-dock-reserve')) || 0;
          const bodyReserve = parseFloat(getComputedStyle(body).getPropertyValue('--vip-dock-reserve')) || 0;
          const bodyPad = parseFloat(getComputedStyle(body).paddingBottom) || 0;
          const dockH = transport && getComputedStyle(transport).position === 'fixed'
            ? Math.ceil(transport.getBoundingClientRect().height) : 0;
          const navH = nav && getComputedStyle(nav).position === 'fixed' && getComputedStyle(nav).display !== 'none'
            ? Math.ceil(nav.getBoundingClientRect().height) : 0;
          return { htmlReserve, bodyReserve, bodyPad, dockH, navH, needed: dockH + navH };
        });
        check(reserve.bodyReserve + 0.5 >= reserve.htmlReserve,
          `body inherits measured dock reserve @ ${label}`, reserve);
        check(reserve.bodyPad + 1 >= reserve.needed,
          `body padding covers expanded transport + field nav @ ${label}`, reserve);
        for (const sel of ['#saveProcBtn', '#saveOrigBtn', '#section-save']) {
          const hit = await hitTest(page, sel);
          check(hit.found && hit.onTop && !hit.occluded,
            `${sel} stays reachable with transport expanded @ ${label}`, hit);
        }
        await page.evaluate(() => {
          const transport = document.getElementById('section-transport');
          if (transport) transport.open = false;
        });
        await page.waitForTimeout(200);
      }

      const viz = await page.evaluate(() => {
        const spec = document.getElementById('tab-spectrogram');
        const wave = document.getElementById('tab-waveform');
        const specBtn = document.getElementById('btn-spectrogram');
        const waveBtn = document.getElementById('btn-waveform');
        const shown = (el) => el && getComputedStyle(el).display !== 'none' && !el.hidden;
        return {
          specShown: shown(spec),
          waveShown: shown(wave),
          specSelected: specBtn?.getAttribute('aria-selected'),
          waveSelected: waveBtn?.getAttribute('aria-selected'),
          specHidden: spec?.getAttribute('aria-hidden'),
          waveHidden: wave?.getAttribute('aria-hidden'),
        };
      });
      check(viz.specShown && !viz.waveShown, `only Spectrogram is visible by default @ ${label}`, viz);
      check(viz.specSelected === 'true' && viz.waveSelected === 'false',
        `Spectrogram tab ARIA is selected @ ${label}`, viz);
      check(viz.waveHidden === 'true' && viz.specHidden !== 'true',
        `inactive Waveform panel is aria-hidden @ ${label}`, viz);

      await page.evaluate(() => document.getElementById('btn-waveform')?.click());
      await page.waitForTimeout(150);
      const vizWave = await page.evaluate(() => {
        const spec = document.getElementById('tab-spectrogram');
        const wave = document.getElementById('tab-waveform');
        const shown = (el) => el && getComputedStyle(el).display !== 'none' && !el.hidden;
        return {
          specShown: shown(spec),
          waveShown: shown(wave),
          specSelected: document.getElementById('btn-spectrogram')?.getAttribute('aria-selected'),
          waveSelected: document.getElementById('btn-waveform')?.getAttribute('aria-selected'),
        };
      });
      check(!vizWave.specShown && vizWave.waveShown, `Waveform toggle hides Spectrogram @ ${label}`, vizWave);
      check(vizWave.waveSelected === 'true' && vizWave.specSelected === 'false',
        `Waveform tab ARIA is selected @ ${label}`, vizWave);

      await page.evaluate(() => document.getElementById('btnVizGallery')?.click());
      await page.waitForTimeout(150);
      const gallery = await page.evaluate(() => {
        const tabs = [...document.querySelectorAll('#tabBar [role="tab"]')];
        return {
          selected: tabs.filter((t) => t.getAttribute('aria-selected') === 'true').map((t) => t.id),
          tabbable: tabs.filter((t) => t.getAttribute('tabindex') === '0').map((t) => t.id),
          visiblePanels: [...document.querySelectorAll('.viz-card .panel[data-viz-panel]')].filter((p) => !p.hidden).length,
        };
      });
      check(gallery.selected.length === 1 && gallery.tabbable.length === 1 && gallery.visiblePanels > 1,
        `Gallery mode keeps one selected Tab-reachable viz tab @ ${label}`, gallery);
      await page.evaluate(() => document.getElementById('btnVizGallery')?.click());
      await page.waitForTimeout(150);

      const slider = await page.evaluate(() => {
        const input = document.querySelector('.dsp-slider-row input[type="range"].dsp-slider, input.dsp-slider');
        if (!input) return { found: false };
        const cs = getComputedStyle(input);
        const track = getComputedStyle(input, '::-webkit-slider-runnable-track');
        return {
          found: true,
          bg: cs.backgroundImage || cs.background,
          trackBg: track.backgroundImage || track.backgroundColor,
          height: input.getBoundingClientRect().height,
        };
      });
      const trackPainted = slider.found && (
        /gradient/i.test(slider.bg) || /gradient/i.test(slider.trackBg)
        || (slider.trackBg && slider.trackBg !== 'rgba(0, 0, 0, 0)' && slider.trackBg !== 'transparent')
      );
      check(trackPainted, `dsp-slider track renders (not a lone knob) @ ${label}`, slider);

      const chip = await page.evaluate(() => {
        const el = document.getElementById('vipConsensusModeChip');
        if (!el) return { found: false };
        const text = (el.textContent || '').trim();
        return {
          found: true,
          text,
          clipped: text === 'Voice Cla' || (el.scrollWidth > el.clientWidth + 1 && text.length < 12),
          width: Math.round(el.getBoundingClientRect().width),
        };
      });
      check(chip.found && chip.text.length >= 8 && !/^Voice Cla$/.test(chip.text) && !chip.clipped,
        `preset chip shows a readable preset name @ ${label}`, chip);

      const chrome = await page.evaluate(() => {
        const maximize = document.querySelector('.vip-block-chrome [data-act="maximize"], .vip-block-chrome button');
        const grip = document.querySelector('.vip-block-handle, .vip-panel-resize-handle, .vip-block-handle--height');
        const sticky = document.querySelector('.ec-col-rack, .transport-card');
        const stickyPos = sticky ? getComputedStyle(sticky).position : null;
        return {
          maximize: !!maximize,
          grip: !!grip,
          stickyPos,
          chromeDisplay: maximize ? getComputedStyle(maximize.closest('.vip-block-chrome') || maximize).display : null,
        };
      });
      check(chrome.maximize, `maximize control is present @ ${label}`, chrome);
      if (vp.width >= 1024) {
        check(chrome.grip, `resize grip is present at workstation width @ ${label}`, chrome);
      }

      if (chrome.maximize) {
        const maxBtn = page.locator('.vip-block-chrome [data-act="maximize"]').first();
        if (await maxBtn.count()) {
          await maxBtn.click({ timeout: 3000 }).catch(() => {});
        }
      }

      await page.evaluate(async () => {
        const save = document.getElementById('section-save');
        if (save) save.open = false;
        const blob = new Blob(['probe'], { type: 'audio/wav' });
        const mod = await import('/src/pipeline/video-export.js');
        mod.offerDownloadLink(blob, 'probe.wav');
      });
      await page.waitForTimeout(300);
      await page.locator('#procDownloadFallbackLink').scrollIntoViewIfNeeded().catch(() => {});
      const dl = await hitTest(page, '#procDownloadFallbackLink');
      const saveOpen = await page.evaluate(() => document.getElementById('section-save')?.open === true);
      const dlPaint = await page.evaluate(() => {
        const el = document.getElementById('procDownloadFallbackLink');
        if (!el) return { found: false };
        const cs = getComputedStyle(el);
        return {
          found: true,
          color: cs.color,
          decoration: cs.textDecorationLine || cs.textDecoration,
        };
      });
      check(saveOpen, `offerDownloadLink opens collapsed Save details @ ${label}`);
      check(dl.found && !dl.hidden && dl.onTop && !dl.occluded,
        `download link is focused into an unobstructed viewport @ ${label}`, dl);
      check(dlPaint.found && /rgb\(\s*241,\s*214,\s*154\s*\)/.test(dlPaint.color)
        && /underline/.test(dlPaint.decoration),
        `download link is champagne gold with underline @ ${label}`, dlPaint);

      const shot = path.join(ARTIFACT_DIR, `engineer-${label}.png`);
      await page.screenshot({ path: shot, fullPage: false });
      console.log(`  screenshot ${shot}`);

      const noisy = consoleErrors.filter((t) => !/favicon|Download the React DevTools|Failed to load resource: the server responded with a status of 403|403 .*\/app\/models\/(demucs_v4_quantized|ecapa_tdnn)\.onnx/i.test(t));
      check(noisy.length === 0, `zero console errors @ ${label}`, noisy.slice(0, 6));
      check(pageErrors.length === 0, `zero uncaught page errors @ ${label}`, pageErrors.slice(0, 6));
      await ctx.close();
    }

    const land = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
    });
    const landPage = await land.newPage();
    await landPage.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await landPage.waitForSelector('#unifiedSignalCanvas [data-header]', { timeout: 15000 });
    await landPage.locator('#unifiedSignalCanvas [data-header]').scrollIntoViewIfNeeded();
    const wrap = await landPage.evaluate(() => {
      const header = document.querySelector('#unifiedSignalCanvas [data-header]');
      const host = document.getElementById('unifiedSignalCanvas');
      const buttons = [...(header?.querySelectorAll('button[data-view]') || [])].map((btn) => {
        const r = btn.getBoundingClientRect();
        const hostR = host.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 12));
        return {
          text: (btn.textContent || '').trim(),
          insideHost: r.left >= hostR.left - 1 && r.right <= hostR.right + 1,
          onTop: !!top && (btn === top || btn.contains(top)),
        };
      });
      return {
        wrap: header ? getComputedStyle(header).flexWrap : null,
        inline: header ? header.getAttribute('style') : null,
        buttons,
      };
    });
    check(wrap.wrap === 'wrap', 'Signal Canvas header computes flex-wrap: wrap at 1280x800', wrap);
    check(wrap.buttons.length === 3 && wrap.buttons.every((b) => b.insideHost && b.onTop),
      'Signal Canvas view buttons stay inside the host and hit-testable at 1280x800', wrap);
    await land.close();
  } catch (err) {
    console.error(err);
    fails.push(String(err).split('\n')[0]);
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.kill('SIGTERM');
  }

  console.log('');
  if (fails.length) {
    console.log(`FAILED ${fails.length}`);
    for (const f of fails) console.log(`  - ${f}`);
    process.exit(1);
  }
  console.log('overlay-reachability-probe: PASS');
  process.exit(0);
})();
