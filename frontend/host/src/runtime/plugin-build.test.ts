import {afterEach, describe, expect, it} from 'vitest';
import {applyPluginListSnapshot, replacePluginLoadStates} from './plugin-load-state.svelte.js';
import {isLoadedBuildOlder, isOlderBuild, listedPluginLabel, olderBuildNames} from './plugin-build.js';
import type {LoadedPlugin} from './plugin-registry.js';
import type {PluginListEntry} from './plugin-types.js';

function widget(name: string, over: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    name,
    type: 'widget',
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'user',
    approval: 'approved',
    enabled: true,
    size: {w: 2, h: 2},
    backend: {routes: {}},
    ...over,
  } as PluginListEntry;
}

function loadedOf(entry: PluginListEntry): LoadedPlugin {
  return {entry, module: {createInstance: () => ({unmount: () => {}})}};
}

describe('older build rule', () => {
  afterEach(() => {
    replacePluginLoadStates([]);
    applyPluginListSnapshot([]);
  });

  it('calls a loaded bundle older when the installed version or install time differs, and only then', () => {
    const loaded = widget('a', {installedAt: '2026-12-01T00:00:00Z'});

    expect(isOlderBuild(loaded, undefined)).toBe(false);
    expect(isOlderBuild(loaded, {...loaded})).toBe(false);
    expect(isOlderBuild(loaded, {...loaded, version: '1.1.0'})).toBe(true);
    expect(isOlderBuild(loaded, {...loaded, installedAt: '2026-12-02T00:00:00Z'})).toBe(true);
  });

  it('leaves a hot-reloaded developer entry alone: it says nothing about the installed build', () => {
    const loaded = widget('a', {catalogBaseUrl: '/'});

    expect(isOlderBuild(loaded, {...loaded, version: '9.0.0'})).toBe(false);
  });

  it('follows the plugin list for a registered plugin', () => {
    const loaded = loadedOf(widget('a'));

    expect(isLoadedBuildOlder(undefined)).toBe(false);
    expect(isLoadedBuildOlder(loaded)).toBe(false);

    applyPluginListSnapshot([widget('a', {version: '2.0.0'})]);

    expect(isLoadedBuildOlder(loaded)).toBe(true);

    applyPluginListSnapshot([widget('a')]);

    expect(isLoadedBuildOlder(loaded)).toBe(false);
  });

  it('names only the plugins that were updated, in the order of the plugin list', () => {
    const registered = new Map(['a', 'b', 'c', 'd'].map((name) => [name, loadedOf(widget(name))]));

    applyPluginListSnapshot([
      widget('d', {version: '2.0.0'}),
      widget('c', {enabled: false}),
      widget('new-one'),
      widget('b'),
      widget('a', {version: '3.0.0'}),
    ]);

    expect(olderBuildNames((name) => registered.get(name))).toEqual(['d', 'a']);
  });

  it('names a plugin in the language it is asked in, as the plugin list shows it', () => {
    const translated = {
      ...widget('a'),
      label: 'Manifest',
      i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
      names: {en: {label: 'Clock'}, ru: {label: 'Часы'}},
    };

    applyPluginListSnapshot([translated]);

    expect(listedPluginLabel('a', 'en')).toBe('Clock');
    expect(listedPluginLabel('a', 'ru')).toBe('Часы');
    expect(listedPluginLabel('gone', 'ru')).toBe('gone');
  });
});
