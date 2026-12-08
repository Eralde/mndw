// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';

import {PLUGIN_UPLOAD_STORAGE_KEY, readPluginUploadOpen, writePluginUploadOpen} from './plugin-upload-state.js';

type ReadStorage = Pick<Storage, 'getItem'>;
type WriteStorage = Pick<Storage, 'setItem'>;

function readStorage(value: string | null): ReadStorage {
  return {getItem: () => value};
}

describe('plugin upload open state', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('keeps the state under the settings key', () => {
    expect(PLUGIN_UPLOAD_STORAGE_KEY).toBe('mndw:settings:plugin-upload');
  });

  it('reads a stored closed as collapsed', () => {
    expect(readPluginUploadOpen(readStorage('closed'))).toBe(false);
  });

  it('reads everything else, including a missing value, as open', () => {
    for (const value of ['open', 'garbage', '', null]) {
      expect(readPluginUploadOpen(readStorage(value))).toBe(true);
    }
  });

  it('writes open and closed as the two stored values', () => {
    const setItem = vi.fn();
    const storage: WriteStorage = {setItem};

    writePluginUploadOpen(true, storage);
    writePluginUploadOpen(false, storage);

    expect(setItem.mock.calls).toEqual([
      [PLUGIN_UPLOAD_STORAGE_KEY, 'open'],
      [PLUGIN_UPLOAD_STORAGE_KEY, 'closed'],
    ]);
  });

  it('falls back to open when reading throws', () => {
    const storage: ReadStorage = {
      getItem: () => {
        throw new Error('access denied');
      },
    };

    expect(readPluginUploadOpen(storage)).toBe(true);
  });

  it('ignores a storage that refuses writes', () => {
    const storage: WriteStorage = {
      setItem: () => {
        throw new Error('quota exceeded');
      },
    };

    expect(() => writePluginUploadOpen(false, storage)).not.toThrow();
  });

  it('defaults to the host localStorage', () => {
    localStorage.removeItem(PLUGIN_UPLOAD_STORAGE_KEY);

    expect(readPluginUploadOpen()).toBe(true);

    writePluginUploadOpen(false);

    expect(localStorage.getItem(PLUGIN_UPLOAD_STORAGE_KEY)).toBe('closed');
  });
});
