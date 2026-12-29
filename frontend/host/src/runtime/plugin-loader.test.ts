// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {PluginContext} from '@mndw/sdk';

const {pristineFetch} = vi.hoisted(() => ({
  pristineFetch: vi.fn<typeof globalThis.fetch>(),
}));

vi.mock('../services/pristine-fetch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/pristine-fetch.js')>(),
  pristineFetch,
}));

import {type LoaderDeps, loadPlugins as loadPluginsWithDeps, retryPluginLoad, syncPlugins} from './plugin-loader.js';
import type {PluginBackendDescriptor, PluginListEntry} from './plugin-types.js';
import type {PluginVersionMismatch} from './plugin-lock.js';
import {clearPluginVersionWarnings, getPluginVersionWarnings} from './plugin-version-warnings.svelte.js';
import {
  getPluginListRevision,
  getPluginLoadListOutcome,
  getPluginLoadState,
  replacePluginLoadStates,
  setPluginLoadListOutcome,
} from './plugin-load-state.svelte.js';
import {appState, beginAuthRun, resetToLogin} from '../state/app.svelte.js';
import {PLUGIN_STORAGE_PREFIX} from '../constants.js';
import {createPluginCatalogService, getPluginManifestPresentation} from '../services/plugin-catalog.service.js';
import {ScopedPluginStorage} from '../services/storage.service.js';
import {ToastStore} from '../services/toast/toast.svelte.js';
import {buildPluginRoutes} from '../router/create-app-router.js';
import {getPagePluginCandidates} from './page-plugin-candidates.js';
import {mountPluginWithContext} from './plugin-lifecycle.js';
import {PluginStylesheets, assetRevision} from './plugin-stylesheets.js';
import {createTestPluginRegistry} from '../testing/plugin-registry.js';
import {PluginRegistry} from './plugin-registry.js';

(window as unknown as {happyDOM: {settings: {disableCSSFileLoading: boolean}}})
  .happyDOM.settings.disableCSSFileLoading = true;

const emptyBackend: PluginBackendDescriptor = {
  routes: {},
};

function widget(name: string, over: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    name,
    type: 'widget',
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: emptyBackend,
    ...over,
  } as PluginListEntry;
}

function page(name: string, route: string, over: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    name,
    type: 'page',
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    route,
    backend: emptyBackend,
    ...over,
  } as PluginListEntry;
}

// Stands in for the host graph's store; every load below announces failures there.
const toast = new ToastStore();
const goodModule = {createInstance: () => ({unmount: () => {}})};
const pluginRegistry = createTestPluginRegistry();

function loadPlugins(deps: Partial<LoaderDeps> = {}): Promise<void> {
  return loadPluginsWithDeps({
    catalogService: deps.catalogService ?? createPluginCatalogService({fetchCatalog: () => Promise.resolve({})}),
    registry: deps.registry ?? pluginRegistry,
    pluginStylesheets: deps.pluginStylesheets ?? new PluginStylesheets(),
    toast,
    ...deps,
  });
}

function emptyStylesheetLease(): {loaded: Promise<void>; release: () => void} {
  return {loaded: Promise.resolve(), release: () => {}};
}

function harness(entries: PluginListEntry[], modules: Record<string, unknown> = {}) {
  const importModule = vi.fn((url: string): Promise<unknown> => Promise.resolve(modules[url] ?? goodModule));
  const acquireStylesheet = vi.fn(() => emptyStylesheetLease());
  const fetchList = vi.fn((): Promise<PluginListEntry[]> => Promise.resolve(entries));
  const checkVersions = vi.fn((): PluginVersionMismatch[] => []);
  const catalogService = createPluginCatalogService({fetchCatalog: () => Promise.resolve({})});

  return {importModule, acquireStylesheet, fetchList, checkVersions, catalogService};
}

function pluginStylesheet(name: string, version: string): HTMLLinkElement | null {
  return [...document.head.querySelectorAll<HTMLLinkElement>('link[data-plugin-style]')]
    .find((link) => link.dataset.pluginStyle === name && link.href.includes(`v=${version}`)) ?? null;
}

async function finishPluginStylesheet(
  name: string,
  version: string,
  event: 'load' | 'error' = 'load',
): Promise<HTMLLinkElement> {
  await vi.waitFor(() => expect(pluginStylesheet(name, version)).not.toBeNull());

  const link = pluginStylesheet(name, version);

  if (link === null) {
    throw new Error(`Stylesheet for ${name}@${version} was not added`);
  }

  link.dispatchEvent(new Event(event));

  return link;
}

async function loadWithDefaultStylesheet(entry: PluginListEntry): Promise<PluginStylesheets> {
  const deps = harness([entry]);
  const pluginStylesheets = new PluginStylesheets();
  const loading = loadPlugins({
    fetchList: deps.fetchList,
    importModule: deps.importModule,
    checkVersions: deps.checkVersions,
    catalogService: deps.catalogService,
    pluginStylesheets,
  });

  await finishPluginStylesheet(entry.name, entry.version);
  await loading;

  return pluginStylesheets;
}

afterEach(() => {
  toast.clear();
  toast.setMuted(false);
  clearPluginVersionWarnings();
  pluginRegistry.clear();
  replacePluginLoadStates([]);
  setPluginLoadListOutcome('pending');

  appState.pluginLoadError = null;

  localStorage.clear();
  document.head.querySelectorAll('link[data-plugin-style]').forEach((link) => link.remove());
  vi.restoreAllMocks();
});

