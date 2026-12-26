// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import type {DeviceInfoData, MndwPlugin} from '@mndw/sdk';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
// `pristineFetch` binds `globalThis.fetch` when it is imported, so the stub must exist before the imports run.
// Without it the Settings and Packages pages send real requests to happy-dom's default origin, 127.0.0.1:3000.
vi.hoisted(() => {
  globalThis.fetch = () => Promise.resolve(new Response('{}', {status: 503}));
});

import App from './App.svelte';
import {FALLBACK_DEVICE_INFO} from './constants.js';
import {createHostServices} from './host-services.js';
import type {PageListEntry} from './runtime/plugin-types.js';
import {appState, resetToLogin} from './state/app.svelte.js';
import {FakeWebSocket} from './testing/fake-web-socket.js';

const DEVICE = 'Keenetic Giga';

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let services: ReturnType<typeof createHostServices>;

function deviceInfo(deviceName: string): DeviceInfoData {
  return {...FALLBACK_DEVICE_INFO, deviceName};
}

function registerPage(name: string, label: string, route: string): void {
  const entry: PageListEntry = {
    name,
    version: '1.0.0',
    label,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: {routes: {}},
    type: 'page',
    route,
  };
  const module = {createInstance: vi.fn(() => ({unmount: vi.fn()}))} as unknown as MndwPlugin;

  services.registry.register({entry, module});
}

/** Mounts the whole app signed in at `path`, with the device name known unless `name` is null. */
async function renderAt(path: string, name: string | null = DEVICE): Promise<void> {
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

  services = createHostServices({
    setUiLocale: (locale): void => {
      appState.locale = locale;
    },
  });

  services.locale.initLocale();
  registerPage('traffic-page', 'Traffic', '/traffic');

  const router = services.router.create(services.registry);

  await router.navigate(path as '/');

  appState.deviceInfo = name === null ? null : deviceInfo(name);
  appState.authenticated = true;
  appState.ready = true;
  target = document.createElement('div');

  document.body.appendChild(target);
  defineMndwUi({overlay: services.overlay, initialLocale: services.locale.getLocale()});

  component = mount(App, {target, props: {services}});

  flushSync();
}

beforeEach(() => {
  document.title = 'mndw';
  appState.locale = 'en';
  appState.authenticated = false;
  appState.ready = false;
  appState.deviceInfo = null;
});

afterEach(async () => {
  await unmount(component);
  services.registry.clear();

  document.body.innerHTML = '';

  window.history.replaceState(null, '', '/');
  resetToLogin(services.toast);

  appState.locale = 'en';

  vi.unstubAllGlobals();
});

describe('browser tab title', () => {
  it('is just the device name on the dashboard', async () => {
    await renderAt('/');

    expect(document.title).toBe(DEVICE);
  });

  it('treats the /login path as the dashboard', async () => {
    await renderAt('/login');

    expect(document.title).toBe(DEVICE);
  });

  it.each([
    ['/packages', 'Entware'],
    ['/packages/services', 'Entware'],
    ['/settings', 'Settings'],
    ['/settings/diagnostics', 'Settings'],
    ['/Settings/', 'Settings'],
  ])('names the host page on %s', async (path, page) => {
    await renderAt(path);

    expect(document.title).toBe(`${page} — ${DEVICE}`);
  });

  it.each([
    '/settings/foo',
    '/settings/general/foo',
    '/packages/foo',
    '/packages/services/foo',
  ])('names %s as not found, because the router renders no page there', async (path) => {
    await renderAt(path);

    expect(document.title).toBe(`Page not found — ${DEVICE}`);
  });

  it.each(['/traffic', '/traffic/live', '/Traffic/'])('uses the sidebar label on the plugin page %s', async (path) => {
    await renderAt(path);

    expect(document.title).toBe(`Traffic — ${DEVICE}`);
  });

  it('names an unknown address as not found', async () => {
    await renderAt('/no-such-page');

    expect(document.title).toBe(`Page not found — ${DEVICE}`);
  });

  it('follows in-app navigation', async () => {
    await renderAt('/');
    await services.router.current?.navigate('/settings');
    flushSync();

    expect(document.title).toBe(`Settings — ${DEVICE}`);

    await services.router.current?.navigate('/');
    flushSync();

    expect(document.title).toBe(DEVICE);
  });

  it('stays "mndw" while the device name is unknown and picks the name up when it arrives', async () => {
    await renderAt('/settings', null);

    expect(document.title).toBe('mndw');

    appState.deviceInfo = deviceInfo(DEVICE);

    flushSync();

    expect(document.title).toBe(`Settings — ${DEVICE}`);
  });

  it('follows the page when its plugin is removed and then reinstated while the tab is on its path', async () => {
    await renderAt('/traffic');
    expect(document.title).toBe(`Traffic — ${DEVICE}`);

    services.registry.remove('traffic-page');
    services.router.refresh(services.registry);
    await vi.waitFor(() => expect(target.querySelector('.mndw-not-found')).not.toBeNull());
    flushSync();

    expect(document.title).toBe(`Page not found — ${DEVICE}`);

    registerPage('traffic-page', 'Traffic', '/traffic');
    services.router.refresh(services.registry);
    await vi.waitFor(() => expect(target.querySelector('.mndw-not-found')).toBeNull());
    flushSync();

    expect(document.title).toBe(`Traffic — ${DEVICE}`);
  });

  it('treats a blank device name as unknown', async () => {
    await renderAt('/', '  ');

    expect(document.title).toBe('mndw');
  });

  it('switches the page name with the language and keeps the device name', async () => {
    await renderAt('/settings');
    await services.locale.setLocale('ru');
    flushSync();

    expect(document.title).toBe(`Настройки — ${DEVICE}`);

    await services.locale.setLocale('en');
    flushSync();

    expect(document.title).toBe(`Settings — ${DEVICE}`);
  });

  it('returns to "mndw" on logout and is rebuilt on the next login', async () => {
    await renderAt('/packages');
    resetToLogin(services.toast);
    flushSync();

    expect(document.title).toBe('mndw');

    appState.deviceInfo = deviceInfo('Another router');
    appState.authenticated = true;
    appState.ready = true;

    flushSync();

    expect(document.title).toBe('Entware — Another router');
  });
});
