import {type PluginStorage, PluginStorageError, pluginStorageLimits} from '../storage.js';

export interface TestPluginStorageOptions {
  /** Values the storage holds before the test starts. They must pass the same checks as `set`. */
  entries?: Readonly<Record<string, string>>;
  /**
   * `'device'` refuses what the device refuses: a key over 128 bytes, text that is not well-formed, more than 64 KiB
   * or 256 keys. `'none'` accepts everything, as `storage.instance` does in a test. Defaults to `'none'`.
   */
  limits?: 'device' | 'none';
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).length;

// A surrogate that is not half of a pair: JSON and the device cannot store it.
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * An in-memory {@link PluginStorage} for plugin tests. With `limits: 'device'` it counts and refuses like the device:
 * UTF-8 bytes of every key plus every value. A delete, and a value that does not grow the plugin's data, are always
 * accepted. It does not model the space all plugins share, so it never rejects with `DEVICE_FULL` or `UNAVAILABLE`.
 * To test those, pass your own {@link PluginStorage} to `createTestPluginContext`.
 */
export const createTestPluginStorage = (options: TestPluginStorageOptions = {}): PluginStorage => {
  const enforce = options.limits === 'device';
  const values = new Map<string, string>();
  let usedBytes = 0;

  const store = (rawKey: string, rawValue: string): void => {
    const key = String(rawKey);
    const value = String(rawValue);

    if (enforce) {
      if (LONE_SURROGATE.test(key) || LONE_SURROGATE.test(value)) {
        throw new PluginStorageError('INVALID', 'Storage text must be well-formed Unicode.');
      }

      if (byteLength(key) > pluginStorageLimits.keyBytes) {
        throw new PluginStorageError('INVALID', `A storage key can be at most ${pluginStorageLimits.keyBytes} bytes.`);
      }
    }

    const previous = values.get(key);
    const isNewKey = previous === undefined;
    const growth = isNewKey ? byteLength(key) + byteLength(value) : byteLength(value) - byteLength(previous);

    if (enforce && isNewKey && values.size >= pluginStorageLimits.keys) {
      throw new PluginStorageError('QUOTA', `A plugin can store at most ${pluginStorageLimits.keys} keys.`);
    }

    if (enforce && usedBytes + growth > pluginStorageLimits.pluginBytes) {
      throw new PluginStorageError('QUOTA', `A plugin can store at most ${pluginStorageLimits.pluginBytes} bytes.`);
    }

    values.set(key, value);

    usedBytes += growth;
  };

  const remove = (rawKey: string): void => {
    const key = String(rawKey);
    const previous = values.get(key);

    if (previous === undefined) {
      return;
    }

    values.delete(key);

    usedBytes -= byteLength(key) + byteLength(previous);
  };

  // Calls reject, never throw, as the real storage does.
  const settle = <T>(action: () => T): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      try {
        resolve(action());
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  for (const [key, value] of Object.entries(options.entries ?? {})) {
    store(key, value);
  }

  return {
    get: (key): Promise<string | null> => settle(() => values.get(String(key)) ?? null),
    set: (key, value): Promise<void> => settle(() => store(key, value)),
    delete: (key): Promise<void> => settle(() => remove(key)),
    keys: (): Promise<string[]> => settle(() => [...values.keys()]),
  };
};
