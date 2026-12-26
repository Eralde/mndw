import type {RciQuery} from '@rci-tools/core';

// The host keeps its own query lists instead of importing `@rci-tools/interfaces`, so the package never loads in the
// host bundle. A test compares these lists with the package's recipe.

export type SnapshotKey = 'show' | 'sc' | 'ipoe' | 'ipvc';

export interface SnapshotQueryItem {
  readonly key: SnapshotKey;
  readonly path: string;
  readonly data?: Readonly<Record<string, string>>;
}

export const LAST_CHANGE_QUERY: RciQuery = {path: 'show.last-change'};
export const SAVE_CONFIGURATION_QUERY: RciQuery = {path: 'system.configuration.save'};
export const SYSTEM_MODE_QUERY: RciQuery = {path: 'show.system.mode'};

// Without `details` the device leaves out the per-layer block that entity status needs: every status is UNKNOWN.
export const LIVE_SNAPSHOT_QUERIES: readonly SnapshotQueryItem[] = [
  {key: 'show', path: 'show.interface', data: {details: 'yes'}},
];

export const CONFIG_SNAPSHOT_QUERIES: readonly SnapshotQueryItem[] = [
  {key: 'sc', path: 'show.sc.interface'},
  {key: 'ipoe', path: 'show.sc.interface.ipoe'},
];

export const DSL_CONFIG_SNAPSHOT_QUERIES: readonly SnapshotQueryItem[] = [
  {key: 'ipvc', path: 'show.sc.interface.ipvc'},
];

const ROUTER_MODE = 'router';

const MODE_BOUND_KEYS: readonly SnapshotKey[] = ['ipoe', 'ipvc'];

const DSL_COMPONENTS: readonly string[] = ['dsl', 'usbdsl'];

/** The package's rule: the device has the `dsl` or the `usbdsl` component, names compared ignoring case. */
export function isDslDevice(components: readonly string[]): boolean {
  return components.some((component) => DSL_COMPONENTS.includes(component.toLowerCase()));
}

export function configSnapshotQueries(dsl: boolean): readonly SnapshotQueryItem[] {
  return dsl ? [...CONFIG_SNAPSHOT_QUERIES, ...DSL_CONFIG_SNAPSHOT_QUERIES] : CONFIG_SNAPSHOT_QUERIES;
}

/** The device answers `ipoe` and `ipvc` only in router mode; in any other mode it has no such interfaces. */
export function isRouterMode(mode: string): boolean {
  return mode === ROUTER_MODE;
}

/** The configuration queries to send in this mode: `ipoe` and `ipvc` only in router mode. */
export function configSnapshotQueriesFor(dsl: boolean, mode: string): readonly SnapshotQueryItem[] {
  const items = configSnapshotQueries(dsl);

  return isRouterMode(mode) ? items : items.filter(({key}) => !MODE_BOUND_KEYS.includes(key));
}
