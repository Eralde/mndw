import {
  GRID_LAYOUT_KEY,
  type StoredDashboardLayout,
  isDashboardLayout,
  parseWidgetTileId,
} from './dashboard-layout-identity.js';
import {PLUGIN_STORAGE_PREFIX, STORAGE_PREFIX} from '../constants.js';

export interface RenamedPluginListEntry {
  name: string;
  renamedFrom?: readonly string[];
}

interface StoredInstanceKey {
  instanceId: string;
  valueKey: string;
}

function migrationMarkerKey(oldName: string, newName: string): string {
  return `${STORAGE_PREFIX}:migration:plugin-rename:${oldName}:${newName}`;
}

function storageKeys(storage: Storage): string[] {
  const keys: string[] = [];

  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);

    if (key !== null) {
      keys.push(key);
    }
  }

  return keys;
}

function instanceIdForCounter(pluginName: string, counter: number): string {
  return `${pluginName}:${counter}`;
}

function counterFromInstanceId(pluginName: string, instanceId: string): number | undefined {
  const prefix = `${pluginName}:`;

  if (!instanceId.startsWith(prefix)) {
    return undefined;
  }

  const counter = Number(instanceId.slice(prefix.length));

  return Number.isSafeInteger(counter) && counter > 0 ? counter : undefined;
}

function parseInstanceStorageKey(key: string, pluginName: string): StoredInstanceKey | null {
  const prefix = `${PLUGIN_STORAGE_PREFIX}:${pluginName}:instance:`;

  if (!key.startsWith(prefix)) {
    return null;
  }

  const suffix = key.slice(prefix.length);
  const pagePrefix = `${pluginName}:page:`;

  if (suffix.startsWith(pagePrefix)) {
    return {instanceId: `${pluginName}:page`, valueKey: suffix.slice(pagePrefix.length)};
  }

  const namePrefix = `${pluginName}:`;

  if (!suffix.startsWith(namePrefix)) {
    return null;
  }

  const counterEnd = suffix.indexOf(':', namePrefix.length);

  if (counterEnd < 0) {
    return null;
  }

  const counterText = suffix.slice(namePrefix.length, counterEnd);
  const counter = Number(counterText);

  if (!Number.isSafeInteger(counter) || counter < 1 || String(counter) !== counterText) {
    return null;
  }

  return {
    instanceId: instanceIdForCounter(pluginName, counter),
    valueKey: suffix.slice(counterEnd + 1),
  };
}

function mappedInstanceIds(
  oldName: string,
  newName: string,
  oldInstanceIds: ReadonlySet<string>,
  occupiedNewIds: Set<string>,
  maximumCounter: number,
): Map<string, string> {
  const mapping = new Map<string, string>();
  const sortedOldIds = [...oldInstanceIds].sort((left, right) => {
    const leftCounter = counterFromInstanceId(oldName, left);
    const rightCounter = counterFromInstanceId(oldName, right);

    if (leftCounter !== undefined && rightCounter !== undefined) {
      return leftCounter - rightCounter;
    }

    return left.localeCompare(right);
  });
  let nextCounter = maximumCounter;

  for (const oldInstanceId of sortedOldIds) {
    const oldCounter = counterFromInstanceId(oldName, oldInstanceId);

    if (oldCounter === undefined) {
      const newInstanceId = `${newName}:${oldInstanceId.slice(oldName.length + 1)}`;

      mapping.set(oldInstanceId, newInstanceId);
      occupiedNewIds.add(newInstanceId);

      continue;
    }

    let newInstanceId = instanceIdForCounter(newName, oldCounter);

    if (occupiedNewIds.has(newInstanceId)) {
      do {
        nextCounter += 1;
        newInstanceId = instanceIdForCounter(newName, nextCounter);
      } while (occupiedNewIds.has(newInstanceId));
    } else {
      nextCounter = Math.max(nextCounter, oldCounter);
    }

    mapping.set(oldInstanceId, newInstanceId);
    occupiedNewIds.add(newInstanceId);
  }

  return mapping;
}

