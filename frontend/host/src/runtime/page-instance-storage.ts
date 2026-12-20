import {PLUGIN_STORAGE_PREFIX} from '../constants.js';
import type {PluginListEntry} from './plugin-types.js';

function keysWithPrefix(storage: Storage, prefix: string): string[] {
  const keys: string[] = [];

  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);

    if (key?.startsWith(prefix)) {
      keys.push(key);
    }
  }

  return keys;
}

function migratePage(name: string, storage: Storage): void {
  const sourcePrefix = `${PLUGIN_STORAGE_PREFIX}:${name}:instance:${name}:1:`;
  const targetPrefix = `${PLUGIN_STORAGE_PREFIX}:${name}:instance:${name}:page:`;
  const counterKey = `${PLUGIN_STORAGE_PREFIX}:${name}:counter`;

  if (storage.getItem(counterKey) !== null || keysWithPrefix(storage, targetPrefix).length > 0) {
    return;
  }

  const sourceKeys = keysWithPrefix(storage, sourcePrefix);

  if (sourceKeys.length === 0) {
    return;
  }

  const copiedKeys: string[] = [];

  try {
    for (const sourceKey of sourceKeys) {
      const value = storage.getItem(sourceKey);

      if (value !== null) {
        const targetKey = `${targetPrefix}${sourceKey.slice(sourcePrefix.length)}`;

        storage.setItem(targetKey, value);
        copiedKeys.push(targetKey);
      }
    }
  } catch (error) {
    for (const copiedKey of copiedKeys) {
      try {
        storage.removeItem(copiedKey);
      } catch (rollbackError) {
        console.error(`[mndw] Failed to roll back page storage migration for "${name}":`, rollbackError);
      }
    }

    throw error;
  }

  for (const sourceKey of sourceKeys) {
    storage.removeItem(sourceKey);
  }
}

export function migratePageInstanceStorage(entries: readonly PluginListEntry[], storage?: Storage): void {
  for (const entry of entries) {
    if (entry.type !== 'page') {
      continue;
    }

    try {
      migratePage(entry.name, storage ?? globalThis.localStorage);
    } catch (error) {
      console.error(`[mndw] Failed to migrate page storage for "${entry.name}":`, error);
    }
  }
}
