import {describe, expect, it} from 'vitest';
import {PluginStorageError, pluginStorageLimits} from '../storage.js';
import {createTestPluginStorage} from './storage.js';

const codeOf = async (call: Promise<unknown>): Promise<string> => {
  const error: unknown = await call.then(() => undefined, (rejection: unknown) => rejection);

  expect(error).toBeInstanceOf(PluginStorageError);

  return (error as PluginStorageError).code;
};

describe('createTestPluginStorage with device limits', () => {
  it('stores, reads, lists and deletes like a key/value store', async () => {
    const storage = createTestPluginStorage({limits: 'device', entries: {a: '1'}});

    await storage.set('b', '2');
    await storage.delete('a');
    await storage.delete('missing');

    expect(await storage.get('b')).toBe('2');
    expect(await storage.get('a')).toBeNull();
    expect(await storage.keys()).toEqual(['b']);
  });

  it('counts the UTF-8 bytes of keys plus values against 64 KiB', async () => {
    const storage = createTestPluginStorage({limits: 'device'});
    const halfLimit = pluginStorageLimits.pluginBytes / 2;

    // Two-byte letters: the character count would fit, the byte count does not.
    expect(await codeOf(storage.set('k', 'é'.repeat(halfLimit)))).toBe('QUOTA');

    // One byte for the key, the rest for the value: exactly 64 KiB.
    await storage.set('k', `${'é'.repeat(halfLimit - 1)}a`);

    expect(await codeOf(storage.set('x', ''))).toBe('QUOTA');
  });

  it('refuses a 257th key, even an empty one', async () => {
    const storage = createTestPluginStorage({limits: 'device'});

    for (let index = 0; index < pluginStorageLimits.keys; index++) {
      await storage.set(`key-${index}`, '');
    }

    expect(await codeOf(storage.set('one-more', ''))).toBe('QUOTA');
    expect(await storage.keys()).toHaveLength(pluginStorageLimits.keys);
  });
});

describe('createTestPluginStorage with device limits: more rules', () => {
  it('refuses a key over 128 bytes and accepts one of exactly 128, the empty key too', async () => {
    const storage = createTestPluginStorage({limits: 'device'});

    expect(await codeOf(storage.set('é'.repeat(pluginStorageLimits.keyBytes / 2 + 1), 'v'))).toBe('INVALID');

    await storage.set('é'.repeat(pluginStorageLimits.keyBytes / 2), 'v');
    await storage.set('', 'empty');

    expect(await storage.get('')).toBe('empty');
  });

  it('refuses text that is not well-formed and keeps what was stored', async () => {
    const storage = createTestPluginStorage({limits: 'device', entries: {k: 'old'}});

    expect(await codeOf(storage.set('k', 'broken \ud800'))).toBe('INVALID');
    expect(await codeOf(storage.set('\udc00', 'v'))).toBe('INVALID');

    await storage.set('pair', '😀');

    expect(await storage.get('k')).toBe('old');
    expect(await storage.get('pair')).toBe('😀');
  });

  it('always accepts a delete and a value that does not grow the data, even at the limit', async () => {
    const storage = createTestPluginStorage({limits: 'device'});
    const full = 'a'.repeat(pluginStorageLimits.pluginBytes - 1);

    await storage.set('k', full);

    expect(await codeOf(storage.set('k', `${full}a`))).toBe('QUOTA');

    await storage.set('k', full);
    await storage.set('k', 'b'.repeat(full.length));
    await storage.set('k', 'short');
    await storage.set('other', 'fits again');
    await storage.delete('k');

    expect(await storage.keys()).toEqual(['other']);
  });

  it('checks the entries it starts with', () => {
    expect(() => createTestPluginStorage({limits: 'device', entries: {k: 'a'.repeat(pluginStorageLimits.pluginBytes)}}))
      .toThrow(PluginStorageError);
  });
});

describe('createTestPluginStorage without limits', () => {
  it('accepts long keys, many keys, large values and broken text', async () => {
    const storage = createTestPluginStorage();

    await storage.set('k'.repeat(500), 'a'.repeat(200_000));
    await storage.set('broken', '\ud800');

    for (let index = 0; index < 300; index++) {
      await storage.set(`key-${index}`, '');
    }

    expect(await storage.keys()).toHaveLength(302);
  });
});
