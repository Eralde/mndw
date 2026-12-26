// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PluginListEntry} from './plugin-types.js';
import {appState} from '../state/app.svelte.js';
import {createPluginCatalogService} from '../services/plugin-catalog.service.js';
import {ToastStore} from '../services/toast/toast.svelte.js';
import {replacePluginLoadStates, setPluginLoadCatalog, setPluginLoadState} from './plugin-load-state.svelte.js';
import {
  dismissPluginLoadFailureToast,
  resetPluginLoadFailureToast,
  syncPluginLoadFailureToast,
} from './plugin-load-toast.svelte.js';

const toast = new ToastStore();
let previousLocale: string;

function plugin(name: string, label: string): PluginListEntry {
  return {
    name,
    type: 'widget',
    version: '1.0.0',
    label,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: {routes: {}},
  } as PluginListEntry;
}

function failedPlugins(): void {
  replacePluginLoadStates([plugin('zeta', 'Zulu'), plugin('alpha', 'Alpha')]);
  setPluginLoadState('zeta', 'failed', 'error');
  setPluginLoadState('alpha', 'failed', 'timeout');
}

beforeEach(() => {
  previousLocale = appState.locale;
  appState.locale = 'en';
});

afterEach(() => {
  resetPluginLoadFailureToast(toast);
  toast.clear();
  replacePluginLoadStates([]);

  appState.locale = previousLocale;

  vi.restoreAllMocks();
});

describe('plugin load failure toast', () => {
  it('shows one toast with labels sorted by display label', () => {
    failedPlugins();

    syncPluginLoadFailureToast(toast, vi.fn(() => Promise.resolve(false)), () => true);
    syncPluginLoadFailureToast(toast, vi.fn(() => Promise.resolve(false)), () => true);

    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]).toMatchObject({
      key: 'plugin-load',
      variant: 'error',
      message: 'Plugins failed to load: Alpha, Zulu',
      action: {label: 'Retry'},
    });
  });

  it('retries every failed plugin and replaces the failure toast with success', async () => {
    failedPlugins();

    const retryResolves = new Map<string, (loaded: boolean) => void>();
    const retry = vi.fn((name: string) => {
      setPluginLoadState(name, 'loading');

      return new Promise<boolean>((resolve) => retryResolves.set(name, resolve));
    });

    syncPluginLoadFailureToast(toast, retry, () => true);

    const failureToast = toast.toasts[0];
    const retrying = failureToast?.action?.onAction();

    expect(toast.toasts[0]?.action?.busy).toBe(true);

    for (const name of ['alpha', 'zeta']) {
      setPluginLoadState(name, 'loaded');
      retryResolves.get(name)?.(true);
    }

    await retrying;

    expect(retry.mock.calls.map(([name]) => name).sort()).toEqual(['alpha', 'zeta']);
    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]).toMatchObject({
      key: 'plugin-load',
      variant: 'success',
      message: 'Plugins loaded',
    });
  });
});

describe('plugin load failure toast updates', () => {
  it('updates the failure toast with names that remain after partial success', async () => {
    failedPlugins();

    const retry = vi.fn((name: string) => {
      if (name === 'alpha') {
        setPluginLoadState(name, 'loaded');
      }

      return Promise.resolve(name === 'alpha');
    });

    syncPluginLoadFailureToast(toast, retry, () => true);

    await toast.toasts[0]?.action?.onAction();

    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]).toMatchObject({
      key: 'plugin-load',
      variant: 'error',
      message: 'Plugins failed to load: Zulu',
    });
  });

  it('does not show a toast for a stale generation', () => {
    failedPlugins();

    syncPluginLoadFailureToast(toast, vi.fn(() => Promise.resolve(false)), () => false);

    expect(toast.toasts).toHaveLength(0);
  });

  it('does not let an older auth run dismiss the current toast', () => {
    const olderOwner = resetPluginLoadFailureToast(toast);
    const currentOwner = resetPluginLoadFailureToast(toast);

    failedPlugins();
    syncPluginLoadFailureToast(toast, vi.fn(() => Promise.resolve(false)), () => true);

    dismissPluginLoadFailureToast(toast, olderOwner);

    expect(toast.toasts[0]?.message).toBe('Plugins failed to load: Alpha, Zulu');

    dismissPluginLoadFailureToast(toast, currentOwner);

    expect(toast.toasts).toHaveLength(0);
  });
});

describe('plugin load failure toast locale changes', () => {
  it('shows current-locale failure text and retry label after a catalog generation commits', async () => {
    const catalogService = createPluginCatalogService({
      fetchCatalog: (url) =>
        Promise.resolve({
          'manifest.label': url.includes('/ru.json') ? 'Погода' : 'Weather',
        }),
    });
    const cell = catalogService.createPluginCatalogCell(
      {
        name: 'weather',
        revision: '1.0.0',
        baseUrl: '/plugins/weather',
        defaultLocale: 'en',
        locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
      },
      'en',
    );

    await catalogService.loadInitialPluginCatalog(cell, 'en');

    appState.locale = 'en';

    replacePluginLoadStates([plugin('weather', 'Weather')]);
    setPluginLoadCatalog('weather', cell);
    setPluginLoadState('weather', 'failed', 'error');
    syncPluginLoadFailureToast(toast, vi.fn(() => Promise.resolve(false)), () => true);

    expect(toast.toasts[0]?.message).toBe('Plugins failed to load: Weather');
    expect(toast.toasts[0]?.action?.label).toBe('Retry');

    const generation = catalogService.preparePluginCatalogGeneration('ru');

    await generation.promise;
    catalogService.commitPluginCatalogGeneration(
      generation,
      () => {
        appState.locale = 'ru';
      },
    );

    expect(toast.toasts[0]?.message).toBe('Не удалось загрузить плагины: Погода');
    expect(toast.toasts[0]?.action?.label).toBe('Повторить');
  });
});
