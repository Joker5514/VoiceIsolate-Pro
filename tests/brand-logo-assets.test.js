/**
 * Brand logo assets — crystal logo (Dec 6, 2026).
 *
 * Randy supplied a new logo (blue-crystal banner) and a simple version
 * (app icon), both reworked to the red #E56A35 voice lane with the wordmark
 * fixed to "VoiceIsolate Pro" (no hyphen, no TM). This test pins where they
 * land in the program:
 *
 *   - public/icon.jpg is the new simple icon: the favicon + PWA/manifest
 *     icon referenced from every page. 1024x1024 JPEG.
 *   - public/app/media/brand-banner.jpg is the banner, shown as the
 *     Engineer hero fallback — the steady state after the 6 s intro loop
 *     is released, and the immediate state on every hero-video opt-out
 *     (reduced motion / Save-Data / offline). The video gate itself is
 *     untouched: preload="none", URL on data-src, no <source>.
 *
 * The old hero fallback was a "VIP" text mark; the banner replaces it.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readBuf = (rel) => fs.readFileSync(path.join(ROOT, rel));

/** Strip block comments so assertions match code, not comments. */
const code = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '');

/** JPEG dimensions from the first SOF0/SOF2 marker; throws when absent. */
function jpegSize(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
    throw new Error('not a JPEG (bad SOI marker)');
  }
  let i = 2;
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) { i += 1; continue; }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (marker === 0xc0 || marker === 0xc2) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  throw new Error('no SOF0/SOF2 marker found');
}

describe('brand logo assets', () => {
  test('public/icon.jpg is the new simple icon (1024x1024 JPEG)', () => {
    const buf = readBuf('public/icon.jpg');
    expect(buf.length).toBeGreaterThan(100 * 1024);
    expect(jpegSize(buf)).toEqual({ width: 1024, height: 1024 });
  });

  test('public/app/media/brand-banner.jpg is the wide banner (landscape JPEG)', () => {
    const buf = readBuf('public/app/media/brand-banner.jpg');
    expect(buf.length).toBeGreaterThan(100 * 1024);
    const { width, height } = jpegSize(buf);
    expect(width).toBeGreaterThanOrEqual(1600);
    expect(width).toBeGreaterThan(height);
  });

  test('favicon/manifest still point at /icon.jpg', () => {
    for (const rel of ['public/index.html', 'public/app/index.html', 'public/manifest.json']) {
      expect(read(rel)).toContain('/icon.jpg');
    }
  });
});

describe('Engineer hero shows the brand banner', () => {
  const engineerHtml = read('public/app/index.html');

  test('hero fallback is the banner image, not the old VIP text mark', () => {
    const fallback = /<div id="heroFallback"[\s\S]*?<\/div>/.exec(engineerHtml);
    expect(fallback).not.toBeNull();
    expect(fallback[0]).toMatch(/<img[^>]+src="media\/brand-banner\.jpg"/);
    expect(fallback[0]).toMatch(/alt="[^"]+"/);
    expect(fallback[0]).not.toMatch(/vip-hero-fallback-mark/);
    expect(fallback[0]).not.toMatch(/vip-hero-fallback-text/);
  });

  test('hero video gate is untouched (opt-in loop, no eager source)', () => {
    const tag = /<video id="heroVideo"[\s\S]*?<\/video>/.exec(engineerHtml);
    expect(tag).not.toBeNull();
    expect(tag[0]).toMatch(/preload="none"/);
    expect(tag[0]).toMatch(/data-src="media\/Voice_Isolate_Pro_logo_animation_202606182115\.mp4"/);
    expect(tag[0]).not.toMatch(/<source\s/);
    expect(tag[0]).not.toMatch(/poster="media\/brand-banner\.jpg"/);
  });

  test('fallback image fills the hero frame', () => {
    const css = code(read('public/app/style.css'));
    expect(css).toMatch(/\.vip-hero-fallback-img\s*\{[^}]*width:\s*100%[^}]*height:\s*100%[^}]*object-fit:\s*cover/s);
  });
});
