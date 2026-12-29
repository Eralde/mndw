import {isNonEmptyString, isRecord} from './json.js';

export interface PluginStorageSnapshot {
  /** Names the file the entries came from; empty when the plugin has none yet. */
  id: string;
  entries: Map<string, string>;
}

export interface PluginStorageReject {
  key: string;
  reason: string;
}

export interface PluginStoragePatchResult {
  id: string;
  rejected: PluginStorageReject[];
}

export interface PluginStorageImportResult {
  imported: string[];
  skipped: Array<{name: string; reason: string}>;
}

export type PluginStorageOperation = {key: string; value: string} | {key: string; delete: true};

/** Plugins and their entries as the import request sends them; a map keeps a key such as `__proto__` as data. */
export type PluginStorageImport = ReadonlyMap<string, ReadonlyMap<string, string>>;

export const pluginStorageImportBody = (plugins: PluginStorageImport): {plugins: Record<string, unknown>} => {
  return {
    plugins: Object.fromEntries([...plugins].map(([name, entries]) => [name, Object.fromEntries(entries)])),
  };
};

const isString = (value: unknown): value is string => typeof value === 'string';

const listOf = (value: unknown): unknown[] | undefined => Array.isArray(value) ? (value as unknown[]) : undefined;

/** Reads a record into a map; undefined unless every value is a string. */
const stringMap = (value: unknown): Map<string, string> | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }

  const result = new Map<string, string>();

  for (const [key, item] of Object.entries(value)) {
    if (!isString(item)) {
      return undefined;
    }

    result.set(key, item);
  }

  return result;
};

export const decodePluginStorageStatus = (body: unknown): {filled: boolean} | undefined => {
  return isRecord(body) && typeof body.filled === 'boolean' ? {filled: body.filled} : undefined;
};

export const decodePluginStorageSnapshot = (body: unknown): PluginStorageSnapshot | undefined => {
  if (!isRecord(body) || !isString(body.id)) {
    return undefined;
  }

  const entries = stringMap(body.entries);

  return entries === undefined ? undefined : {id: body.id, entries};
};

export const decodePluginStoragePatchResult = (body: unknown): PluginStoragePatchResult | undefined => {
  const items = isRecord(body) ? listOf(body.rejected) : undefined;

  if (!isRecord(body) || !isString(body.id) || items === undefined) {
    return undefined;
  }

  const rejected: PluginStorageReject[] = [];

  for (const item of items) {
    if (!isRecord(item) || !isString(item.key) || !isNonEmptyString(item.reason)) {
      return undefined;
    }

    rejected.push({key: item.key, reason: item.reason});
  }

  return {id: body.id, rejected};
};

export const decodePluginStorageImportResult = (body: unknown): PluginStorageImportResult | undefined => {
  const imported = isRecord(body) ? listOf(body.imported) : undefined;
  const items = isRecord(body) ? listOf(body.skipped) : undefined;

  if (imported === undefined || items === undefined || !imported.every(isNonEmptyString)) {
    return undefined;
  }

  const skipped: PluginStorageImportResult['skipped'] = [];

  for (const item of items) {
    if (!isRecord(item) || !isNonEmptyString(item.name) || !isNonEmptyString(item.reason)) {
      return undefined;
    }

    skipped.push({name: item.name, reason: item.reason});
  }

  return {imported: [...imported], skipped};
};
