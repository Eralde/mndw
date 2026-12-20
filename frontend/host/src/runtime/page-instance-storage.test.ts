// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {PageListEntry} from './plugin-types.js';
import {migratePageInstanceStorage} from './page-instance-storage.js';
import {PLUGIN_STORAGE_PREFIX} from '../constants.js';

const pageEntry: PageListEntry = {
  name: 'legacy-page',
  type: 'page',
  version: '1.0.0',
  label: 'Legacy Page',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  route: '/legacy-page',
  backend: {routes: {}},
};

function instancePrefix(instanceId: string): string {
  return `${PLUGIN_STORAGE_PREFIX}:${pageEntry.name}:instance:${instanceId}:`;
}

function counterKey(): string {
  return `${PLUGIN_STORAGE_PREFIX}:${pageEntry.name}:counter`;
}

function storageThatRejectsWrites(error: Error): Storage {
  return {
    get length(): number {
      return localStorage.length;
    },
    key: (index: number): string | null => localStorage.key(index),
    getItem: (key: string): string | null => localStorage.getItem(key),
    clear: (): void => localStorage.clear(),
    setItem: (): void => {
      throw error;
    },
    removeItem: (key: string): void => localStorage.removeItem(key),
  } as Storage;
}

describe('page instance storage migration', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('moves legacy page keys to the page instance once', () => {
    const oldPrefix = instancePrefix(`${pageEntry.name}:1`);
    const pagePrefix = instancePrefix(`${pageEntry.name}:page`);

    localStorage.setItem(`${oldPrefix}draft`, 'saved');

    const setItem = vi.spyOn(localStorage, 'setItem');

    migratePageInstanceStorage([pageEntry]);

    expect(localStorage.getItem(`${oldPrefix}draft`)).toBeNull();
    expect(localStorage.getItem(`${pagePrefix}draft`)).toBe('saved');
    expect(setItem).toHaveBeenCalledOnce();

    migratePageInstanceStorage([pageEntry]);

    expect(setItem).toHaveBeenCalledOnce();
    expect(localStorage.getItem(`${pagePrefix}draft`)).toBe('saved');
  });

  it('leaves legacy keys alone when a widget counter exists', () => {
    const oldKey = `${instancePrefix(`${pageEntry.name}:1`)}draft`;

    localStorage.setItem(oldKey, 'saved');

    localStorage.setItem(counterKey(), '1');

    migratePageInstanceStorage([pageEntry]);

    expect(localStorage.getItem(oldKey)).toBe('saved');
    expect(localStorage.getItem(`${instancePrefix(`${pageEntry.name}:page`)}draft`)).toBeNull();
  });

  it('leaves legacy keys alone when page instance data already exists', () => {
    const oldKey = `${instancePrefix(`${pageEntry.name}:1`)}draft`;
    const pageKey = `${instancePrefix(`${pageEntry.name}:page`)}new-draft`;

    localStorage.setItem(oldKey, 'saved');

    localStorage.setItem(pageKey, 'new');

    migratePageInstanceStorage([pageEntry]);

    expect(localStorage.getItem(oldKey)).toBe('saved');
    expect(localStorage.getItem(pageKey)).toBe('new');
    expect(localStorage.getItem(`${instancePrefix(`${pageEntry.name}:page`)}draft`)).toBeNull();
  });

  it('logs a failed write and keeps the original keys', () => {
    const oldKey = `${instancePrefix(`${pageEntry.name}:1`)}draft`;
    const error = new Error('storage is full');
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const storage = storageThatRejectsWrites(error);

    localStorage.setItem(oldKey, 'saved');

    expect(() => migratePageInstanceStorage([pageEntry], storage)).not.toThrow();
    expect(localStorage.getItem(oldKey)).toBe('saved');
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('Failed to migrate page storage'), error);
  });
});
