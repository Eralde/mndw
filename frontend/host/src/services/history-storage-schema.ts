import {isRecord} from './json.js';

/** The sizes the page offers for the history limit, in megabytes (1 MB = 1,048,576 bytes, as the device counts). */
export const HISTORY_LIMIT_SIZES_MB: readonly number[] = [4, 8, 16, 32, 64, 128, 256];
export const BYTES_PER_MB = 1024 * 1024;

export interface HistoryPluginUsage {
  pluginId: string;
  /** What the plugin recorded, also after it was removed with its history kept. */
  usedBytes: number;
}

export interface HistoryStorageStatus {
  limitBytes: number;
  usedBytes: number;
  /** The store failed and is being opened again. */
  down: boolean;
  /** Nothing is left to delete, so new records are refused. */
  full: boolean;
  plugins: HistoryPluginUsage[];
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

const decodePluginUsage = (value: unknown): HistoryPluginUsage | undefined => {
  if (!isRecord(value) || typeof value.pluginId !== 'string' || value.pluginId === '' || !isCount(value.usedBytes)) {
    return undefined;
  }

  return {pluginId: value.pluginId, usedBytes: value.usedBytes};
};

export const decodeHistoryStorageStatus = (body: unknown): HistoryStorageStatus | undefined => {
  if (
    !isRecord(body) || !isCount(body.limitBytes) || !isCount(body.usedBytes) || typeof body.down !== 'boolean'
    || typeof body.full !== 'boolean' || !Array.isArray(body.plugins)
  ) {
    return undefined;
  }

  const plugins: HistoryPluginUsage[] = [];

  for (const item of body.plugins) {
    const usage = decodePluginUsage(item);

    if (usage === undefined) {
      return undefined;
    }

    plugins.push(usage);
  }

  return {limitBytes: body.limitBytes, usedBytes: body.usedBytes, down: body.down, full: body.full, plugins};
};
