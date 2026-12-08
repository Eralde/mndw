import {STORAGE_PREFIX} from '../../../constants.js';

/** The user's own expanded/collapsed choice for the plugin upload block. */
export const PLUGIN_UPLOAD_STORAGE_KEY = `${STORAGE_PREFIX}:settings:plugin-upload`;

const OPEN = 'open';
const CLOSED = 'closed';

/**
 * Reads the remembered choice. Expanded unless the stored value is exactly `closed`: no value, any other
 * value, and a storage that throws (private mode) all mean expanded.
 */
export function readPluginUploadOpen(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return (storage ?? globalThis.localStorage).getItem(PLUGIN_UPLOAD_STORAGE_KEY) !== CLOSED;
  } catch {
    return true;
  }
}

/** Persists the user's own choice only; a storage that refuses writes leaves the in-memory state alone. */
export function writePluginUploadOpen(open: boolean, storage?: Pick<Storage, 'setItem'>): void {
  try {
    (storage ?? globalThis.localStorage).setItem(PLUGIN_UPLOAD_STORAGE_KEY, open ? OPEN : CLOSED);
  } catch {
    // Persistence is best-effort.
  }
}
