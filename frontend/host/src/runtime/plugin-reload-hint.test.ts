// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ToastStore} from '../services/toast/toast.svelte.js';
import {appState} from '../state/app.svelte.js';
import {applyPluginListSnapshot} from './plugin-load-state.svelte.js';
import {
  dismissPluginReloadHint,
  pluginReloadHintText,
  showOlderBuildsHint,
  showPluginReloadHint,
} from './plugin-reload-hint.js';
import type {LoadedPlugin} from './plugin-registry.js';
import type {PluginListEntry} from './plugin-types.js';

describe('plugin reload hint', () => {
  afterEach(() => {
    appState.locale = 'en';

    applyPluginListSnapshot([]);
  });

  it('shows one sticky toast with a reload action and removes it again', () => {
    const toast = new ToastStore();

    showPluginReloadHint(toast, () => ['Clock']);
    showPluginReloadHint(toast, () => ['Clock']);

    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]).toMatchObject({duration: 0, action: {label: expect.any(String)}});

    dismissPluginReloadHint(toast);

    expect(toast.toasts).toHaveLength(0);
  });

  it('reloads the page from the action', () => {
    const reload = vi.fn();
    const toast = new ToastStore();

    vi.stubGlobal('window', {location: {reload}});

    try {
      showPluginReloadHint(toast, () => ['Clock']);
      void toast.toasts[0]?.action?.onAction();

      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('names one plugin, or lists several, in both languages', () => {
    expect(pluginReloadHintText(['Clock'])).toBe('“Clock” was updated. Reload the page to use the new version.');
    expect(pluginReloadHintText(['Clock', 'Maps'])).toBe(
      'Updated plugins: Clock, Maps. Reload the page to use the new versions.',
    );

    appState.locale = 'ru';

    expect(pluginReloadHintText(['Часы'])).toBe(
      'Плагин «Часы» обновлён. Перезагрузите страницу, чтобы использовать новую версию.',
    );
    expect(pluginReloadHintText(['Часы', 'Карты'])).toBe(
      'Обновлены плагины: Часы, Карты. Перезагрузите страницу, чтобы использовать новые версии.',
    );
  });

  it('changes the open toast to the text for several plugins when a second one is updated', () => {
    const toast = new ToastStore();

    showPluginReloadHint(toast, () => ['Clock']);
    showPluginReloadHint(toast, () => ['Clock', 'Maps']);

    expect(toast.toasts).toHaveLength(1);
    expect(toast.toasts[0]?.message).toContain('Updated plugins: Clock, Maps.');
  });

  it('writes the names in the language of the page as it changes', () => {
    const toast = new ToastStore();
    const labels: Record<string, string[]> = {en: ['Clock'], ru: ['Часы']};

    showPluginReloadHint(toast, () => labels[appState.locale] ?? []);

    expect(toast.toasts[0]?.message).toContain('“Clock”');

    appState.locale = 'ru';

    expect(toast.toasts[0]?.message).toContain('«Часы»');
  });

  it('names only the plugins whose loaded build is older, not one that was only enabled or installed', () => {
    // The manifest label and the names per language all differ from the plugin name.
    const titles: Record<string, {en: string; ru: string}> = {
      clock: {en: 'Clock', ru: 'Часы'},
      maps: {en: 'Maps', ru: 'Карты'},
    };
    const entry = (name: string, over: Partial<PluginListEntry> = {}): PluginListEntry => ({
      name,
      type: 'widget',
      version: '1.0.0',
      label: `${name} manifest`,
      i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      names: {en: {label: titles[name]?.en ?? name}, ru: {label: titles[name]?.ru ?? name}},
      entry: 'index.js',
      source: 'user',
      approval: 'approved',
      enabled: true,
      size: {w: 2, h: 2},
      backend: {routes: {}},
      ...over,
    } as PluginListEntry);
    const loaded = new Map<string, LoadedPlugin>(
      ['clock', 'maps', 'off'].map((name) => [name, {entry: entry(name), module: {createInstance: vi.fn()}}]),
    );
    const toast = new ToastStore();

    applyPluginListSnapshot([
      entry('maps', {version: '2.0.0'}),
      entry('off', {enabled: false}),
      entry('fresh'),
      entry('clock', {version: '2.0.0'}),
    ]);
    showOlderBuildsHint(toast, (name) => loaded.get(name), () => appState.locale);

    expect(toast.toasts[0]?.message).toBe('Updated plugins: Maps, Clock. Reload the page to use the new versions.');

    appState.locale = 'ru';

    expect(toast.toasts[0]?.message).toBe(
      'Обновлены плагины: Карты, Часы. Перезагрузите страницу, чтобы использовать новые версии.',
    );
  });
});
