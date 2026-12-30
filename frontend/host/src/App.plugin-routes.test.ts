// @vitest-environment happy-dom
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type MndwSpinner, defineMndwUi} from '@mndw/ui';
import type {MndwPlugin} from '@mndw/sdk';
import App from './App.svelte';
import {createHostServices} from './host-services.js';
import {loadPlugins, syncPlugins} from './runtime/plugin-loader.js';
import type {PageListEntry, PluginListEntry} from './runtime/plugin-types.js';
import {HOST_PATHS} from './router/host-routes.js';
import {appState, beginAuthRun, finishAuthRun} from './state/app.svelte.js';
import {FakeWebSocket} from './testing/fake-web-socket.js';

vi.mock('gridstack', () => ({
  GridStack: {
    GDRev: '12.6.0',
    init: () => ({
      on: vi.fn(),
      off: vi.fn(),
      save: vi.fn(() => []),
      destroy: vi.fn(),
      getColumn: vi.fn(() => 12),
      getGridItems: vi.fn(() => []),
    }),
  },
}));

const NOT_SERVED = 'Nothing is served at /notifier.';

interface PendingBundle {
  resolve(): void;
  reject(error: Error): void;
}

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let services: ReturnType<typeof createHostServices>;
let listed: PluginListEntry[];
let bundles: Map<string, PendingBundle>;
let holdBundles: boolean;
let listDelays: number[];

const notifierModule: MndwPlugin = {
  createInstance: (container) => {
    container.textContent = 'Notifier page';

    return {unmount() {}};
  },
};

function notifier(over: Partial<PageListEntry> = {}): PageListEntry {
  return {
    name: 'notifier',
    version: '1.0.0',
    label: 'Notifier',
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    backend: {routes: {}},
    type: 'page',
    route: '/notifier',
    ...over,
  };
}

/** The shell as a signed-in tab has it: the list loaded, every bundle fetched after that held until the test lets it go. */
async function openShell(initial: PluginListEntry[], path = '/'): Promise<void> {
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

  listed = initial;
  bundles = new Map();
  holdBundles = false;
  listDelays = [];
  services = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});

  const readList = (): Promise<PluginListEntry[]> => {
    const answer = listed;

    const delay = listDelays.shift();

    return delay === undefined
      ? Promise.resolve(answer)
      : new Promise((resolve) => setTimeout(() => resolve(answer), delay));
  };

  vi.spyOn(services.mgmtClient, 'listPlugins').mockImplementation(readList);
  // The plugin manager reads the list with the refused plugins; those come from the same answer.
  vi.spyOn(services.mgmtClient, 'listPluginsWithRefused').mockImplementation(async () => {
    return {plugins: await readList(), refused: []};
  });
  vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(null);

  await services.menu.load();
  await services.locale.setLocale(appState.locale);

  defineMndwUi({overlay: services.overlay, initialLocale: services.locale.getLocale()});

  const generation = beginAuthRun(services.toast);

  await loadPlugins({
    fetchList: () => Promise.resolve(listed),
    registry: services.registry,
    catalogService: services.catalog,
    pluginStylesheets: services.pluginStylesheets,
    toast: services.toast,
    getLocale: () => services.locale.getLocale(),
    importModule: (url) =>
      new Promise((resolve, reject) => {
        const name = /\/([^/?]+)\/index\.js/.exec(url)?.[1] ?? url;

        if (holdBundles) {
          bundles.set(name, {resolve: () => resolve(notifierModule), reject});
        } else {
          resolve(notifierModule);
        }
      }),
    acquireStylesheet: () => ({loaded: Promise.resolve(), release: () => {}}),
    checkVersions: () => [],
  });

  finishAuthRun(generation);

  holdBundles = true;

  const router = services.router.create(services.registry);

  await router.navigate(path as '/');

  appState.authenticated = true;
  appState.ready = true;

  target = document.createElement('div');

  document.body.appendChild(target);

  component = mount(App, {target, props: {services}});

  flushSync();
}

function menuLink(): HTMLAnchorElement | null {
  return target.querySelector<HTMLAnchorElement>('a[href="/notifier"]');
}

function openingNotice(): MndwSpinner | null {
  return target.querySelector<MndwSpinner>('mndw-spinner.mndw-page-plugin__notice');
}

function shownText(): string {
  return target.textContent ?? '';
}

async function releaseBundle(name: string): Promise<void> {
  await vi.waitFor(() => expect(bundles.has(name)).toBe(true));

  bundles.get(name)?.resolve();
}

beforeEach(() => {
  appState.locale = 'en';
  appState.pluginLoadRevision = 0;

  globalThis.history.replaceState({}, '', '/');
});

