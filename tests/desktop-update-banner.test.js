/**
 * @jest-environment jsdom
 */
'use strict';

/* global document */

let mountDesktopUpdateBanner;

beforeAll(async () => {
  ({ mountDesktopUpdateBanner } = await import('../src/presentation/DesktopUpdateBanner.js'));
});

afterEach(() => {
  delete globalThis.vipDesktop;
  document.body.textContent = '';
  document.getElementById('vip-desktop-update-style')?.remove();
});

describe('DesktopUpdateBanner', () => {
  test('stays unmounted in the browser shell', () => {
    expect(mountDesktopUpdateBanner({ document })).toBeNull();
    expect(document.querySelector('.vip-update-banner')).toBeNull();
  });

  test('desktop check/download/install stay user-initiated', async () => {
    const listeners = [];
    globalThis.vipDesktop = {
      checkForUpdates: jest.fn(async () => ({ ok: true, updateInfo: '25.0.3' })),
      downloadUpdate: jest.fn(async () => ({ ok: true })),
      installUpdate: jest.fn(async () => ({ ok: true })),
      onUpdateStatus: (cb) => {
        listeners.push(cb);
        return () => {};
      },
    };
    const mounted = mountDesktopUpdateBanner({ document });
    expect(mounted).not.toBeNull();
    const banner = document.querySelector('.vip-update-banner');
    expect(banner.hidden).toBe(false);
    banner.querySelector('button').click();
    await Promise.resolve();
    expect(globalThis.vipDesktop.checkForUpdates).toHaveBeenCalled();
    listeners[0]({ state: 'available', version: '25.0.3' });
    const download = [...banner.querySelectorAll('button')].find((btn) => btn.textContent === 'Download update');
    expect(download.hidden).toBe(false);
    download.click();
    await Promise.resolve();
    expect(globalThis.vipDesktop.downloadUpdate).toHaveBeenCalled();
    listeners[0]({ state: 'downloaded', version: '25.0.3' });
    const install = [...banner.querySelectorAll('button')].find((btn) => btn.textContent === 'Restart to install');
    expect(install.hidden).toBe(false);
    install.click();
    await Promise.resolve();
    expect(globalThis.vipDesktop.installUpdate).toHaveBeenCalled();
    mounted.unmount();
  });

  test('install IPC failure paints an error instead of swallowing the Promise', async () => {
    const listeners = [];
    globalThis.vipDesktop = {
      checkForUpdates: jest.fn(async () => ({ ok: true })),
      downloadUpdate: jest.fn(async () => ({ ok: true })),
      installUpdate: jest.fn(async () => ({ ok: false, reason: 'dev' })),
      onUpdateStatus: (cb) => {
        listeners.push(cb);
        return () => {};
      },
    };
    const mounted = mountDesktopUpdateBanner({ document });
    const banner = document.querySelector('.vip-update-banner');
    listeners[0]({ state: 'downloaded', version: '25.0.3' });
    const install = [...banner.querySelectorAll('button')].find((btn) => btn.textContent === 'Restart to install');
    install.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(globalThis.vipDesktop.installUpdate).toHaveBeenCalled();
    expect(banner.textContent).toMatch(/Update check failed: dev/);
    globalThis.vipDesktop.installUpdate.mockRejectedValueOnce(new Error('ipc closed'));
    install.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(banner.textContent).toMatch(/Update check failed: ipc closed/);
    mounted.unmount();
  });

  test('replays a startup update status that arrived before the banner subscribed', async () => {
    globalThis.vipDesktop = {
      checkForUpdates: jest.fn(async () => ({ ok: true })),
      downloadUpdate: jest.fn(async () => ({ ok: true })),
      installUpdate: jest.fn(() => ({ ok: true })),
      onUpdateStatus: () => () => {},
      getUpdateStatus: jest.fn(async () => ({ state: 'available', version: '25.0.3' })),
    };
    const mounted = mountDesktopUpdateBanner({ document });
    await Promise.resolve();
    await Promise.resolve();
    const banner = document.querySelector('.vip-update-banner');
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toMatch(/Desktop update 25\.0\.3 is available/);
    const download = [...banner.querySelectorAll('button')].find((btn) => btn.textContent === 'Download update');
    expect(download.hidden).toBe(false);
    expect(globalThis.vipDesktop.getUpdateStatus).toHaveBeenCalled();
    mounted.unmount();
  });

  test('mounting twice is a singleton: one banner, one listener, remount after unmount', async () => {
    const listeners = [];
    let unsubscribed = 0;
    globalThis.vipDesktop = {
      checkForUpdates: jest.fn(async () => ({ ok: true })),
      downloadUpdate: jest.fn(async () => ({ ok: true })),
      installUpdate: jest.fn(() => ({ ok: true })),
      onUpdateStatus: (cb) => {
        listeners.push(cb);
        return () => { unsubscribed += 1; };
      },
      getUpdateStatus: jest.fn(async () => ({ state: 'available', version: '25.0.3' })),
    };
    const first = mountDesktopUpdateBanner({ document });
    const second = mountDesktopUpdateBanner({ document });
    expect(second).toBe(first);
    expect(document.querySelectorAll('.vip-update-banner')).toHaveLength(1);
    expect(listeners).toHaveLength(1);
    first.unmount();
    first.unmount();
    expect(unsubscribed).toBe(1);
    expect(document.querySelector('.vip-update-banner')).toBeNull();
    const third = mountDesktopUpdateBanner({ document });
    expect(third).not.toBe(first);
    expect(document.querySelectorAll('.vip-update-banner')).toHaveLength(1);
    third.unmount();
  });

  test('missing download/install bridge methods hide those actions instead of throwing', async () => {
    const listeners = [];
    globalThis.vipDesktop = {
      checkForUpdates: jest.fn(async () => ({ ok: true })),
      onUpdateStatus: (cb) => {
        listeners.push(cb);
        return () => {};
      },
    };
    const mounted = mountDesktopUpdateBanner({ document });
    const banner = document.querySelector('.vip-update-banner');
    listeners[0]({ state: 'available', version: '25.0.3' });
    const download = [...banner.querySelectorAll('button')].find((btn) => btn.textContent === 'Download update');
    expect(download.hidden).toBe(true);
    listeners[0]({ state: 'downloaded', version: '25.0.3' });
    const install = [...banner.querySelectorAll('button')].find((btn) => btn.textContent === 'Restart to install');
    expect(install.hidden).toBe(true);
    expect(() => install.click()).not.toThrow();
    mounted.unmount();
    listeners[0]({ state: 'available', version: '25.0.3' });
    expect(document.querySelector('.vip-update-banner')).toBeNull();
  });
});