// eslint-disable-next-line max-lines-per-function -- loader behavior cases stay together.
describe('loadPlugins', () => {
  it('builds an asset revision from manifest version and optional install time', () => {
    const installedAt = '2026-09-01T09:30:00Z';

    expect(assetRevision(widget('revisioned'))).toBe('1.0.0');
    expect(assetRevision(widget('revisioned', {installedAt}))).toBe(`1.0.0@${installedAt}`);
  });

  it('starts the move of the old plugin data with the list and does not wait for it', async () => {
    const entries = [widget('a'), widget('b')];
    const fill = vi.fn(() => new Promise<void>(() => {}));
    const h = harness(entries);

    await loadPlugins({...h, sharedStorage: {fill}});

    expect(fill).toHaveBeenCalledTimes(1);
    expect(fill).toHaveBeenCalledWith(entries);
    expect(h.importModule).toHaveBeenCalledTimes(2);
  });

  it('separates asset, stylesheet, and catalog cache identities by install time', async () => {
    const firstInstalledAt = '2026-09-01T09:30:00Z';
    const secondInstalledAt = '2026-09-02T09:30:00Z';
    const catalogRequests: string[] = [];
    const stylesheetRequests: Array<{href: string; revision: string}> = [];
    const catalogService = createPluginCatalogService({fetchCatalog: (url) => {
      catalogRequests.push(url);

      return Promise.resolve({});
    }});
    const entry = widget(
      'revisioned',
      {
        i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}},
      },
    );
    const imports: string[] = [];
    const run = async (installedAt: string): Promise<void> => {
      const current = {...entry, installedAt};

      await loadPlugins({
        fetchList: () => Promise.resolve([current]),
        importModule: (url) => {
          imports.push(url);

          return Promise.resolve(goodModule);
        },
        acquireStylesheet: (href, _name, revision) => {
          stylesheetRequests.push({href, revision});

          return emptyStylesheetLease();
        },
        checkVersions: () => [],
        catalogService,
        getLocale: () => 'en',
      });
    };

    await run(firstInstalledAt);

    const importsBeforeSync = imports.length;

    await expect(syncPlugins([{...entry, installedAt: secondInstalledAt}])).resolves.toBe(true);
    expect(imports).toHaveLength(importsBeforeSync);

    await run(secondInstalledAt);

    const firstRevision = assetRevision({...entry, installedAt: firstInstalledAt});
    const secondRevision = assetRevision({...entry, installedAt: secondInstalledAt});

    expect(imports).toEqual([
      `/user-plugins/revisioned/index.js?v=${encodeURIComponent(firstRevision)}`,
      `/user-plugins/revisioned/index.js?v=${encodeURIComponent(secondRevision)}`,
    ]);
    expect(stylesheetRequests).toEqual([
      {href: `/user-plugins/revisioned/index.css?v=${encodeURIComponent(firstRevision)}`, revision: firstRevision},
      {href: `/user-plugins/revisioned/index.css?v=${encodeURIComponent(secondRevision)}`, revision: secondRevision},
    ]);
    expect(catalogRequests).toEqual([
      `/user-plugins/revisioned/i18n/en.json?v=${encodeURIComponent(firstRevision)}`,
      `/user-plugins/revisioned/i18n/en.json?v=${encodeURIComponent(secondRevision)}`,
    ]);
  });

  it('registers into the injected registry using the injected locale', async () => {
    const registry = createTestPluginRegistry();
    const getLocale = vi.fn(() => 'ru');
    const h = harness([widget(
      'localized',
      {
        i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      },
    )]);

    await loadPlugins({...h, registry, getLocale});

    expect(registry.get('localized')).toBeDefined();
    expect(pluginRegistry.get('localized')).toBeUndefined();
    expect(getLocale).toHaveBeenCalled();
  });

  it('imports and registers enabled plugins from the list', async () => {
    const h = harness([widget('alpha'), page('beta', '/beta')]);

    await loadPlugins(h);

    expect(
      pluginRegistry.getAll().map((p) => p.entry.name)
        .sort(),
    ).toEqual(['alpha', 'beta']);
    expect(h.importModule).toHaveBeenCalledWith('/user-plugins/alpha/index.js?v=1.0.0');
    expect(h.importModule).toHaveBeenCalledWith('/plugins/beta/index.js?v=1.0.0');
  });

  it('moves legacy page storage before importing the page module', async () => {
    const name = 'legacy-page';
    const oldPrefix = `${PLUGIN_STORAGE_PREFIX}:${name}:instance:${name}:1:`;
    const pagePrefix = `${PLUGIN_STORAGE_PREFIX}:${name}:instance:${name}:page:`;
    const entry = page(name, '/legacy-page', {widget: {size: {w: 3, h: 2}}});
    const importModule = vi.fn(() => {
      expect(localStorage.getItem(`${pagePrefix}draft`)).toBe('saved');

      return Promise.resolve(goodModule);
    });

    localStorage.setItem(`${oldPrefix}draft`, 'saved');

    await loadPlugins({
      fetchList: () => Promise.resolve([entry]),
      importModule,
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: () => [],
      catalogService: createPluginCatalogService({fetchCatalog: () => Promise.resolve({})}),
    });

    expect(importModule).toHaveBeenCalledOnce();
    expect(localStorage.getItem(`${oldPrefix}draft`)).toBeNull();
  });

  it('records loaded, failed, blocked, timed out, and non-runnable plugin states', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const entries = [
      widget('loaded'),
      widget('failed'),
      widget('blocked'),
      widget('timeout'),
      widget('disabled', {enabled: false}),
    ];
    const importModule = vi.fn((url: string): Promise<unknown> => {
      if (url.includes('/failed/')) {
        return Promise.reject(new Error('broken import'));
      }

      if (url.includes('/blocked/')) {
        return Promise.reject(new EvalError('blocked eval'));
      }

      if (url.includes('/timeout/')) {
        return new Promise(() => {});
      }

      return Promise.resolve(goodModule);
    });

    try {
      const pending = loadPlugins({
        fetchList: () => Promise.resolve(entries),
        importModule,
        acquireStylesheet: emptyStylesheetLease,
        checkVersions: () => [],
        loadTimeoutMs: 10,
      });

      await vi.advanceTimersByTimeAsync(10);
      await pending;

      expect(getPluginLoadListOutcome()).toBe('ok');
      expect(getPluginLoadState('loaded')).toMatchObject({runnable: true, status: 'loaded', type: 'widget'});
      expect(getPluginLoadState('failed')).toMatchObject({
        runnable: true,
        status: 'failed',
        failureKind: 'error',
        type: 'widget',
      });
      expect(getPluginLoadState('blocked')).toMatchObject({
        runnable: true,
        status: 'failed',
        failureKind: 'blocked',
        type: 'widget',
      });
      expect(getPluginLoadState('timeout')).toMatchObject({
        runnable: true,
        status: 'failed',
        failureKind: 'timeout',
        type: 'widget',
      });
      expect(getPluginLoadState('disabled')).toMatchObject({runnable: false, status: 'not-runnable', type: 'widget'});
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a failed plugin and registers it when the retry succeeds', async () => {
    const h = harness([widget('retry')]);
    let attempts = 0;

    h.importModule.mockImplementation(() => {
      attempts += 1;

      return attempts === 1
        ? Promise.reject(new Error('first import failed'))
        : Promise.resolve(goodModule);
    });

    await loadPlugins(h);
    expect(getPluginLoadState('retry')).toMatchObject({runnable: true, status: 'failed'});

    const retry = retryPluginLoad('retry');

    expect(getPluginLoadState('retry')).toMatchObject({runnable: true, status: 'loading'});
    expect(getPluginLoadState('retry')?.failureKind).toBeUndefined();
    await expect(retry).resolves.toBe(true);

    expect(pluginRegistry.get('retry')).toBeDefined();
    expect(getPluginLoadState('retry')).toMatchObject({runnable: true, status: 'loaded'});
    expect(getPluginLoadState('retry')?.failureKind).toBeUndefined();
  });

  it('keeps a plugin failed when its retry fails', async () => {
    const h = harness([widget('retry')]);

    h.importModule.mockRejectedValue(new Error('broken import'));

    await loadPlugins(h);

    await expect(retryPluginLoad('retry')).resolves.toBe(false);

    expect(getPluginLoadState('retry')).toMatchObject({runnable: true, status: 'failed'});
  });

  it('does not let a retry from an older generation overwrite current status', async () => {
    const h = harness([widget('retry')]);

    h.importModule.mockRejectedValueOnce(new Error('first import failed'));

    await loadPlugins(h);

    let finishRetry: (module: unknown) => void = () => {};

    h.importModule.mockImplementationOnce(() =>
      new Promise((resolve) => {
        finishRetry = resolve;
      })
    );

    const retry = retryPluginLoad('retry');

    await loadPlugins({
      fetchList: () => Promise.resolve([widget('retry')]),
      importModule: () => Promise.resolve(goodModule),
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: () => [],
    });
    finishRetry(goodModule);
    await retry;

    expect(getPluginLoadState('retry')).toMatchObject({runnable: true, status: 'loaded'});
    expect(pluginRegistry.get('retry')).toBeDefined();
  });

  it('loads a per-plugin stylesheet from the plugin dir', async () => {
    const h = harness([widget('alpha')]);

    await loadPlugins(h);

    expect(h.acquireStylesheet).toHaveBeenCalledWith('/user-plugins/alpha/index.css?v=1.0.0', 'alpha', '1.0.0');
  });

  it('requests the stylesheet of a plugin that declares one', async () => {
    const h = harness([widget('alpha', {stylesheet: true})]);

    await loadPlugins(h);

    expect(h.acquireStylesheet).toHaveBeenCalledWith('/user-plugins/alpha/index.css?v=1.0.0', 'alpha', '1.0.0');
  });

  it('does not request a stylesheet for a plugin that has none, and still loads it', async () => {
    const h = harness([widget('plain', {stylesheet: false})]);

    await loadPlugins(h);

    expect(h.acquireStylesheet).not.toHaveBeenCalled();
    expect(h.importModule).toHaveBeenCalledWith('/user-plugins/plain/index.js?v=1.0.0');
    expect(getPluginLoadState('plain')).toMatchObject({runnable: true, status: 'loaded'});
  });

  it('version-qualifies plugin assets so updated bundles bypass browser cache', async () => {
    const h = harness([widget('alpha', {version: '1.2.3'})]);

    await loadPlugins(h);

    expect(h.acquireStylesheet).toHaveBeenCalledWith('/user-plugins/alpha/index.css?v=1.2.3', 'alpha', '1.2.3');
    expect(h.importModule).toHaveBeenCalledWith('/user-plugins/alpha/index.js?v=1.2.3');
  });

  it('keeps a disabled plugin stylesheet until the mounted tile finishes unmounting', async () => {
    const entry = widget('css-disabled');

    const pluginStylesheets = await loadWithDefaultStylesheet(entry);

    const plugin = pluginRegistry.get(entry.name);

    if (plugin === undefined) {
      throw new Error(`Plugin ${entry.name} was not registered`);
    }

    let finishUnmount: () => void = () => {};
    const unmounting = new Promise<void>((resolve) => {
      finishUnmount = resolve;
    });
    const unmount = vi.fn(() => unmounting);
    const updated = {...plugin, module: {createInstance: () => ({unmount})}};
    const container = document.createElement('div');
    const handle = mountPluginWithContext(
      container,
      updated,
      {
        context: {} as PluginContext,
        dispose: (): void => {},
      },
      {pluginStylesheets},
    );

    const syncing = syncPlugins([widget(entry.name, {enabled: false})]);

    expect(pluginStylesheet(entry.name, entry.version)).not.toBeNull();

    handle.dispose();
    expect(unmount).toHaveBeenCalledOnce();
    expect(pluginStylesheet(entry.name, entry.version)).not.toBeNull();

    await syncing;

    expect(pluginStylesheet(entry.name, entry.version)).not.toBeNull();

    finishUnmount();
    await vi.waitFor(() => expect(pluginStylesheet(entry.name, entry.version)).toBeNull());

    expect(pluginStylesheet(entry.name, entry.version)).toBeNull();
  });

  it('replaces an upgraded stylesheet with the new version', async () => {
    const entry = widget('css-upgrade');

    await loadWithDefaultStylesheet(entry);

    const upgraded = widget(entry.name, {version: '2.0.0'});
    const deps = harness([upgraded]);
    const loading = loadPlugins({
      fetchList: deps.fetchList,
      importModule: deps.importModule,
      checkVersions: deps.checkVersions,
      catalogService: deps.catalogService,
    });

    await finishPluginStylesheet(upgraded.name, upgraded.version);
    await loading;

    const links = [...document.head.querySelectorAll<HTMLLinkElement>('link[data-plugin-style]')]
      .filter((link) => link.dataset.pluginStyle === entry.name);

    expect(links).toHaveLength(1);
    expect(links[0]?.href).toContain('index.css?v=2.0.0');
  });

  it('remounting the same plugin version keeps its stylesheet without reloading', async () => {
    const entry = widget('css-remount');

    const pluginStylesheets = await loadWithDefaultStylesheet(entry);

    const existing = pluginStylesheet(entry.name, entry.version);
    const plugin = pluginRegistry.get(entry.name);
    const container = document.createElement('div');
    const context = {} as PluginContext;

    if (plugin === undefined) {
      throw new Error(`Plugin ${entry.name} was not registered`);
    }

    const firstMount = mountPluginWithContext(
      container,
      plugin,
      {
        context,
        dispose: (): void => {},
      },
      {pluginStylesheets},
    );

    firstMount.dispose();

    const secondMount = mountPluginWithContext(
      container,
      plugin,
      {
        context,
        dispose: (): void => {},
      },
      {pluginStylesheets},
    );

    secondMount.dispose();

    const links = [...document.head.querySelectorAll<HTMLLinkElement>('link[data-plugin-style]')]
      .filter((link) => link.dataset.pluginStyle === entry.name);

    expect(links).toHaveLength(1);
    expect(links[0]).toBe(existing);
  });

  it('removes all registered plugin stylesheets when the registry is cleared', async () => {
    const first = widget('css-clear-a');
    const second = widget('css-clear-b');
    const deps = harness([first, second]);
    const loading = loadPlugins({
      fetchList: deps.fetchList,
      importModule: deps.importModule,
      checkVersions: deps.checkVersions,
      catalogService: deps.catalogService,
    });

    await Promise.all([
      finishPluginStylesheet(first.name, first.version),
      finishPluginStylesheet(second.name, second.version),
    ]);
    await loading;

    pluginRegistry.clear();

    expect(document.head.querySelectorAll('link[data-plugin-style]')).toHaveLength(0);
  });

  it('resolves plugin loading when its optional stylesheet is missing', async () => {
    const entry = widget('css-missing');
    const deps = harness([entry]);
    const loading = loadPlugins({
      fetchList: deps.fetchList,
      importModule: deps.importModule,
      checkVersions: deps.checkVersions,
      catalogService: deps.catalogService,
    });

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await finishPluginStylesheet(entry.name, entry.version, 'error');
    await expect(loading).resolves.toBeUndefined();

    expect(pluginRegistry.get(entry.name)).toBeDefined();
  });

  it('releases stylesheet ownership when the plugin module fails to load', async () => {
    const entry = widget('css-import-failure');
    const deps = harness([entry]);
    let rejectImport: (reason?: unknown) => void = () => {};
    let markImportStarted: () => void = () => {};
    const importStarted = new Promise<void>((resolve) => {
      markImportStarted = resolve;
    });
    const loading = loadPlugins({
      fetchList: deps.fetchList,
      importModule: vi.fn(() => {
        markImportStarted();

        return new Promise((_resolve, reject) => {
          rejectImport = reject;
        });
      }),
      checkVersions: deps.checkVersions,
      catalogService: deps.catalogService,
    });

    vi.spyOn(console, 'error').mockImplementation(() => {});
    await importStarted;
    expect(pluginStylesheet(entry.name, entry.version)).not.toBeNull();
    rejectImport(new Error('broken plugin module'));
    await loading;

    expect(pluginStylesheet(entry.name, entry.version)).toBeNull();
  });

  it('keeps the current same-version stylesheet when an older load attempt settles late', async () => {
    const entry = widget('css-stale-attempt');
    let resolveFirstImport: (module: unknown) => void = () => {};
    let markFirstImportStarted: () => void = () => {};
    const firstImportStarted = new Promise<void>((resolve) => {
      markFirstImportStarted = resolve;
    });
    let importCount = 0;
    const firstLoad = loadPlugins({
      fetchList: () => Promise.resolve([entry]),
      importModule: () => {
        importCount += 1;

        if (importCount === 1) {
          markFirstImportStarted();

          return new Promise((resolve) => {
            resolveFirstImport = resolve;
          });
        }

        return Promise.resolve(goodModule);
      },
      checkVersions: () => [],
    });

    await finishPluginStylesheet(entry.name, entry.version);
    await firstImportStarted;

    const secondLoad = loadPlugins({
      fetchList: () => Promise.resolve([entry]),
      importModule: () => Promise.resolve(goodModule),
      checkVersions: () => [],
    });

    await secondLoad;
    expect(pluginRegistry.get(entry.name)).toBeDefined();

    resolveFirstImport(goodModule);
    await firstLoad;

    expect(pluginStylesheet(entry.name, entry.version)).not.toBeNull();
  });

  it('loads enabled catalogs before importing plugins and reuses them after registration', async () => {
    const h = harness([widget(
      'localized',
      {
        label: 'Manifest label',
        description: 'Manifest description',
        i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      },
    )]);
    const events: string[] = [];

    h.importModule.mockImplementation((url) => {
      events.push(`module:${url}`);

      return Promise.resolve(goodModule);
    });

    const catalogService = createPluginCatalogService({fetchCatalog: (url) => {
      events.push(`catalog:${url}`);

      return Promise.resolve({
        'manifest.label': url.includes('ru.json') ? 'Имя' : 'Name',
        'manifest.description': url.includes('ru.json') ? 'Описание' : 'Description',
      });
    }});

    await loadPlugins({...h, catalogService, getLocale: () => 'en'});

    const loaded = pluginRegistry.get('localized');

    expect(loaded?.catalog).toBeDefined();
    expect(loaded?.catalog?.readCurrentState().primaryCatalog).toMatchObject({'manifest.label': 'Name'});
    expect(events[0]).toContain('catalog:');
    expect(events[1]).toContain('module:');
    expect(events.filter((event) => event.startsWith('catalog:'))).toHaveLength(1);

    const loadState = getPluginLoadState('localized');

    expect(loadState).toMatchObject({label: 'Manifest label', description: 'Manifest description'});

    if (loadState === undefined) {
      throw new Error('localized plugin load state should exist');
    }

    expect(getPluginManifestPresentation(loadState, loadState.catalog, 'en')).toEqual({
      label: 'Name',
      description: 'Description',
    });

    const localeGeneration = catalogService.preparePluginCatalogGeneration('ru');

    await localeGeneration.promise;
    catalogService.commitPluginCatalogGeneration(localeGeneration, () => {});

    expect(getPluginManifestPresentation(loadState, loadState.catalog, 'ru')).toEqual({
      label: 'Имя',
      description: 'Описание',
    });
    expect(events.filter((event) => event.startsWith('catalog:'))).toHaveLength(2);
  });

  it('loads catalogs for enabled plugins only, including modules that fail to import', async () => {
    const entries = [
      widget('on', {i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}}}),
      widget('off', {enabled: false, i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}}}),
      widget(
        'pending',
        {approval: 'pending', enabled: false, i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}}},
      ),
      widget('broken', {i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}}}),
    ];
    const catalogRequests: string[] = [];
    const catalogService = createPluginCatalogService({fetchCatalog: (url) => {
      catalogRequests.push(url);

      return Promise.resolve({'manifest.label': 'Translated'});
    }});
    const h = harness(entries);

    h.importModule.mockImplementation((url) =>
      url.includes('/broken/')
        ? Promise.reject(new Error('broken import'))
        : Promise.resolve(goodModule)
    );

    await loadPlugins({...h, catalogService});

    expect(catalogRequests).toHaveLength(2);
    expect(catalogRequests.some((url) => url.includes('/on/'))).toBe(true);
    expect(catalogRequests.some((url) => url.includes('/broken/'))).toBe(true);
    expect(catalogRequests.some((url) => url.includes('/off/'))).toBe(false);
    expect(catalogRequests.some((url) => url.includes('/pending/'))).toBe(false);

    const brokenState = getPluginLoadState('broken');

    if (brokenState === undefined) {
      throw new Error('broken plugin load state should exist');
    }

    expect(brokenState.label).toBe('broken');
    expect(getPluginManifestPresentation(brokenState, brokenState.catalog, 'en').label).toBe('Translated');
  });

  it('gives a plugin enabled after startup its translations, with no catalog request while it is disabled', async () => {
    const entry = widget(
      'later',
      {
        enabled: false,
        i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}},
      },
    );
    const catalogRequests: string[] = [];
    const catalogService = createPluginCatalogService({fetchCatalog: (url) => {
      catalogRequests.push(url);

      return Promise.resolve({'manifest.label': 'Translated'});
    }});

    await loadPlugins({...harness([entry]), catalogService});

    expect(catalogRequests).toEqual([]);

    await syncPlugins([{...entry, enabled: true}]);

    await vi.waitFor(() => {
      expect(getPluginLoadState('later')).toMatchObject({runnable: true, status: 'loaded'});
    });

    expect(catalogRequests).toHaveLength(1);
    expect(pluginRegistry.get('later')?.catalog?.readCurrentState().primaryCatalog)
      .toMatchObject({'manifest.label': 'Translated'});
  });

  it('loads a plugin without a backend only when its approval arrives in a later list, not when it is only pending', async () => {
    // The list marks it enabled as well, so only the approval keeps it from loading.
    const pending = widget('waiting', {approval: 'pending', enabled: true});
    const h = harness([pending]);

    await loadPlugins(h);
    await syncPlugins([pending]);

    expect(h.importModule).not.toHaveBeenCalled();
    expect(pluginRegistry.get('waiting')).toBeUndefined();
    expect(getPluginLoadState('waiting')?.runnable).not.toBe(true);

    await syncPlugins([widget('waiting')]);

    await vi.waitFor(() => {
      expect(getPluginLoadState('waiting')).toMatchObject({runnable: true, status: 'loaded'});
    });

    expect(pluginRegistry.get('waiting')).toBeDefined();
  });

  it('asks for the catalog again when a plugin becomes runnable after its catalog failed', async () => {
    const entry = widget('flaky', {i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}}});
    let online = false;
    const fetchCatalog = vi.fn(() =>
      online ? Promise.resolve({'manifest.label': 'Translated'}) : Promise.reject(new Error('offline'))
    );
    const catalogService = createPluginCatalogService({fetchCatalog});

    await loadPlugins({...harness([entry]), catalogService});

    expect(pluginRegistry.get('flaky')?.catalog?.readCurrentState().fallbackStatus).toBe('key');

    await syncPlugins([{...entry, enabled: false}]);

    expect(fetchCatalog).toHaveBeenCalledTimes(1);

    online = true;

    await syncPlugins([entry]);

    await vi.waitFor(() => {
      expect(getPluginLoadState('flaky')).toMatchObject({runnable: true, status: 'loaded'});
    });

    expect(fetchCatalog).toHaveBeenCalledTimes(2);
    expect(pluginRegistry.get('flaky')?.catalog?.readCurrentState().primaryCatalog)
      .toMatchObject({'manifest.label': 'Translated'});
  });

  it('asks no catalog of a replaced revision at a locale switch', async () => {
    const i18n = {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}};
    const catalogRequests: string[] = [];
    const catalogService = createPluginCatalogService({fetchCatalog: (url) => {
      catalogRequests.push(url);

      return Promise.resolve({'manifest.label': 'Translated'});
    }});
    // The real registry hands its cells to the catalog service, so a locale switch reaches every registered cell.
    const registry = new PluginRegistry({catalog: catalogService});
    const first = widget('updated', {version: '1.0.0', enabled: false, i18n});

    await loadPlugins({...harness([first]), catalogService, registry});
    await syncPlugins([{...first, version: '2.0.0'}]);

    catalogRequests.length = 0;

    const generation = catalogService.preparePluginCatalogGeneration('ru');

    await generation.promise;
    catalogService.commitPluginCatalogGeneration(generation, () => {});

    expect(catalogRequests.filter((url) => url.includes('v=1.0.0'))).toEqual([]);

    await syncPlugins([{...first, version: '2.0.0', enabled: true}]);

    await vi.waitFor(() => {
      expect(getPluginLoadState('updated')).toMatchObject({runnable: true, status: 'loaded'});
    });

    expect(catalogRequests.length).toBeGreaterThan(0);
    expect(catalogRequests.every((url) => url.includes('v=2.0.0'))).toBe(true);
  });

  it('skips disabled and pending entries', async () => {
    const h = harness([
      widget('on'),
      widget('off', {enabled: false}),
      widget('pending', {enabled: false, approval: 'pending'}),
      widget('pending-live', {enabled: true, approval: 'pending'}),
    ]);

    await loadPlugins(h);

    expect(pluginRegistry.getAll().map((p) => p.entry.name)).toEqual(['on']);
    expect(h.importModule).toHaveBeenCalledTimes(1);
  });

  it('does not load a plugin the device cannot run, and drops it when a later list says so', async () => {
    const unavailable = {
      activationBlockers: [{capability: 'mws-controller', reason: 'prerequisite-unavailable',
        prerequisite: 'router-mode'}],
    } as Partial<PluginListEntry>;
    const waiting = {
      activationBlockers: [{capability: 'persistent-rci-session:write', reason: 'not-granted'}],
    } as Partial<PluginListEntry>;
    const h = harness([page('mws', '/mws', unavailable), page('waiting', '/waiting', waiting), widget('on')]);

    await loadPlugins(h);

    expect(
      pluginRegistry.getAll().map((p) => p.entry.name)
        .sort(),
    ).toEqual(['on', 'waiting']);
    expect(getPluginLoadState('mws')).toMatchObject({runnable: false, status: 'not-runnable'});

    await syncPlugins([page('mws', '/mws', unavailable), page('waiting', '/waiting', unavailable), widget('on')]);

    expect(pluginRegistry.getAll().map((p) => p.entry.name)).toEqual(['on']);
    expect(getPluginLoadState('waiting')).toMatchObject({runnable: false, status: 'not-runnable'});

    await syncPlugins([page('mws', '/mws'), page('waiting', '/waiting', unavailable), widget('on')]);

    expect(
      pluginRegistry.getAll().map((p) => p.entry.name)
        .sort(),
    ).toEqual(['mws', 'on']);

    const routes = buildPluginRoutes(pluginRegistry);

    expect(Object.keys(routes.routes)).toContain('/mws');
    expect(routes.pageTable.pluginNameOf('/mws')).toBe('mws');
  });

  it('dedupes duplicate names and page routes', async () => {
    const h = harness([
      widget('dup'),
      widget('dup'),
      page('p1', '/same'),
      page('p2', '/same'),
    ]);

    await loadPlugins(h);

    const names = pluginRegistry.getAll().map((p) => p.entry.name)
      .sort();

    expect(names).toEqual(['dup', 'p1']);
    expect(getPluginLoadState('p2')).toMatchObject({runnable: false, status: 'not-runnable'});

    const {routes, pageTable} = buildPluginRoutes(pluginRegistry);

    expect(Object.keys(routes)).toEqual(['/same', '/same/*child']);
    expect(pageTable.pluginNameOf('/same')).toBe('p1');
  });

  it('dismisses the failure toast when the owning auth run logs out', async () => {
    const h = harness([widget('failure')]);

    h.importModule.mockRejectedValue(new Error('broken import'));

    await loadPlugins(h);

    expect(toast.toasts[0]).toMatchObject({key: 'plugin-load', variant: 'error'});

    resetToLogin(toast);

    expect(toast.toasts).toHaveLength(0);
  });

  it('dismisses an in-flight retry on logout and preserves the next auth run toast', async () => {
    const oldHarness = harness([widget('old-failure')]);

    oldHarness.importModule.mockRejectedValueOnce(new Error('broken import'));

    await loadPlugins(oldHarness);

    let finishRetry: (module: unknown) => void = () => {};

    oldHarness.importModule.mockImplementationOnce(() =>
      new Promise((resolve) => {
        finishRetry = resolve;
      })
    );

    const retry = retryPluginLoad('old-failure');

    expect(toast.toasts[0]?.action?.busy).toBe(true);

    resetToLogin(toast);

    expect(toast.toasts).toHaveLength(0);

    beginAuthRun(toast);

    const newHarness = harness([widget('new-failure')]);

    newHarness.importModule.mockRejectedValue(new Error('new broken import'));
    await loadPlugins(newHarness);

    expect(toast.toasts[0]).toMatchObject({
      key: 'plugin-load',
      variant: 'error',
      message: 'Plugins failed to load: new-failure',
    });

    finishRetry(goodModule);
    await retry;

    expect(toast.toasts[0]?.message).toBe('Plugins failed to load: new-failure');
  });

  it('skips a module missing createInstance but keeps the others', async () => {
    const h = harness(
      [widget('good'), widget('bad')],
      {
        '/user-plugins/bad/index.js?v=1.0.0': {notCreateInstance: true},
      },
    );

    await loadPlugins(h);

    expect(pluginRegistry.getAll().map((p) => p.entry.name)).toEqual(['good']);
  });

  it('skips a plugin whose import never settles but loads the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const h = harness([widget('good'), widget('stuck')]);
    const importModule = vi.fn((url: string): Promise<unknown> => {
      return url.startsWith('/user-plugins/stuck/') ? new Promise(() => {}) : Promise.resolve(goodModule);
    });

    await loadPlugins({...h, importModule, loadTimeoutMs: 20});

    expect(pluginRegistry.getAll().map((p) => p.entry.name)).toEqual(['good']);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('"stuck" did not load within 20 ms'));
  });

  it('skips a plugin whose stylesheet never settles', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const h = harness([widget('good'), widget('stuck')]);
    const acquireStylesheet = vi.fn((_href: string, name: string) => ({
      loaded: name === 'stuck' ? new Promise<void>(() => {}) : Promise.resolve(),
      release: () => {},
    }));

    await loadPlugins({...h, acquireStylesheet, loadTimeoutMs: 20});

    expect(pluginRegistry.getAll().map((p) => p.entry.name)).toEqual(['good']);
  });

  it('does not register a plugin that finishes loading after its timeout', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    let finishImport: (module: unknown) => void = () => {};
    const h = harness([widget('late')]);
    const importModule = vi.fn((): Promise<unknown> =>
      new Promise((resolve) => {
        finishImport = resolve;
      })
    );

    await loadPlugins({...h, importModule, loadTimeoutMs: 20});
    finishImport(goodModule);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(pluginRegistry.get('late')).toBeUndefined();
    expect(h.checkVersions).not.toHaveBeenCalled();
  });

  it('sets pluginLoadError when the list fetch fails', async () => {
    const fetchList = vi.fn((): Promise<PluginListEntry[]> => Promise.reject(new Error('network down')));

    await loadPlugins({fetchList, importModule: vi.fn()});

    expect(appState.pluginLoadError).toBe('list');
    expect(getPluginLoadListOutcome()).toBe('failed');
    expect(pluginRegistry.getAll()).toHaveLength(0);
    expect(toast.toasts).toHaveLength(0);
  });

  it('loads a successful management snapshot after startup list failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const h = harness([]);

    h.fetchList.mockRejectedValueOnce(new Error('network down'));
    await loadPlugins(h);

    expect(getPluginLoadListOutcome()).toBe('failed');
    expect(appState.pluginLoadError).toBe('list');

    await syncPlugins([widget('recovered')]);

    expect(pluginRegistry.get('recovered')).toBeDefined();
    expect(getPluginLoadState('recovered')).toMatchObject({runnable: true, status: 'loaded'});
    expect(getPluginLoadListOutcome()).toBe('ok');
    expect(appState.pluginLoadError).toBeNull();
  });

  it('fails the list load after 15 seconds when fetchList never settles', async () => {
    vi.useFakeTimers();

    const fetchList = vi.fn((): Promise<PluginListEntry[]> => new Promise(() => {}));

    try {
      const pending = loadPlugins({fetchList, importModule: vi.fn()});

      await vi.advanceTimersByTimeAsync(14_999);
      expect(appState.pluginLoadError).toBeNull();

      await vi.advanceTimersByTimeAsync(1);
      expect(appState.pluginLoadError).toBe('list');
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a late result from an older load run', async () => {
    const registry = createTestPluginRegistry();
    let finishFirst: (entries: PluginListEntry[]) => void = () => {};
    const first = loadPlugins({
      fetchList: () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
      registry,
      importModule: vi.fn(() => Promise.resolve(goodModule)),
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: () => [],
    });

    await loadPlugins({
      fetchList: () => Promise.resolve([widget('current')]),
      registry,
      importModule: vi.fn(() => Promise.resolve(goodModule)),
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: () => [],
    });

    finishFirst([widget('stale')]);
    await first;

    expect(registry.get('current')).toBeDefined();
    expect(registry.get('stale')).toBeUndefined();
    expect(appState.pluginLoadError).toBeNull();
  });

  it('fails closed when the default list fetch receives a malformed payload', async () => {
    pristineFetch.mockResolvedValue(new Response(JSON.stringify({plugins: [{}]}), {status: 200}));

    await loadPlugins({importModule: vi.fn()});

    expect(pristineFetch).toHaveBeenCalledWith(
      '/api/mgmt/list',
      {signal: expect.any(AbortSignal)},
    );
    expect(appState.pluginLoadError).toBe('list');
    expect(pluginRegistry.getAll()).toHaveLength(0);
  });
});

