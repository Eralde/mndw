import type {MndwEvent, PluginEventFacade} from '@mndw/sdk';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import {createPluginLifetime} from '../runtime/plugin-lifetime.js';
import {assetRevision} from '../runtime/plugin-stylesheets.js';
import type {EventStreamService} from './event-stream.service.js';

const PLUGIN_REFRESH_THROTTLE_MS = 1000;
const HOST_RUNTIME_EVENTS_FACADE_ID = 'host-runtime-events';

export interface HostRuntimeEventsDependencies {
  eventStream: EventStreamService;
  listPlugins(): Promise<PluginListEntry[]>;
  syncPlugins(entries: PluginListEntry[]): Promise<boolean>;
  refreshRouter(): void;
  /** Tells the operator that a newer plugin build is installed and the page has to be reloaded to use it. */
  showReloadHint(): void;
  dismissReloadHint(): void;
  bundleVersion: string;
}

export interface HostRuntimeEventsService {
  start(): void;
  stop(): void;
  /** Reloads the plugin list as a `plugin.*` event does, for news that arrives some other way; no-op until started. */
  refreshPlugins(): void;
  /**
   * The tab that changed the plugins shows its own reload prompt for `entries`, so the host-wide hint stays away
   * for that list and is withdrawn if an event beat the prompt to it.
   */
  markReloadPrompted(entries: PluginListEntry[]): void;
  hasDaemonVersionMismatch(): boolean;
  subscribe(listener: (hasMismatch: boolean) => void): () => void;
}

interface PluginRefreshCoordinator {
  request: () => void;
  stop: () => void;
}

interface ReloadHintState {
  /** The installed builds a reload prompt or hint was already shown for; the same builds never prompt twice. */
  promptedBuilds: string | undefined;
}

function installedBuilds(entries: PluginListEntry[]): string {
  const builds = entries.map((entry) => `${entry.name}@${assetRevision(entry)}`);

  return builds.sort().join('\n');
}

async function refreshPlugins(
  owner: ReturnType<typeof createPluginLifetime>,
  getLifetime: () => ReturnType<typeof createPluginLifetime> | undefined,
  dependencies: HostRuntimeEventsDependencies,
  reloadHint: ReloadHintState,
): Promise<void> {
  try {
    const entries = await dependencies.listPlugins();

    if (getLifetime() !== owner) {
      return;
    }

    const reloadRequired = await dependencies.syncPlugins(entries);

    if (getLifetime() !== owner) {
      return;
    }

    dependencies.refreshRouter();

    // The loaded bundle keeps its old build until a reload, so every later event reports the same need again.
    const builds = installedBuilds(entries);

    if (reloadRequired && reloadHint.promptedBuilds !== builds) {
      reloadHint.promptedBuilds = builds;
      dependencies.showReloadHint();
    }
  } catch (error) {
    console.warn('[mndw] Failed to refresh plugins after an event:', error);
  }
}

function createPluginRefreshCoordinator(
  getLifetime: () => ReturnType<typeof createPluginLifetime> | undefined,
  dependencies: HostRuntimeEventsDependencies,
  reloadHint: ReloadHintState,
): PluginRefreshCoordinator {
  let refreshCooldown: ReturnType<typeof globalThis.setTimeout> | undefined;
  let inFlightLifetime: ReturnType<typeof createPluginLifetime> | undefined;
  let refreshPending = false;

  const flushPluginRefresh = (): void => {
    const owner = getLifetime();

    if (
      owner === undefined
      || !refreshPending
      || inFlightLifetime === owner
      || refreshCooldown !== undefined
    ) {
      return;
    }

    refreshPending = false;
    inFlightLifetime = owner;
    refreshCooldown = globalThis.setTimeout(() => {
      refreshCooldown = undefined;
      flushPluginRefresh();
    }, PLUGIN_REFRESH_THROTTLE_MS);

    void refreshPlugins(owner, getLifetime, dependencies, reloadHint).finally(() => {
      if (inFlightLifetime !== owner) {
        return;
      }

      inFlightLifetime = undefined;
      flushPluginRefresh();
    });
  };

  const requestPluginRefresh = (): void => {
    if (getLifetime() === undefined) {
      return;
    }

    refreshPending = true;
    flushPluginRefresh();
  };

  const stop = (): void => {
    refreshPending = false;

    if (refreshCooldown !== undefined) {
      globalThis.clearTimeout(refreshCooldown);
      refreshCooldown = undefined;
    }
  };

  return {request: requestPluginRefresh, stop};
}

function subscribeToHostRuntimeEvents(
  facade: PluginEventFacade,
  requestPluginRefresh: () => void,
  setDaemonVersionMismatch: (hasMismatch: boolean) => void,
  bundleVersion: string,
): void {
  facade.select$('plugin').subscribe((event: MndwEvent) => {
    if (event.topic.startsWith('plugin.')) {
      requestPluginRefresh();
    }
  });
  facade.resync$.subscribe(requestPluginRefresh);
  // Ask for the latest retained daemon.updated so a reload still notices an update that happened earlier.
  facade.select$('daemon.updated', {replay: 1}).subscribe((event: MndwEvent) => {
    if (event.topic === 'daemon.updated') {
      setDaemonVersionMismatch(event.payload.version !== bundleVersion);
    }
  });
}

export function createHostRuntimeEventsService(
  dependencies: HostRuntimeEventsDependencies,
): HostRuntimeEventsService {
  let lifetime: ReturnType<typeof createPluginLifetime> | undefined;
  let daemonVersionMismatch = false;
  const listeners = new Set<(hasMismatch: boolean) => void>();
  const reloadHint: ReloadHintState = {promptedBuilds: undefined};
  const pluginRefresh = createPluginRefreshCoordinator(() => lifetime, dependencies, reloadHint);

  const setDaemonVersionMismatch = (hasMismatch: boolean): void => {
    if (daemonVersionMismatch === hasMismatch) {
      return;
    }

    daemonVersionMismatch = hasMismatch;

    for (const listener of [...listeners]) {
      listener(daemonVersionMismatch);
    }
  };

  const start = (): void => {
    if (lifetime !== undefined) {
      return;
    }

    lifetime = createPluginLifetime();

    const facade = dependencies.eventStream.createFacade(
      HOST_RUNTIME_EVENTS_FACADE_ID,
      'host',
      ['events:plugin,daemon'],
      lifetime,
    );

    if (facade === undefined) {
      return;
    }

    subscribeToHostRuntimeEvents(facade, pluginRefresh.request, setDaemonVersionMismatch, dependencies.bundleVersion);
  };

  const stop = (): void => {
    if (lifetime === undefined) {
      return;
    }

    lifetime.end();
    lifetime = undefined;
    reloadHint.promptedBuilds = undefined;
    pluginRefresh.stop();
    dependencies.dismissReloadHint();

    dependencies.eventStream.disposeFacade(HOST_RUNTIME_EVENTS_FACADE_ID);
  };

  return {
    start,
    stop,
    refreshPlugins: pluginRefresh.request,
    markReloadPrompted: (promptedEntries): void => {
      reloadHint.promptedBuilds = installedBuilds(promptedEntries);
      dependencies.dismissReloadHint();
    },
    hasDaemonVersionMismatch: (): boolean => daemonVersionMismatch,
    subscribe: (listener): () => void => {
      listeners.add(listener);
      listener(daemonVersionMismatch);

      return (): void => {
        listeners.delete(listener);
      };
    },
  };
}
