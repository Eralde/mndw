import type {MndwEvent, PluginEventFacade} from '@mndw/sdk';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import {awaitsDeviceFacts} from '../runtime/device-condition.js';
import {createPluginLifetime} from '../runtime/plugin-lifetime.js';
import {assetRevision} from '../runtime/plugin-stylesheets.js';
import type {EventStreamService} from './event-stream.service.js';

const PLUGIN_REFRESH_THROTTLE_MS = 1000;
// The daemon's 30 s retry cooldown starts when a read ends, up to 10 s after the list GET that started it.
const DEVICE_FACTS_FOLLOW_UP_DELAYS_MS = [5000, 40000];
const HOST_RUNTIME_EVENTS_FACADE_ID = 'host-runtime-events';

export interface HostRuntimeEventsDependencies {
  eventStream: EventStreamService;
  listPlugins(): Promise<PluginListEntry[]>;
  currentPlugins(): readonly PluginListEntry[] | null;
  syncPlugins(entries: PluginListEntry[]): Promise<boolean>;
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
  start: () => void;
  stop: () => void;
}

interface DeviceFactsFollowUpCoordinator {
  observe(entries: readonly PluginListEntry[]): void;
  start(requestPluginRefresh: () => void): void;
  stop(): void;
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
  onPluginList: (entries: PluginListEntry[]) => void,
): Promise<void> {
  try {
    const entries = await dependencies.listPlugins();

    if (getLifetime() !== owner) {
      return;
    }

    onPluginList(entries);

    const reloadRequired = await dependencies.syncPlugins(entries);

    if (getLifetime() !== owner) {
      return;
    }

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

function createDeviceFactsFollowUpCoordinator(
  dependencies: HostRuntimeEventsDependencies,
): DeviceFactsFollowUpCoordinator {
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let delayIndex = 0;
  let requestPluginRefresh: (() => void) | undefined;

  const clearDeviceFactsFollowUp = (): void => {
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);

      timer = undefined;
    }
  };

  const scheduleDeviceFactsFollowUp = (): void => {
    if (timer !== undefined || delayIndex >= DEVICE_FACTS_FOLLOW_UP_DELAYS_MS.length) {
      return;
    }

    const delay = DEVICE_FACTS_FOLLOW_UP_DELAYS_MS[delayIndex];

    delayIndex += 1;

    timer = globalThis.setTimeout(
      () => {
        timer = undefined;

        requestPluginRefresh?.();
      },
      delay,
    );
  };

  const observe = (entries: readonly PluginListEntry[]): void => {
    if (awaitsDeviceFacts(entries)) {
      scheduleDeviceFactsFollowUp();
    } else {
      clearDeviceFactsFollowUp();
    }
  };

  return {
    observe,
    start: (refresh: () => void): void => {
      requestPluginRefresh = refresh;
      delayIndex = 0;

      observe(dependencies.currentPlugins() ?? []);
    },
    stop: (): void => {
      clearDeviceFactsFollowUp();

      delayIndex = 0;
      requestPluginRefresh = undefined;
    },
  };
}

function createPluginRefreshCoordinator(
  getLifetime: () => ReturnType<typeof createPluginLifetime> | undefined,
  dependencies: HostRuntimeEventsDependencies,
  reloadHint: ReloadHintState,
): PluginRefreshCoordinator {
  let refreshCooldown: ReturnType<typeof globalThis.setTimeout> | undefined;
  let inFlightLifetime: ReturnType<typeof createPluginLifetime> | undefined;
  let refreshPending = false;
  const deviceFactsFollowUp = createDeviceFactsFollowUpCoordinator(dependencies);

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
    refreshCooldown = globalThis.setTimeout(
      () => {
        refreshCooldown = undefined;

        flushPluginRefresh();
      },
      PLUGIN_REFRESH_THROTTLE_MS,
    );

    void refreshPlugins(
      owner,
      getLifetime,
      dependencies,
      reloadHint,
      (entries) => {
        deviceFactsFollowUp.observe(entries);
      },
    ).finally(() => {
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

  // The pause after a read belongs to the service, not to one start: a restart that cleared it would let every
  // restart read the list at once. Its timer only asks to flush, which does nothing while the service is stopped.
  const stop = (): void => {
    refreshPending = false;

    deviceFactsFollowUp.stop();
  };

  return {
    request: requestPluginRefresh,
    start: (): void => deviceFactsFollowUp.start(requestPluginRefresh),
    stop,
  };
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

    pluginRefresh.start();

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

  return {start, stop, refreshPlugins: pluginRefresh.request, markReloadPrompted: (promptedEntries): void => {
    reloadHint.promptedBuilds = installedBuilds(promptedEntries);

    dependencies.dismissReloadHint();
  }, hasDaemonVersionMismatch: (): boolean => daemonVersionMismatch, subscribe: (listener): () => void => {
    listeners.add(listener);
    listener(daemonVersionMismatch);

    return (): void => {
      listeners.delete(listener);
    };
  }};
}
