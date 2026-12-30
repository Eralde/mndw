// @vitest-environment happy-dom
import {type MndwSpinner, defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MndwPlugin} from '@mndw/sdk';
import App from './App.svelte';
import {createHostServices} from './host-services.js';
import {HOST_VERSION} from './services/host-version.js';
import type {PageListEntry, PluginListEntry} from './runtime/plugin-types.js';
import {applyPluginListSnapshot} from './runtime/plugin-load-state.svelte.js';
import {appState} from './state/app.svelte.js';
import {FakeWebSocket} from './testing/fake-web-socket.js';

type MndwSelectElement = HTMLElement & {
  open: boolean;
  updateComplete: Promise<unknown>;
};

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let services: ReturnType<typeof createHostServices>;
let hostEventSequence = 0;

function render(hostServices?: ReturnType<typeof createHostServices>): void {
  if (hostServices === undefined) {
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

    hostServices = createHostServices();
  }

  services = hostServices;
  target = document.createElement('div');

  document.body.appendChild(target);
  defineMndwUi({overlay: services.overlay, initialLocale: services.locale.getLocale()});

  component = mount(App, {target, props: {services}});

  flushSync();
}

function loginLocaleSelect(): MndwSelectElement {
  const select = target.querySelector<MndwSelectElement>('.mndw-login__locale-select');

  if (!select) {
    throw new Error('Login locale selector was not rendered');
  }

  return select;
}

function renderedSelectPanel(): Element | null {
  return document.querySelector('mndw-select-panel');
}

beforeEach(() => {
  appState.authenticated = false;
  appState.ready = false;
  appState.locale = 'en';
  appState.localeSwitchPending = false;
});

afterEach(async () => {
  if (component !== undefined) {
    await unmount(component);
  }

  services?.registry.clear();

  document.body.innerHTML = '';

  vi.unstubAllGlobals();
});

function renderForHostEvents(useFakeTimers = false): {
  socket: FakeWebSocket;
  sockets: FakeWebSocket[];
  listPlugins: ReturnType<typeof vi.spyOn>;
} {
  const sockets: FakeWebSocket[] = [];

  if (useFakeTimers) {
    vi.useFakeTimers();
  }

  class TrackingWebSocket extends FakeWebSocket {
    constructor() {
      super();
      sockets.push(this);
    }
  }

  vi.stubGlobal('WebSocket', TrackingWebSocket as unknown as typeof WebSocket);

  services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});

  const listPlugins = vi.spyOn(services.mgmtClient, 'listPlugins').mockResolvedValue([]);

  services.router.create(services.registry);

  appState.authenticated = true;
  appState.ready = true;

  render(services);

  const socket = sockets[0];

  if (socket === undefined) {
    throw new Error('Expected the host event stream to open a socket');
  }

  socket.open();
  // The host asks for the latest retained daemon.updated; live events wait for that answer.
  socket.receive({type: 'hello', ringSize: 1024});
  socket.receive({type: 'history', id: 1, events: []});

  return {socket, sockets, listPlugins};
}

function sendHostEvent(
  socket: FakeWebSocket,
  topic: 'plugin.installed' | 'daemon.updated',
  payload: {name: string; version: string} | {version: string},
): void {
  socket.receive({
    type: 'event',
    event: {
      id: `01J5KZ0000000000000000000${++hostEventSequence}`,
      ts: 1725552000123,
      topic,
      source: 'internal',
      payload,
    },
  });
}

describe('host runtime events', () => {
  it('refetches the plugin list after a plugin event', async () => {
    const {socket, listPlugins} = renderForHostEvents();

    sendHostEvent(socket, 'plugin.installed', {name: 'new-widget', version: '1.0.0'});

    await vi.waitFor(() => expect(listPlugins).toHaveBeenCalledTimes(1));
  });

  it('keeps listening through a change of the plugin list instead of starting over', () => {
    renderForHostEvents();

    const createFacade = vi.spyOn(services.eventStream, 'createFacade');
    const disposeFacade = vi.spyOn(services.eventStream, 'disposeFacade');

    applyPluginListSnapshot([{
      name: 'new-widget',
      type: 'widget',
      version: '1.0.0',
      label: 'New widget',
      entry: 'index.js',
      source: 'upload',
      approval: 'approved',
      enabled: true,
      size: {w: 4, h: 3},
      backend: {routes: {}},
    } as PluginListEntry]);
    flushSync();

    expect(disposeFacade).not.toHaveBeenCalled();
    expect(createFacade).not.toHaveBeenCalled();
  });

  it('coalesces a plugin event burst into one refetch inside the throttle window', () => {
    const {socket, listPlugins} = renderForHostEvents(true);

    sendHostEvent(socket, 'plugin.installed', {name: 'first-widget', version: '1.0.0'});
    sendHostEvent(socket, 'plugin.installed', {name: 'second-widget', version: '1.0.0'});
    sendHostEvent(socket, 'plugin.installed', {name: 'third-widget', version: '1.0.0'});

    expect(listPlugins).toHaveBeenCalledTimes(1);
  });

  it('shows the update banner only when daemon version differs from the host bundle', () => {
    const {socket} = renderForHostEvents();

    sendHostEvent(socket, 'daemon.updated', {version: HOST_VERSION});
    flushSync();
    expect(target.querySelector('.mndw-daemon-updated')).toBeNull();

    sendHostEvent(socket, 'daemon.updated', {version: `${HOST_VERSION}-next`});
    flushSync();
    expect(target.querySelector('.mndw-daemon-updated')?.textContent).toBe(
      'mndw was updated. Reload the page to use the new version.',
    );
  });
});

