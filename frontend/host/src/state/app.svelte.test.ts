// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ToastStore} from '../services/toast/toast.svelte.js';

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');

async function loadAppState(matches: boolean): Promise<typeof import('./app.svelte.js')> {
  vi.resetModules();

  const matchMedia = vi.fn(() => ({matches, media: '(max-width: 720px)'}));

  vi.stubGlobal('matchMedia', matchMedia);
  Object.defineProperty(window, 'matchMedia', {configurable: true, value: matchMedia});

  return import('./app.svelte.js');
}

describe('app state mobile default', () => {
  afterEach(() => {
    vi.unstubAllGlobals();

    if (originalMatchMedia === undefined) {
      Reflect.deleteProperty(window, 'matchMedia');
    } else {
      Object.defineProperty(window, 'matchMedia', originalMatchMedia);
    }
  });

  it('starts mobile drawer closed without setting desktop collapse intent', async () => {
    const {appState} = await loadAppState(true);

    expect(appState.mobileSidebarOpen).toBe(false);
    expect(appState.desktopSidebarCollapsed).toBe(false);
  });

  it('starts desktop sidebar open and mobile drawer closed on desktop', async () => {
    const {appState} = await loadAppState(false);

    expect(appState.mobileSidebarOpen).toBe(false);
    expect(appState.desktopSidebarCollapsed).toBe(false);
  });

  it('toggles mobile drawer state independently from desktop collapse intent', async () => {
    const {appState, toggleSidebar} = await loadAppState(true);

    toggleSidebar();

    expect(appState.mobileSidebarOpen).toBe(true);
    expect(appState.desktopSidebarCollapsed).toBe(false);
  });

  it('toggles desktop collapse intent without changing mobile drawer state', async () => {
    const {appState, toggleSidebar} = await loadAppState(false);

    toggleSidebar();

    expect(appState.mobileSidebarOpen).toBe(false);
    expect(appState.desktopSidebarCollapsed).toBe(true);
  });

  it('clears host and device snapshots on logout', async () => {
    const {appState, resetToLogin} = await loadAppState(false);

    appState.hostInfo = {locale: 'en', theme: 'dark'};
    appState.deviceInfo = {
      deviceName: 'Hopper',
      vendor: 'Keenetic',
      manufacturer: 'Keenetic',
      model: 'Hopper',
      series: 'Hopper',
      region: 'WW',
      hwId: 'id',
      hwVersion: '1',
      firmwareVersion: '4',
      firmwareRelease: '4',
      features: [],
      components: [],
      switchports: {list: [], layout: [], hasPortStats: false},
      usb: {ports: []},
    };

    resetToLogin(new ToastStore());

    expect(appState.hostInfo).toBeNull();
    expect(appState.deviceInfo).toBeNull();
  });

  it('closes the phone menu on logout, so the next sign-in does not start with it open', async () => {
    const {appState, resetToLogin} = await loadAppState(false);

    appState.mobileSidebarOpen = true;

    resetToLogin(new ToastStore());

    expect(appState.mobileSidebarOpen).toBe(false);
  });

  it('mutes toasts on reset to login and unmutes on the next auth run', async () => {
    const {beginAuthRun, resetToLogin} = await loadAppState(false);
    const toast = new ToastStore();

    toast.clear();
    resetToLogin(toast);
    toast.error('late 401');
    expect(toast.toasts).toHaveLength(0);

    beginAuthRun(toast);
    toast.error('real failure');
    expect(toast.toasts).toHaveLength(1);

    toast.clear();
  });

  it('tells the reset listeners on every reset to login until they are removed', async () => {
    const {onResetToLogin, resetToLogin} = await loadAppState(false);
    const listener = vi.fn();
    const remove = onResetToLogin(listener);

    resetToLogin(new ToastStore());
    resetToLogin(new ToastStore());

    expect(listener).toHaveBeenCalledTimes(2);

    remove();
    resetToLogin(new ToastStore());

    expect(listener).toHaveBeenCalledTimes(2);
  });
});
