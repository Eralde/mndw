// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import App from '../App.svelte';
import {createHostServices} from '../host-services.js';
import {notFoundState, readNotFoundReason} from '../router/not-found-state.js';
import {appState} from '../state/app.svelte.js';
import {FakeWebSocket} from '../testing/fake-web-socket.js';

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let services: ReturnType<typeof createHostServices>;

async function renderAt(path: string, state?: unknown): Promise<void> {
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

  services = createHostServices();

  services.locale.initLocale();

  const router = services.router.create(services.registry);

  await router.navigate(path as '/', state === undefined ? undefined : {state});

  appState.authenticated = true;
  appState.ready = true;
  target = document.createElement('div');

  document.body.appendChild(target);
  defineMndwUi({overlay: services.overlay, initialLocale: services.locale.getLocale()});

  component = mount(App, {target, props: {services}});

  flushSync();
}

describe('not-found page', () => {
  beforeEach(() => {
    appState.locale = 'en';
  });

  afterEach(async () => {
    await unmount(component);
    services.registry.clear();

    document.body.innerHTML = '';

    window.history.replaceState(null, '', '/');

    appState.authenticated = false;
    appState.ready = false;

    vi.unstubAllGlobals();
  });

  it('shows a localized not-found page with a link to the dashboard and keeps the URL', async () => {
    await renderAt('/no-such-page');

    const page = target.querySelector('.mndw-not-found');

    expect(page?.querySelector('h2')).toBeNull();
    expect(target.querySelectorAll('h1')).toHaveLength(1);
    expect(target.querySelector('.mndw-page-frame__header h1')?.textContent).toBe('Page not found');
    expect(page?.textContent).toContain('Nothing is served at /no-such-page.');
    expect(page?.querySelector('a')?.getAttribute('href')).toBe('/');
    expect(page?.querySelector('a')?.textContent).toBe('Go to the dashboard');
    expect(target.querySelector('.mndw-dashboard-page')).toBeNull();
    expect(window.location.pathname).toBe('/no-such-page');
  });

  it('shows the reason line carried by the route state, translated by the host', async () => {
    await renderAt('/gone', notFoundState({key: 'page-plugin.open-error', values: {title: 'Gone'}}));

    expect(target.querySelector('.mndw-not-found__reason')?.textContent).toBe(
      'Could not open the page of plugin Gone.',
    );
  });

  it('shows the removed or disabled plugin reason with a dashboard link', async () => {
    await renderAt('/plugin-route', notFoundState({key: 'not-found.plugin-unavailable'}));

    expect(target.querySelector('.mndw-not-found__reason')?.textContent).toBe(
      'This plugin was removed or disabled.',
    );
    expect(target.querySelector('.mndw-not-found a')?.getAttribute('href')).toBe('/');
  });

  it('shows no reason line without route state', async () => {
    await renderAt('/gone');

    expect(target.querySelector('.mndw-not-found__reason')).toBeNull();
  });

  it('shows a percent-encoded path decoded', async () => {
    await renderAt('/%D1%82%D0%B5%D1%81%D1%82');

    expect(target.querySelector('.mndw-not-found__text')?.textContent).toBe('Nothing is served at /тест.');
  });

  it('shows a malformed percent sequence as typed instead of throwing', async () => {
    await renderAt('/bad%E0%A4%A');

    expect(target.querySelector('.mndw-not-found__text')?.textContent).toBe('Nothing is served at /bad%E0%A4%A.');
  });

  it('shows the dashboard at the root path', async () => {
    await renderAt('/');

    expect(target.querySelector('.mndw-dashboard-page')).not.toBeNull();
    expect(target.querySelector('.mndw-not-found')).toBeNull();
  });
});

describe('readNotFoundReason', () => {
  it('round-trips a reason and ignores foreign state', () => {
    expect(readNotFoundReason(notFoundState({key: 'a.b', values: {name: 'value'}}))).toEqual({key: 'a.b',
      values: {name: 'value'}});
    expect(readNotFoundReason(notFoundState({key: 'a.b'}))).toEqual({key: 'a.b'});
    expect(readNotFoundReason(null)).toBeUndefined();
    expect(readNotFoundReason({})).toBeUndefined();
    expect(readNotFoundReason({mndwNotFound: {key: 7}})).toBeUndefined();
    expect(readNotFoundReason({mndwNotFound: {key: 'a.b', values: {name: 1}}})).toEqual({key: 'a.b'});
  });
});
