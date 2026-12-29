// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {of} from 'rxjs';
import {type HostServices, createHostServices} from './host-services.js';
import {DeviceSharedStorage} from './services/plugin-shared-storage.js';
import {applyPluginListSnapshot} from './runtime/plugin-load-state.svelte.js';
import type {PluginListEntry} from './runtime/plugin-types.js';
import {resetToLogin} from './state/app.svelte.js';

/** A save that is too big for a plugin: the call fails and the host warns about the plugin. */
async function overQuota(services: HostServices, name: string): Promise<void> {
  try {
    await new DeviceSharedStorage(services.sharedStorage, name).set('k', 'x'.repeat(70_000));
  } catch {
    // The test looks at the warning.
  }
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }

  return input instanceof URL ? input.href : input.url;
}

describe('host service composition', () => {
  it('creates an isolated service graph for each app', () => {
    const first = createHostServices();
    const second = createHostServices();

    expect(first.mgmtClient).not.toBe(second.mgmtClient);
    expect(first.palette).not.toBe(second.palette);
    expect(first.locale).not.toBe(second.locale);
    expect(first.registry).not.toBe(second.registry);
    expect(first.catalog).not.toBe(second.catalog);
    expect(first.router).not.toBe(second.router);
    expect(first.opkgClient).not.toBe(second.opkgClient);
    expect(first.serviceClient).not.toBe(second.serviceClient);
    expect(first.selfUpdateClient).not.toBe(second.selfUpdateClient);
    expect(first.persistentRci).not.toBe(second.persistentRci);
    expect(first.telemetryGathering).not.toBe(second.telemetryGathering);
    expect(first.rci).not.toBe(second.rci);
    expect(first.clients).not.toBe(second.clients);
    expect(first.mws).not.toBe(second.mws);
    expect(first.overlay).not.toBe(second.overlay);
    expect(first.theme).not.toBe(second.theme);
    expect(first.tickerPool).not.toBe(second.tickerPool);
    expect(first.pluginStylesheets).not.toBe(second.pluginStylesheets);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('keeps toast creation, replacement, dismissal, timers, mute and teardown inside their graph', () => {
    vi.useFakeTimers();

    try {
      const first = createHostServices();
      const second = createHostServices();

      expect(first.toast).not.toBe(second.toast);

      const firstId = first.toast.info('first', {key: 'shared-key', duration: 1000});
      const secondId = second.toast.error('second', {key: 'shared-key'});

      expect(first.toast.toasts.map((item) => item.message)).toEqual(['first']);
      expect(second.toast.toasts.map((item) => item.message)).toEqual(['second']);

      // A keyed show in one graph replaces only that graph's entry.
      expect(first.toast.info('first again', {key: 'shared-key', duration: 1000})).toBe(firstId);
      expect(second.toast.toasts.map((item) => item.message)).toEqual(['second']);

      // Dismissing by key or id in one graph leaves the other untouched.
      first.toast.dismissKey('shared-key');
      expect(first.toast.toasts).toHaveLength(0);
      expect(second.toast.toasts).toHaveLength(1);

      // The auto-dismiss timer of one graph never fires on the other.
      first.toast.info('timed', {duration: 1000});
      second.toast.info('timed', {duration: 5000});
      vi.advanceTimersByTime(1000);
      expect(first.toast.toasts).toHaveLength(0);
      expect(second.toast.toasts.map((item) => item.message)).toEqual(['second', 'timed']);

      // Mute and teardown stay inside the graph.
      first.toast.setMuted(true);
      expect(first.toast.info('dropped')).toBe(0);
      expect(second.toast.info('kept')).not.toBe(0);

      first.toast.clear();
      second.toast.dismiss(secondId);
      expect(second.toast.toasts.map((item) => item.message)).toEqual(['timed', 'kept']);

      // The first graph's teardown leaves the second graph's timers running.
      vi.advanceTimersByTime(4000);
      expect(second.toast.toasts).toHaveLength(0);

      // A graph's own teardown cancels its pending timers.
      second.toast.info('pending', {duration: 1000});
      second.toast.clear();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps locale and theme changes inside their service graph', async () => {
    const firstStorage = new Map<string, string>();
    const secondStorage = new Map<string, string>();
    // System is the default theme, so the second graph's result comes from prefers-color-scheme: pin it to dark.
    const darkScheme = {matches: true, addEventListener: vi.fn(),
      removeEventListener: vi.fn()} as unknown as MediaQueryList;

    vi.stubGlobal('matchMedia', () => darkScheme);

    try {
      const first = createHostServices({
        storage: {
          getItem: (key) => firstStorage.get(key) ?? null,
          setItem: (key, value) => firstStorage.set(key, value),
        },
      });
      const second = createHostServices({
        storage: {
          getItem: (key) => secondStorage.get(key) ?? null,
          setItem: (key, value) => secondStorage.set(key, value),
        },
      });

      first.locale.initLocale();
      second.locale.initLocale();
      first.theme.initTheme();
      second.theme.initTheme();
      await first.locale.setLocale('ru');
      first.theme.setTheme('light');

      expect(first.locale.getLocale()).toBe('ru');
      expect(second.locale.getLocale()).toBe('en');
      expect(first.theme.getTheme()).toBe('light');
      expect(second.theme.getThemePreference()).toBe('system');
      expect(second.theme.getTheme()).toBe('dark');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('connects injected environment boundaries to one service graph', () => {
    const isolatedDocument = document.implementation.createHTMLDocument('isolated');
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string): string | null => stored.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        stored.set(key, value);
      },
    };
    const fetch = vi.fn<typeof globalThis.fetch>();
    const setUiLocale = vi.fn();
    const services = createHostServices({fetch, document: isolatedDocument, storage, setUiLocale});

    services.locale.initLocale();

    expect(services.palette).toBeDefined();
    expect(services.catalog).toBeDefined();
    expect(services.registry).toBeDefined();
    expect(services.locale.getLocale()).toBe('en');
    expect(isolatedDocument.documentElement.lang).toBe('en');
    expect(setUiLocale).toHaveBeenCalledWith('en');
    expect(storage.getItem('mndw:locale')).toBeNull();
  });

  it('passes the injected document to the MWS poller', async () => {
    vi.useFakeTimers();

    const listeners = new Set<EventListenerOrEventListenerObject>();
    let visibilityState: DocumentVisibilityState = 'visible';
    const injectedDocument = {
      get visibilityState(): DocumentVisibilityState {
        return visibilityState;
      },
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject): void => {
        listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject): void => {
        listeners.delete(listener);
      },
    } as Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
    const services = createHostServices({document: injectedDocument as Document});
    const queue = vi.spyOn(services.rci.driver, 'queue').mockReturnValue(of([]) as never);
    const subscription = services.mws.watch().subscribe();

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(queue).toHaveBeenCalledTimes(1);

      visibilityState = 'hidden';

      for (const listener of listeners) {
        if (typeof listener === 'function') {
          listener(new Event('visibilitychange'));
        } else {
          listener.handleEvent(new Event('visibilitychange'));
        }
      }

      await vi.advanceTimersByTimeAsync(30_000);
      expect(queue).toHaveBeenCalledTimes(1);

      visibilityState = 'visible';

      for (const listener of listeners) {
        if (typeof listener === 'function') {
          listener(new Event('visibilitychange'));
        } else {
          listener.handleEvent(new Event('visibilitychange'));
        }
      }

      await vi.advanceTimersByTimeAsync(0);
      expect(queue).toHaveBeenCalledTimes(2);
    } finally {
      subscription.unsubscribe();
      vi.useRealTimers();
    }
  });

  it('builds management REST clients with the graph fetch implementation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((input) => {
      const url = requestUrl(input);
      const body = url.endsWith('/opkg/list')
        ? {packages: [], metadataUpdatedAt: null}
        : url.endsWith('/service/list')
        ? {services: []}
        : {state: 'idle', version: '1.0.0'};

      return Promise.resolve(
        new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}}),
      );
    });
    const services = createHostServices({fetch});

    await expect(services.opkgClient.list()).resolves.toEqual({packages: [], metadataUpdatedAt: null});
    await expect(services.serviceClient.list()).resolves.toEqual([]);
    await expect(services.selfUpdateClient.status()).resolves.toEqual({state: 'idle', version: '1.0.0'});

    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([input]) => requestUrl(input))).toEqual([
      '/api/mgmt/opkg/list',
      '/api/mgmt/service/list',
      '/api/mgmt/self-update/status',
    ]);
  });
});

