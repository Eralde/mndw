import {getPluginListPresentation} from '../services/plugin-catalog.service.js';
import {getPluginListSnapshot} from './plugin-load-state.svelte.js';
import type {LoadedPlugin} from './plugin-registry.js';
import {assetRevision} from './plugin-stylesheets.js';
import type {PluginListEntry} from './plugin-types.js';

/**
 * Whether the bundle a tab has loaded is not the build the device has installed now. `syncPlugins` keeps the loaded
 * bundle until a reload and only updates the list, so the two differ after an update. A developer session's entry
 * (it has a `catalogBaseUrl`) is replaced by hot reloads and says nothing about the installed build.
 */
export function isOlderBuild(loaded: PluginListEntry, listed: PluginListEntry | undefined): boolean {
  return listed !== undefined
    && loaded.catalogBaseUrl === undefined
    && assetRevision(loaded) !== assetRevision(listed);
}

function listedEntry(name: string): PluginListEntry | undefined {
  return getPluginListSnapshot()?.find((entry) => entry.name === name);
}

/** Reactive: follows the plugin list and the registry. */
export function isLoadedBuildOlder(loaded: LoadedPlugin | undefined): boolean {
  return loaded !== undefined && isOlderBuild(loaded.entry, listedEntry(loaded.entry.name));
}

/** The plugins whose loaded build is older than the installed one, in the order of the plugin list. */
export function olderBuildNames(getLoaded: (name: string) => LoadedPlugin | undefined): string[] {
  const names: string[] = [];

  for (const listed of getPluginListSnapshot() ?? []) {
    const loaded = getLoaded(listed.name);

    if (loaded !== undefined && isOlderBuild(loaded.entry, listed)) {
      names.push(listed.name);
    }
  }

  return names;
}

/** A plugin's name in `locale`, as the plugin list shows it; the name itself once the list does not carry it. */
export function listedPluginLabel(name: string, locale: string): string {
  const listed = listedEntry(name);

  return listed === undefined ? name : getPluginListPresentation(listed, locale).label;
}