afterEach(async () => {
  await unmount(component);

  services.overlay.closeAll();
  services.registry.clear();

  document.body.innerHTML = '';

  globalThis.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
});

describe('a page plugin that appears while the shell is open', () => {
  it('opens from its menu entry while the bundle still loads, and mounts when it is there', async () => {
    await openShell([]);

    listed = [notifier()];

    services.runtimeEvents.refreshPlugins();

    await vi.waitFor(() => expect(menuLink()).not.toBeNull());

    menuLink()?.click();

    await vi.waitFor(() => expect(services.router.current?.route.pathname).toBe('/notifier'));
    await vi.waitFor(() => expect(openingNotice()).not.toBeNull());

    expect(openingNotice()?.label).toBe('Opening Notifier…');
    expect(shownText()).not.toContain(NOT_SERVED);
    // The failure panel is a div with a Retry button; the sidebar's own warning icon is not part of the page.
    expect(target.querySelector('div.mndw-page-plugin__notice')).toBeNull();

    await releaseBundle('notifier');
    await vi.waitFor(() => expect(shownText()).toContain('Notifier page'));
  });

  it('opens from the menu when the settings page approved it and the list event beat its own read', async () => {
    const pending = notifier({approval: 'pending', enabled: false});

    await openShell([pending], HOST_PATHS.settingsTab.plugins);

    vi.spyOn(services.mgmtClient, 'approvePlugin').mockImplementation(() => {
      listed = [notifier()];

      // The daemon's event reaches the host, and its list read is answered, while the settings page still waits for
      // the answer to its own list read.
      listDelays = [5, 40];

      services.runtimeEvents.refreshPlugins();

      return Promise.resolve(notifier());
    });

    await vi.waitFor(() => expect(target.querySelector('.mndw-installed__review')).not.toBeNull());
    // The decision is made in the approval dialog that the row's own button opens.
    target.querySelector<HTMLElement>('.mndw-installed__review')?.click();
    await vi.waitFor(() => expect(document.querySelector('.mndw-approval__approve')).not.toBeNull());
    document.querySelector<HTMLElement>('.mndw-approval__approve')?.click();

    await vi.waitFor(() => expect(menuLink()).not.toBeNull());

    menuLink()?.click();

    await vi.waitFor(() => expect(services.router.current?.route.pathname).toBe('/notifier'));
    await releaseBundle('notifier');
    await vi.waitFor(() => expect(shownText()).toContain('Notifier page'));

    expect(shownText()).not.toContain(NOT_SERVED);
  });
});

describe('a page plugin that goes away while its page is open', () => {
  it('keeps the address and says the plugin was removed or disabled, and mounts it again when it returns', async () => {
    await openShell([notifier()], '/notifier');

    await vi.waitFor(() => expect(shownText()).toContain('Notifier page'));

    await syncPlugins([]);

    await vi.waitFor(() => expect(shownText()).toContain('This plugin was removed or disabled.'));

    expect(services.router.current?.route.pathname).toBe('/notifier');

    const returned = syncPlugins([notifier({version: '1.0.1'})]);

    await releaseBundle('notifier');
    await returned;
    await vi.waitFor(() => expect(shownText()).toContain('Notifier page'));
  });
});

describe('the hint to reload for a newer plugin build', () => {
  const reloadToasts = (): number => services.toast.toasts.filter((toast) => toast.key === 'plugin-reload').length;

  it('appears in a tab that did not make the update, when an event brings the newer build', async () => {
    await openShell([notifier()], '/notifier');

    await vi.waitFor(() => expect(shownText()).toContain('Notifier page'));

    listed = [notifier({version: '2.0.0'})];

    services.runtimeEvents.refreshPlugins();

    await vi.waitFor(() => expect(reloadToasts()).toBe(1));
  });

  it('is one prompt, not two, in the tab that made the update', async () => {
    await openShell([notifier()], HOST_PATHS.settingsTab.plugins);

    vi.spyOn(services.mgmtClient, 'disablePlugin').mockImplementation(() => {
      listed = [notifier({version: '2.0.0'})];

      // The event reaches the host, and its list read is answered, before the settings page has its own answer.
      listDelays = [5, 40];

      services.runtimeEvents.refreshPlugins();

      return Promise.resolve(notifier());
    });

    await vi.waitFor(() => expect(target.querySelector('.mndw-installed__toggle')).not.toBeNull());
    target.querySelector<HTMLElement>('.mndw-installed__toggle')?.click();

    await vi.waitFor(() => expect(target.querySelector('.mndw-reload')).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(reloadToasts()).toBe(0);
    expect(target.querySelector('.mndw-reload')).not.toBeNull();
  });
});
