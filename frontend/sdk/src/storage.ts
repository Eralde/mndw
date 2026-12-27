import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

/**
 * Asynchronous key/value storage for plugin data.
 *
 * Every call can reject: a read or a save can fail, so catch the error and decide what the plugin does then. Calls
 * of `storage.shared` reject with a {@link PluginStorageError}; calls of `storage.instance` can reject with the
 * browser's own error when the browser's space is full or its storage is turned off. Store small values, not
 * secrets: other plugins on the page can read them.
 *
 * See `PluginContext.storage` for where each scope lives and who sees its values.
 */
export interface PluginStorage {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

/**
 * Why a storage call was rejected.
 *
 * - `QUOTA`: this plugin's own space is used up (see {@link pluginStorageLimits}).
 * - `DEVICE_FULL`: the space all plugins share, or the disk, is used up.
 * - `INVALID`: the key is longer than the limit, or a key or value is not well-formed text.
 * - `UNAVAILABLE`: there was no answer, the login ended, or the plugin is no longer installed.
 */
export type PluginStorageErrorCode = 'QUOTA' | 'DEVICE_FULL' | 'INVALID' | 'UNAVAILABLE';

/** Rejection of a {@link PluginStorage} call. Check `code` to tell the reasons apart. */
export class PluginStorageError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'PluginStorageError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: PluginStorageErrorCode;

  constructor(code: PluginStorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);

    this.name = 'PluginStorageError';
    this.code = code;
  }
}

/**
 * The limits for one plugin's data in `storage.shared`. Sizes count the UTF-8 bytes of every key plus every value:
 * `new TextEncoder().encode(text).length`. A call that would go over a limit rejects with `QUOTA`, or with
 * `INVALID` for a key that is too long.
 */
export const pluginStorageLimits: Readonly<{
  /** Bytes of all keys and values of one plugin. */
  pluginBytes: number;
  /** Number of keys of one plugin. */
  keys: number;
  /** Bytes of one key. */
  keyBytes: number;
}> = Object.freeze({
  pluginBytes: 65_536,
  keys: 256,
  keyBytes: 128,
});