function copyMissingStorageValue(storage: Storage, oldKey: string, newKey: string): void {
  if (storage.getItem(newKey) !== null) {
    return;
  }

  const value = storage.getItem(oldKey);

  if (value !== null) {
    storage.setItem(newKey, value);
  }
}

function readStoredDashboardLayout(layoutRaw: string | null): StoredDashboardLayout | null {
  if (layoutRaw === null) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(layoutRaw);

    return isDashboardLayout(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function collectInstanceMigrationPlan(
  keys: readonly string[],
  storedLayout: StoredDashboardLayout | null,
  oldName: string,
  newName: string,
): {mapping: Map<string, string>; maximumCounter: number} {
  const oldInstanceIds = new Set<string>();
  const occupiedNewIds = new Set<string>();
  let maximumCounter = 0;

  for (const key of keys) {
    const oldInstance = parseInstanceStorageKey(key, oldName);
    const newInstance = parseInstanceStorageKey(key, newName);

    if (oldInstance !== null) {
      oldInstanceIds.add(oldInstance.instanceId);

      maximumCounter = Math.max(maximumCounter, counterFromInstanceId(oldName, oldInstance.instanceId) ?? 0);
    }

    if (newInstance !== null) {
      maximumCounter = Math.max(maximumCounter, counterFromInstanceId(newName, newInstance.instanceId) ?? 0);
    }
  }

  if (storedLayout !== null) {
    for (const tile of storedLayout.tiles) {
      if (typeof tile !== 'object' || tile === null || !('id' in tile) || typeof tile.id !== 'string') {
        continue;
      }

      const parsedId = parseWidgetTileId(tile.id);

      if (parsedId?.pluginName === oldName) {
        oldInstanceIds.add(instanceIdForCounter(oldName, parsedId.counter));

        maximumCounter = Math.max(maximumCounter, parsedId.counter);
      }

      if (parsedId?.pluginName === newName) {
        occupiedNewIds.add(instanceIdForCounter(newName, parsedId.counter));

        maximumCounter = Math.max(maximumCounter, parsedId.counter);
      }
    }
  }

  return {
    mapping: mappedInstanceIds(oldName, newName, oldInstanceIds, occupiedNewIds, maximumCounter),
    maximumCounter,
  };
}

function copyRenamedPluginStorage(
  keys: readonly string[],
  storage: Storage,
  oldName: string,
  newName: string,
  instanceMapping: ReadonlyMap<string, string>,
): void {
  const oldSharedPrefix = `${PLUGIN_STORAGE_PREFIX}:${oldName}:shared:`;

  for (const key of keys) {
    const oldInstance = parseInstanceStorageKey(key, oldName);

    if (oldInstance !== null) {
      const newInstanceId = instanceMapping.get(oldInstance.instanceId);

      if (newInstanceId !== undefined) {
        const newKey = `${PLUGIN_STORAGE_PREFIX}:${newName}:instance:${newInstanceId}:${oldInstance.valueKey}`;

        copyMissingStorageValue(storage, key, newKey);
      }

      continue;
    }

    if (key.startsWith(oldSharedPrefix)) {
      const newKey = `${PLUGIN_STORAGE_PREFIX}:${newName}:shared:${key.slice(oldSharedPrefix.length)}`;

      copyMissingStorageValue(storage, key, newKey);
    }
  }
}

function renamedWidgetId(
  id: string,
  oldName: string,
  newName: string,
  instanceMapping: ReadonlyMap<string, string>,
): string {
  const parsedId = parseWidgetTileId(id);

  if (parsedId?.pluginName !== oldName) {
    return id;
  }

  const oldInstanceId = instanceIdForCounter(oldName, parsedId.counter);
  const newInstanceId = instanceMapping.get(oldInstanceId) ?? instanceIdForCounter(newName, parsedId.counter);

  return `widget-${newInstanceId}`;
}

function rewriteStoredTile(
  tile: unknown,
  oldName: string,
  newName: string,
  instanceMapping: ReadonlyMap<string, string>,
): unknown {
  if (typeof tile !== 'object' || tile === null || !('id' in tile) || typeof tile.id !== 'string') {
    return tile;
  }

  const id = renamedWidgetId(tile.id, oldName, newName, instanceMapping);

  if (id === tile.id) {
    return tile;
  }

  const record = tile as Record<string, unknown>;

  return {...record, id};
}

function rewriteStoredLayout(
  layout: StoredDashboardLayout,
  oldName: string,
  newName: string,
  instanceMapping: ReadonlyMap<string, string>,
): StoredDashboardLayout {
  const tiles = layout.tiles.map((tile) => rewriteStoredTile(tile, oldName, newName, instanceMapping));
  const mobileOrder: unknown = Array.isArray(layout.mobileOrder)
    ? layout.mobileOrder.map((id: unknown): unknown => {
      return typeof id === 'string' ? renamedWidgetId(id, oldName, newName, instanceMapping) : id;
    })
    : layout.mobileOrder;

  return {...layout, tiles, mobileOrder};
}

function migrateRenamedPluginCounter(
  storage: Storage,
  oldName: string,
  newName: string,
  instanceMapping: ReadonlyMap<string, string>,
  maximumCounter: number,
): void {
  const oldCounterKey = `${PLUGIN_STORAGE_PREFIX}:${oldName}:counter`;
  const newCounterKey = `${PLUGIN_STORAGE_PREFIX}:${newName}:counter`;
  const oldCounter = Number(storage.getItem(oldCounterKey));
  const newCounter = Number(storage.getItem(newCounterKey));
  const layoutCounter = Math.max(
    0,
    ...[...instanceMapping.values()].map((instanceId) => counterFromInstanceId(newName, instanceId) ?? 0),
  );
  const counter = Math.max(
    Number.isSafeInteger(oldCounter) && oldCounter >= 0 ? oldCounter : 0,
    Number.isSafeInteger(newCounter) && newCounter >= 0 ? newCounter : 0,
    maximumCounter,
    layoutCounter,
  );

  if (counter > 0 && (!Number.isSafeInteger(newCounter) || counter > newCounter)) {
    storage.setItem(newCounterKey, String(counter));
  } else {
    copyMissingStorageValue(storage, oldCounterKey, newCounterKey);
  }
}

function migrateRenamedPluginState(oldName: string, newName: string, storage: Storage): void {
  if (oldName === newName || storage.getItem(migrationMarkerKey(oldName, newName)) !== null) {
    return;
  }

  const keys = storageKeys(storage);
  const layoutRaw = storage.getItem(GRID_LAYOUT_KEY);
  const storedLayout = readStoredDashboardLayout(layoutRaw);
  const plan = collectInstanceMigrationPlan(keys, storedLayout, oldName, newName);

  copyRenamedPluginStorage(keys, storage, oldName, newName, plan.mapping);
  migrateRenamedPluginCounter(storage, oldName, newName, plan.mapping, plan.maximumCounter);

  const rewrittenLayout = storedLayout === null
    ? null
    : rewriteStoredLayout(storedLayout, oldName, newName, plan.mapping);

  if (rewrittenLayout !== null && layoutRaw !== JSON.stringify(rewrittenLayout)) {
    storage.setItem(GRID_LAYOUT_KEY, JSON.stringify(rewrittenLayout));
  }

  storage.setItem(migrationMarkerKey(oldName, newName), 'done');
}

export function migrateRenamedPlugins(entries: readonly RenamedPluginListEntry[], storage: Storage): void {
  for (const entry of entries) {
    for (const oldName of entry.renamedFrom ?? []) {
      try {
        migrateRenamedPluginState(oldName, entry.name, storage);
      } catch (error) {
        console.error(`[mndw] Failed to migrate renamed plugin ${oldName} to ${entry.name}:`, error);
      }
    }
  }
}