const registerTranslatedPageSyncTest = (): void => {
  it('keeps a translated page name after reconciling the plugin list', async () => {
    const registry = createTestPluginRegistry();
    const entry = page(
      'localized-page',
      '/localized',
      {
        label: 'Manifest page',
        i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      },
    );
    const catalogService = createPluginCatalogService({
      fetchCatalog: (url) =>
        Promise.resolve({
          'manifest.label': url.includes('ru.json') ? 'Локализованная страница' : 'Localized page',
        }),
    });

    await loadPlugins({
      fetchList: () => Promise.resolve([entry]),
      importModule: () => Promise.resolve(goodModule),
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: () => [],
      catalogService,
      registry,
      getLocale: () => 'ru',
    });

    await syncPlugins([entry]);

    expect(getPagePluginCandidates(registry).map(({label}) => label)).toEqual(['Локализованная страница']);
  });
};

describe('syncPlugins', () => {
  registerTranslatedPageSyncTest();

  it('increments the successful plugin-list revision on startup and every sync', async () => {
    const revision = getPluginListRevision();

    await loadPlugins(harness([widget('first')]));

    expect(getPluginListRevision()).toBe(revision + 1);

    await syncPlugins([widget('first'), widget('second')]);

    expect(getPluginListRevision()).toBe(revision + 2);

    await syncPlugins([widget('first', {enabled: false}), widget('second')]);

    expect(getPluginListRevision()).toBe(revision + 3);
  });

  it('removes disabled plugins and loads newly enabled plugins without resetting the loader', async () => {
    const h = harness([widget('existing')]);

    await loadPlugins(h);

    const oldPlugin = pluginRegistry.get('existing');
    const synced = syncPlugins([widget('existing', {enabled: false}), widget('newly-enabled')]);

    await expect(synced).resolves.toBe(false);

    expect(pluginRegistry.get('existing')).toBeUndefined();
    expect(pluginRegistry.get('newly-enabled')).toBeDefined();
    expect(getPluginLoadState('existing')).toMatchObject({runnable: false, status: 'not-runnable'});
    expect(h.importModule).toHaveBeenCalledTimes(2);
    expect(oldPlugin).toBeDefined();
  });

  it('skips a plugin that takes a page route another one has, and still builds the routes of later plugins', async () => {
    await loadPlugins(harness([page('first', '/same')]));
    await syncPlugins([page('first', '/same'), page('second', '/same'), page('third', '/third')]);

    expect(getPluginLoadState('second')).toMatchObject({runnable: false, status: 'not-runnable'});
    expect(pluginRegistry.get('second')).toBeUndefined();
    expect(Object.keys(buildPluginRoutes(pluginRegistry).routes)).toEqual(
      ['/same', '/same/*child', '/third', '/third/*child'],
    );
  });

  it('keeps a loaded module when list reports a newer version and requests reload', async () => {
    const h = harness([widget('versioned')]);

    await loadPlugins(h);

    const oldPlugin = pluginRegistry.get('versioned');
    const importsBeforeSync = h.importModule.mock.calls.length;

    await expect(syncPlugins([widget('versioned', {version: '2.0.0'})])).resolves.toBe(true);

    expect(pluginRegistry.get('versioned')).toBe(oldPlugin);
    expect(getPluginLoadState('versioned')).toMatchObject({runnable: true, status: 'loaded'});
    expect(h.importModule).toHaveBeenCalledTimes(importsBeforeSync);
  });
});

