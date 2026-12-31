// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

const mobileState = vi.hoisted(() => ({
  matches: false,
  addEventListener: vi.fn(),
  removeEventListener: vi.fn(),
}));

vi.mock('./breakpoint.js', () => ({mobileMediaQuery: vi.fn(() => mobileState)}));

const transport = vi.hoisted(() => ({fetch: undefined as typeof fetch | undefined}));

vi.mock('../services/pristine-fetch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/pristine-fetch.js')>(),
  pristineFetch: (...args: Parameters<typeof fetch>) => transport.fetch?.(...args),
}));

import type {LoadedPage, PluginRegistry} from '../runtime/plugin-registry.js';
import {loadPlugins, syncPlugins} from '../runtime/plugin-loader.js';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import {PluginStylesheets} from '../runtime/plugin-stylesheets.js';
import {createPluginCatalogService} from '../services/plugin-catalog.service.js';
import {ToastStore} from '../services/toast/toast.svelte.js';
import {createTestPluginRegistry} from '../testing/plugin-registry.js';
import {pluginIcons} from '../runtime/plugin-icons.js';
import {replacePluginLoadStates} from '../runtime/plugin-load-state.svelte.js';
import {appState} from '../state/app.svelte.js';
import {createHostServicesContext} from '../host-services-context.js';
import {createTestLocaleController} from '../testing/test-locale.js';
import Sidebar from './Sidebar.svelte';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>';
const {services} = createTestLocaleController();
const getPages = vi.fn<() => LoadedPage[]>(() => []);
const registry = {getPages} as unknown as PluginRegistry;

const page = (name: string, patch: {icon?: string; version?: string} = {}): LoadedPage => ({
  entry: {
    name,
    version: patch.version ?? '1.0.0',
    label: name,
    entry: 'index.js',
    ...(patch.icon === undefined ? {} : {icon: patch.icon}),
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: {routes: {}},
    type: 'page',
    route: `/${name}`,
  },
  module: {createInstance: vi.fn()},
});

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));

  flushSync();
};

describe('Sidebar icons', () => {
  const fetchMock = vi.fn<(url: string) => Promise<Response>>();
  let target: HTMLElement;
  let component: ReturnType<typeof mount>;
  const draw = async (using: PluginRegistry = registry): Promise<void> => {
    vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(null);

    services.menu.clear();

    await services.menu.load();

    component = mount(Sidebar, {target, context: createHostServicesContext({...services, registry: using})});

    flushSync();
  };
  const link = (label: string): HTMLAnchorElement | undefined => {
    return [...target.querySelectorAll<HTMLAnchorElement>('.mndw-sidebar__link')]
      .find((anchor) => anchor.textContent?.trim().startsWith(label));
  };

  beforeEach(() => {
    target = document.createElement('div');

    document.body.append(target);
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(new Response(SVG)));

    transport.fetch = fetchMock as unknown as typeof fetch;

    mobileState.matches = false;

    appState.authenticated = true;
    appState.mobileSidebarOpen = false;
    appState.desktopSidebarCollapsed = false;

    replacePluginLoadStates([]);
  });

  afterEach(() => {
    void unmount(component);

    pluginIcons.clear();
    services.menu.clear();
    target.remove();

    transport.fetch = undefined;

    vi.restoreAllMocks();

    appState.authenticated = false;
    appState.mobileSidebarOpen = false;
  });

  it('gives each row one icon beside its text, and the link keeps its name', async () => {
    getPages.mockReturnValue([page('alpha', {icon: 'assets/icon.svg'}), page('beta')]);

    await draw();
    await settle();

    const glyphs = (label: string): (string | null | undefined)[] => {
      return [...(link(label)?.querySelectorAll('.item-icon mndw-icon') ?? [])].map((icon) =>
        icon.getAttribute('name')
      );
    };

    expect(glyphs('Dashboard')).toEqual(['layout-dashboard']);
    expect(glyphs('Entware')).toEqual(['package']);
    expect(glyphs('Settings')).toEqual(['settings']);
    expect(glyphs('beta')).toEqual([]);
    expect(
      link('alpha')?.querySelector('.item-icon')
        ?.getAttribute('style'),
    ).toContain('data:image/svg+xml;base64,');

    const betaSlot = link('beta')?.querySelector('.item-icon');

    expect(betaSlot).not.toBeNull();
    expect(betaSlot?.hasAttribute('style')).toBe(false);
    expect(link('alpha')?.textContent?.trim()).toBe('alpha');
    expect(target.querySelectorAll('.mndw-sidebar__link .item-icon')).toHaveLength(5);
  });

  it('asks for no file while the drawer of a phone is closed, and once when it opens', async () => {
    mobileState.matches = true;

    getPages.mockReturnValue([page('alpha', {icon: 'assets/icon.svg'})]);

    await draw();
    await settle();

    expect(fetchMock).not.toHaveBeenCalled();

    appState.mobileSidebarOpen = true;

    await settle();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks for the new icon after a real update, before any reload', async () => {
    const entry = (version: string, icon: string): PluginListEntry => ({...page('alpha', {icon, version}).entry});
    const loaded = createTestPluginRegistry();

    await loadPlugins({
      catalogService: createPluginCatalogService({fetchCatalog: () => Promise.resolve({})}),
      registry: loaded,
      pluginStylesheets: new PluginStylesheets(),
      toast: new ToastStore(),
      fetchList: () => Promise.resolve([entry('1.0.0', 'assets/old.svg')]),
      importModule: () => Promise.resolve({createInstance: () => ({unmount: () => {}})}),
      acquireStylesheet: () => ({loaded: Promise.resolve(), release: () => {}}),
      checkVersions: () => [],
      getLocale: () => 'en',
    });

    await draw(loaded);
    await settle();

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/plugins/alpha/assets/old.svg?v=1.0.0']);

    // The update changes the list; the loaded plugin stays in the registry until the page is reloaded.
    await expect(syncPlugins([entry('2.0.0', 'assets/new.svg')])).resolves.toBe(true);
    await settle();

    expect(loaded.get('alpha')?.entry.version).toBe('1.0.0');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/plugins/alpha/assets/old.svg?v=1.0.0',
      '/plugins/alpha/assets/new.svg?v=2.0.0',
    ]);
  });
});