describe('shared plugin storage in the service graph', () => {
  it('forgets the data when the app goes back to login', () => {
    const services = createHostServices();
    const reset = vi.spyOn(services.sharedStorage, 'reset');

    resetToLogin(services.toast);

    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('names a plugin in its warnings by the label of the list, or by its name when it is not listed', async () => {
    const services = createHostServices();
    const listed = {
      type: 'widget',
      name: 'network-tools',
      version: '1.0.0',
      label: 'Network Tools',
      entry: 'index.js',
      source: 'upload',
      approval: 'approved',
      enabled: true,
      size: {w: 4, h: 3},
      backend: {routes: {}},
    } as PluginListEntry;

    applyPluginListSnapshot([listed]);

    for (const name of ['network-tools', 'unlisted-tool']) {
      await overQuota(services, name);
    }

    expect(services.toast.toasts.map((toast) => toast.message)).toEqual([
      expect.stringContaining('Network Tools'),
      expect.stringContaining('unlisted-tool'),
    ]);
  });

  it('names a loaded plugin by the label of its manifest', async () => {
    const services = createHostServices();
    const entry = {
      type: 'widget',
      name: 'loaded-tool',
      version: '1.0.0',
      label: 'Loaded Tool',
      entry: 'index.js',
      source: 'upload',
      approval: 'approved',
      enabled: true,
      size: {w: 4, h: 3},
      backend: {routes: {}},
    } as PluginListEntry;

    applyPluginListSnapshot([]);
    services.registry.register({entry, module: {} as never});

    await overQuota(services, 'loaded-tool');

    expect(services.toast.toasts.map((toast) => toast.message)).toEqual([expect.stringContaining('Loaded Tool')]);
  });

  it('names a plugin that is not loaded by its translated name from the list', async () => {
    const services = createHostServices();
    const listed = {
      type: 'widget',
      name: 'off-tool',
      version: '1.0.0',
      label: 'Off Tool',
      entry: 'index.js',
      source: 'upload',
      approval: 'approved',
      enabled: false,
      size: {w: 4, h: 3},
      backend: {routes: {}},
      i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      names: {ru: {label: 'Выключенный'}},
    } as PluginListEntry;

    applyPluginListSnapshot([listed]);

    await services.locale.setLocale('ru');
    await overQuota(services, 'off-tool');

    expect(services.toast.toasts.map((toast) => toast.message)).toEqual([expect.stringContaining('Выключенный')]);
  });
});