describe('syncPlugins after startup list failure', () => {
  it('moves legacy page storage before importing the synced page', async () => {
    const name = 'sync-legacy-page';
    const oldKey = `${PLUGIN_STORAGE_PREFIX}:${name}:instance:${name}:1:draft`;
    const pageKey = `${PLUGIN_STORAGE_PREFIX}:${name}:instance:${name}:page:draft`;
    const entry = page(name, '/sync-legacy-page', {widget: {size: {w: 3, h: 2}}});
    const importModule = vi.fn(() => {
      const migrated = localStorage.getItem(pageKey) === 'saved' && localStorage.getItem(oldKey) === null;

      return Promise.resolve(migrated ? goodModule : {});
    });

    vi.spyOn(console, 'error').mockImplementation(() => {});

    localStorage.setItem(oldKey, 'saved');

    await loadPlugins({
      fetchList: () => Promise.reject(new Error('initial list unavailable')),
      importModule,
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: () => [],
      catalogService: createPluginCatalogService({fetchCatalog: () => Promise.resolve({})}),
    });

    await expect(syncPlugins([entry])).resolves.toBe(false);

    expect(importModule).toHaveBeenCalledOnce();
    expect(localStorage.getItem(pageKey)).toBe('saved');
    expect(localStorage.getItem(oldKey)).toBeNull();
    expect(pluginRegistry.get(name)).toBeDefined();
  });
});

