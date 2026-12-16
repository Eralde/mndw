// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {PLUGIN_STORAGE_PREFIX} from '../constants.js';
import {ScopedPluginStorage, clearPluginStorage} from './storage.service.js';

afterEach(() => {
  localStorage.clear();
});

describe('plugin storage removal', () => {
  it('clears only the target plugin shared and instance scopes', () => {
    localStorage.setItem(`${PLUGIN_STORAGE_PREFIX}:foo:shared:settings`, 'remove');
    localStorage.setItem(`${PLUGIN_STORAGE_PREFIX}:foo:instance:foo:1:settings`, 'remove');
    localStorage.setItem(`${PLUGIN_STORAGE_PREFIX}:foo:instance:foo:2:settings`, 'remove');
    localStorage.setItem(`${PLUGIN_STORAGE_PREFIX}:foo-bar:shared:settings`, 'keep');
    localStorage.setItem(`${PLUGIN_STORAGE_PREFIX}:other:instance:other:1:settings`, 'keep');

    clearPluginStorage('foo');

    expect(localStorage.getItem(`${PLUGIN_STORAGE_PREFIX}:foo:shared:settings`)).toBeNull();
    expect(localStorage.getItem(`${PLUGIN_STORAGE_PREFIX}:foo:instance:foo:1:settings`)).toBeNull();
    expect(localStorage.getItem(`${PLUGIN_STORAGE_PREFIX}:foo:instance:foo:2:settings`)).toBeNull();
    expect(localStorage.getItem(`${PLUGIN_STORAGE_PREFIX}:foo-bar:shared:settings`)).toBe('keep');
    expect(localStorage.getItem(`${PLUGIN_STORAGE_PREFIX}:other:instance:other:1:settings`)).toBe('keep');
  });

  it('blocks stale shared and instance writers after removal while allowing a new context', async () => {
    const sharedPrefix = `${PLUGIN_STORAGE_PREFIX}:writer:shared:`;
    const instancePrefix = `${PLUGIN_STORAGE_PREFIX}:writer:instance:writer:1:`;
    const staleShared = new ScopedPluginStorage(sharedPrefix, 'writer');
    const staleInstance = new ScopedPluginStorage(instancePrefix, 'writer');

    await staleShared.set('before', 'remove');
    await staleInstance.set('before', 'remove');
    clearPluginStorage('writer');

    await staleShared.set('after', 'blocked');
    await staleInstance.set('after', 'blocked');

    expect(localStorage.getItem(`${sharedPrefix}before`)).toBeNull();
    expect(localStorage.getItem(`${sharedPrefix}after`)).toBeNull();
    expect(localStorage.getItem(`${instancePrefix}before`)).toBeNull();
    expect(localStorage.getItem(`${instancePrefix}after`)).toBeNull();

    const currentShared = new ScopedPluginStorage(sharedPrefix, 'writer');
    const currentInstance = new ScopedPluginStorage(instancePrefix, 'writer');

    await currentShared.set('after', 'allowed');
    await currentInstance.set('after', 'allowed');

    expect(localStorage.getItem(`${sharedPrefix}after`)).toBe('allowed');
    expect(localStorage.getItem(`${instancePrefix}after`)).toBe('allowed');
  });

  it.skipIf(typeof BroadcastChannel === 'undefined')('announces invalidation to other browser tabs', async () => {
    const channel = new BroadcastChannel('mndw:plugin-storage');
    const received = new Promise<unknown>((resolve) => {
      channel.addEventListener('message', (event: MessageEvent<unknown>) => resolve(event.data), {once: true});
    });

    clearPluginStorage('broadcast-target');

    const message = await received;

    channel.close();

    expect(message).toEqual({type: 'invalidate', pluginName: 'broadcast-target'});
  });
});