describe('live updates banner', () => {
  it('appears when the daemon refuses the event stream and goes away when it reconnects', () => {
    const {socket, sockets} = renderForHostEvents(true);

    expect(target.querySelector('.mndw-live-updates-unavailable')).toBeNull();

    socket.closeWith(4100, 'SUBSCRIBER_LIMIT');
    flushSync();
    expect(target.querySelector('.mndw-live-updates-unavailable')?.textContent?.trim()).toContain(
      'Live updates are unavailable',
    );

    vi.advanceTimersByTime(60_000);
    sockets[1]?.open();
    sockets[1]?.receive({type: 'hello', ringSize: 1024});
    flushSync();
    expect(target.querySelector('.mndw-live-updates-unavailable')).toBeNull();
  });
});

describe('App login overlays', () => {
  it('renders the login language options after a mouse click', async () => {
    render();

    const select = loginLocaleSelect();

    await select.updateComplete;

    select.dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true}));
    flushSync();

    expect(select.open).toBe(true);
    expect(renderedSelectPanel()).not.toBeNull();
  });

  it('renders the login language options after keyboard activation', async () => {
    render();

    const select = loginLocaleSelect();

    await select.updateComplete;

    select.focus();
    select.dispatchEvent(
      new KeyboardEvent(
        'keydown',
        {
          key: 'ArrowDown',
          bubbles: true,
          composed: true,
        },
      ),
    );
    flushSync();

    expect(select.open).toBe(true);
    expect(renderedSelectPanel()).not.toBeNull();
  });
});

describe('App loading state', () => {
  it('renders the loading status without marking the status itself busy', async () => {
    appState.authenticated = true;
    appState.ready = false;

    render();

    const loading = target.querySelector<MndwSpinner>('mndw-spinner.mndw-loading');

    expect(loading).not.toBeNull();
    await loading?.updateComplete;
    expect(loading?.hasAttribute('role')).toBe(false);
    expect(loading?.hasAttribute('aria-busy')).toBe(false);
    expect(loading?.shadowRoot?.querySelector('[part="label"]')?.textContent?.trim()).toBe('Loading…');
  });
});

describe('App shell service graph', () => {
  it('switches host and mounted plugin language through the header', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

    const hostServices = createHostServices();

    hostServices.locale.initLocale();

    const entry: PageListEntry = {
      name: 'locale-probe',
      version: '1.0.0',
      label: 'Locale probe',
      entry: 'index.js',
      source: 'builtin',
      approval: 'approved',
      enabled: true,
      backend: {routes: {}},
      type: 'page',
      route: '/locale-probe',
    };
    const plugin: MndwPlugin = {
      createInstance: (container, context) => {
        const localeNode = document.createElement('span');

        localeNode.dataset.pluginLocale = '';

        container.appendChild(localeNode);

        const subscription = context.i18n.locale$.subscribe((locale) => {
          localeNode.textContent = locale;
        });

        return {unmount: () => subscription.unsubscribe()};
      },
    };

    hostServices.registry.register({entry, module: plugin});

    const router = hostServices.router.create(hostServices.registry);

    await router.navigate('/locale-probe');

    appState.authenticated = true;
    appState.ready = true;

    render(hostServices);

    const localeSelect = target.querySelector<HTMLElement & {value: string}>('.mndw-header__locale-select');

    expect(target.querySelector('.mndw-header__logout')?.textContent?.trim()).toBe('Log out');
    expect(target.querySelector('[data-plugin-locale]')?.textContent).toBe('en');

    if (localeSelect === null) {
      throw new Error('locale select not rendered');
    }

    localeSelect.value = 'ru';

    localeSelect.dispatchEvent(new Event('change', {bubbles: true}));

    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-header__logout')?.textContent?.trim()).toBe('Выйти');
      expect(appState.locale).toBe('ru');
      expect(target.querySelector('[data-plugin-locale]')?.textContent).toBe('ru');
    });
  });
});