describe('syncPlugins storage invalidation', () => {
  it('invalidates a removed plugin before an old context saves from unmount', async () => {
    const name = 'cross-tab-removed-plugin';
    const h = harness([widget(name)]);
    const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:${name}:shared:`;
    const staleStorage = new ScopedPluginStorage(storagePrefix, name);
    const unmount = async (): Promise<void> => staleStorage.set('state', 'restored');

    await loadPlugins(h);
    await staleStorage.set('state', 'saved');
    expect(localStorage.getItem(`${storagePrefix}state`)).toBe('saved');

    localStorage.removeItem(`${storagePrefix}state`);
    await syncPlugins([]);
    await unmount();

    expect(localStorage.getItem(`${storagePrefix}state`)).toBeNull();
  });

  it('keeps an unmount save when a plugin is only disabled', async () => {
    const name = 'disabled-plugin-storage';
    const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:${name}:shared:`;
    const staleStorage = new ScopedPluginStorage(storagePrefix, name);

    await loadPlugins(harness([widget(name)]));
    await syncPlugins([widget(name, {enabled: false})]);
    await staleStorage.set('state', 'saved');

    expect(localStorage.getItem(`${storagePrefix}state`)).toBe('saved');
    localStorage.removeItem(`${storagePrefix}state`);
  });
});

