import type {PluginStorage} from '@mndw/sdk';
import {PLUGIN_STORAGE_PREFIX} from '../constants.js';

const instanceStorageRevisions = new Map<string, symbol>();
const pluginStorageRevisions = new Map<string, symbol>();
const PLUGIN_STORAGE_CHANNEL_NAME = 'mndw:plugin-storage';

function pluginStoragePrefix(pluginName: string): string {
  return `${PLUGIN_STORAGE_PREFIX}:${pluginName}:`;
}

function currentPluginRevision(pluginName: string): symbol {
  const existing = pluginStorageRevisions.get(pluginName);

  if (existing !== undefined) {
    return existing;
  }

  const revision = Symbol();

  pluginStorageRevisions.set(pluginName, revision);

  return revision;
}

const invalidationListeners = new Set<(pluginName: string) => void>();

/** Calls `listener` whenever a plugin's browser storage is invalidated here or in another tab. */
export function onPluginStorageInvalidated(listener: (pluginName: string) => void): () => void {
  invalidationListeners.add(listener);

  return () => {
    invalidationListeners.delete(listener);
  };
}

/** The current generation of a plugin's storage; a handle made earlier is stale once it differs. */
export function getPluginStorageRevision(pluginName: string): symbol {
  return currentPluginRevision(pluginName);
}

export function invalidatePluginStorage(pluginName: string): void {
  pluginStorageRevisions.set(pluginName, Symbol());

  for (const listener of invalidationListeners) {
    listener(pluginName);
  }
}

function createPluginStorageChannel(): BroadcastChannel | undefined {
  if (typeof BroadcastChannel === 'undefined') {
    return undefined;
  }

  try {
    const channel = new BroadcastChannel(PLUGIN_STORAGE_CHANNEL_NAME);

    channel.addEventListener(
      'message',
      (event: MessageEvent<unknown>) => {
        const message = event.data as {type?: unknown; pluginName?: unknown} | null;

        if (message?.type === 'invalidate' && typeof message.pluginName === 'string') {
          invalidatePluginStorage(message.pluginName);
        }
      },
    );
    (channel as BroadcastChannel & {unref?: () => void}).unref?.();

    return channel;
  } catch {
    return undefined;
  }
}

const pluginStorageChannel = createPluginStorageChannel();

function isInstanceStoragePrefix(prefix: string): boolean {
  return prefix.includes(':instance:');
}

function currentRevision(prefix: string): symbol | undefined {
  return instanceStorageRevisions.get(prefix);
}

function claimRevision(prefix: string): symbol {
  const revision = Symbol();

  instanceStorageRevisions.set(prefix, revision);

  return revision;
}

function clearPrefix(prefix: string): void {
  const toRemove: string[] = [];

  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);

    if (key?.startsWith(prefix)) {
      toRemove.push(key);
    }
  }

  for (const key of toRemove) {
    localStorage.removeItem(key);
  }
}

export class ScopedPluginStorage implements PluginStorage {
  private readonly prefix: string;
  private readonly pluginName: string;
  private readonly pluginRevision: symbol;
  private readonly instanceRevision: symbol | null;

  constructor(prefix: string, pluginName: string) {
    this.prefix = prefix;
    this.pluginName = pluginName;
    this.pluginRevision = currentPluginRevision(pluginName);
    this.instanceRevision = isInstanceStoragePrefix(prefix)
      ? claimRevision(prefix)
      : null;
  }

  public async get(key: string): Promise<string | null> {
    return Promise.resolve(localStorage.getItem(this.prefix + key));
  }

  public async set(key: string, value: string): Promise<void> {
    if (this.canWrite()) {
      localStorage.setItem(this.prefix + key, value);
    }

    return Promise.resolve();
  }

  public async delete(key: string): Promise<void> {
    if (this.canWrite()) {
      localStorage.removeItem(this.prefix + key);
    }

    return Promise.resolve();
  }

  public async keys(): Promise<string[]> {
    const result: string[] = [];

    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);

      if (k?.startsWith(this.prefix)) {
        result.push(k.slice(this.prefix.length));
      }
    }

    return Promise.resolve(result);
  }

  private canWrite(): boolean {
    return currentPluginRevision(this.pluginName) === this.pluginRevision
      && (this.instanceRevision === null || currentRevision(this.prefix) === this.instanceRevision);
  }
}

export function clearPluginStorage(pluginName: string): void {
  const prefix = pluginStoragePrefix(pluginName);

  invalidatePluginStorage(pluginName);
  // The widget counter is plugin-scoped metadata, so it is removed with plugin data.
  clearPrefix(prefix);
  pluginStorageChannel?.postMessage({type: 'invalidate', pluginName});
}

export function clearInstanceStorage(pluginName: string, instanceId: string): void {
  const prefix = `${PLUGIN_STORAGE_PREFIX}:${pluginName}:instance:${instanceId}:`;

  clearPrefix(prefix);
}

export function getInstanceStorageRevision(
  pluginName: string,
  instanceId: string,
): symbol | undefined {
  return currentRevision(`${PLUGIN_STORAGE_PREFIX}:${pluginName}:instance:${instanceId}:`);
}

export function finalizeInstanceStorageRemoval(
  pluginName: string,
  instanceId: string,
  expectedRevision: symbol | undefined,
): void {
  const prefix = `${PLUGIN_STORAGE_PREFIX}:${pluginName}:instance:${instanceId}:`;

  if (currentRevision(prefix) !== expectedRevision) {
    return;
  }

  clearPrefix(prefix);
  instanceStorageRevisions.delete(prefix);
}
