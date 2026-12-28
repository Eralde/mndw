import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {compatibilityLevel} from '../../../runtime/plugin-lock.js';
import type {RepositoryCatalog} from '../../../services/repository-schema.js';

export interface PluginCoverageInput {
  /** The running mndw version, as the update check reports it. */
  currentVersion: string;
  /** The version the check found; absent when it found none. */
  targetVersion: string | undefined;
  updateAvailable: boolean;
  /** The installed plugins; null until the list is loaded. */
  installed: readonly Pick<PluginListEntry, 'name' | 'source'>[] | null;
  /** The stored catalog; null when it could not be read. */
  catalog: Pick<RepositoryCatalog, 'result' | 'plugins'> | null;
}

export interface PluginCoverage {
  /** Installed plugins that the catalog lists, with no version for the level of the new mndw. */
  count: number;
  /** The compatibility level of the new mndw. */
  level: string;
}

/** The level a newer mndw moves the device to, or null when the update keeps the level (a patch release). */
export function updateLevelChange(
  currentVersion: string,
  targetVersion: string | undefined,
  updateAvailable: boolean,
): string | null {
  if (!updateAvailable || targetVersion === undefined) {
    return null;
  }

  const current = compatibilityLevel(currentVersion);
  const target = compatibilityLevel(targetVersion);

  return current === null || target === null || current === target ? null : target;
}

/**
 * How many installed plugins have no version for the level of the new mndw in the stored catalog, or null when the
 * panel has nothing to say. A plugin the catalog does not list is not counted: the repository cannot speak for it.
 */
export function pluginsWithoutLevel(input: PluginCoverageInput): PluginCoverage | null {
  const level = updateLevelChange(input.currentVersion, input.targetVersion, input.updateAvailable);
  const {installed, catalog} = input;

  if (level === null || installed === null || catalog === null || catalog.result === 'unsupported-format') {
    return null;
  }

  const listed = new Map(catalog.plugins.map((plugin) => [plugin.name, plugin.levels]));
  let count = 0;

  for (const plugin of installed) {
    const levels = listed.get(plugin.name);

    if (plugin.source !== 'builtin' && levels !== undefined && !levels.includes(level)) {
      count += 1;
    }
  }

  return count === 0 ? null : {count, level};
}