describe('loadPlugins version checks', () => {
  it('runs the version check with each plugin dir and stores mismatches for Settings', async () => {
    const calls: Array<{name: string; dir: string}> = [];

    await loadPlugins({
      fetchList: () =>
        Promise.resolve([
          widget('a', {source: 'builtin'}),
          widget('b'),
        ]),
      importModule: () => Promise.resolve({createInstance: () => ({unmount() {}})}),
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: (entry, dir) => {
        calls.push({name: entry.name, dir});

        return entry.name === 'a' ? [{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}] : [];
      },
    });

    expect(calls).toContainEqual({name: 'a', dir: '/plugins/a'});
    expect(calls).toContainEqual({name: 'b', dir: '/user-plugins/b'});
    await vi.waitFor(() => {
      expect(getPluginVersionWarnings('a')).toEqual([{name: 'rxjs', pluginLevel: '6', hostLevel: '7'}]);
    });
    await vi.waitFor(() => {
      expect(getPluginVersionWarnings('b')).toEqual([]);
    });
  });

  it('a failing version check never aborts other plugins', async () => {
    await loadPlugins({
      fetchList: () =>
        Promise.resolve([
          widget('a', {source: 'builtin'}),
          widget('b', {source: 'builtin'}),
        ]),
      importModule: () => Promise.resolve({createInstance: () => ({unmount() {}})}),
      acquireStylesheet: emptyStylesheetLease,
      checkVersions: (entry) => {
        if (entry.name === 'a') {
          return Promise.reject(new Error('boom'));
        }

        return Promise.resolve([]);
      },
    });

    expect(pluginRegistry.get('a')).toBeDefined();
    expect(pluginRegistry.get('b')).toBeDefined();
  });
});
