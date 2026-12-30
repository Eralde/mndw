import type {MndwEvent, PluginEventFacade} from '@mndw/sdk';
import {Subject} from 'rxjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {awaitsDeviceFacts} from '../runtime/device-condition.js';
import type {PluginListEntry} from '../runtime/plugin-types.js';
import type {EventStreamService} from './event-stream.service.js';
import {createHostRuntimeEventsService} from './host-runtime-events.service.js';

const entries: PluginListEntry[] = [{
  name: 'fresh-widget',
  version: '1.0.0',
  label: 'Fresh widget',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
  type: 'widget',
  size: {w: 4, h: 3},
}];

const deviceModeBlockedEntries: PluginListEntry[] = [{
  name: 'mws-page',
  version: '1.0.0',
  label: 'MWS page',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
  type: 'page',
  route: '/mws',
  activationBlockers: [{
    capability: 'mws-controller',
    reason: 'prerequisite-unavailable',
    prerequisite: 'device-mode',
  }],
}];

const runnableMwsEntries: PluginListEntry[] = deviceModeBlockedEntries.map((entry) => {
  return {...entry, activationBlockers: undefined};
});

function createHarness(
  listPlugins = vi.fn<() => Promise<PluginListEntry[]>>().mockResolvedValue(entries),
  currentPlugins: () => readonly PluginListEntry[] | null = () => null,
) {
  const events = new Subject<MndwEvent>();
  const resync = new Subject<void>();
  const select$ = vi.fn(() => events.asObservable());
  const facade: PluginEventFacade = {
    select$,
    resync$: resync.asObservable(),
  };
  const createFacade = vi.fn<EventStreamService['createFacade']>(() => facade);
  const disposeFacade = vi.fn<EventStreamService['disposeFacade']>();
  const eventStream: EventStreamService = {createFacade, disposeFacade};
  const syncPlugins = vi.fn<(plugins: PluginListEntry[]) => Promise<boolean>>().mockResolvedValue(false);
  const showReloadHint = vi.fn();
  const dismissReloadHint = vi.fn();
  const service = createHostRuntimeEventsService({
    eventStream,
    listPlugins,
    currentPlugins,
    syncPlugins,
    showReloadHint,
    dismissReloadHint,
    bundleVersion: '0.5.0',
  });

  return {
    service,
    events,
    resync,
    select$,
    listPlugins,
    currentPlugins,
    syncPlugins,
    showReloadHint,
    dismissReloadHint,
  };
}

function pluginInstalled(name: string): MndwEvent {
  return {
    id: '01J5KZ00000000000000000000',
    ts: 1725552000123,
    topic: 'plugin.installed',
    source: 'internal',
    payload: {name, version: '1.0.0'},
  };
}

async function settlePromises(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

function registerCooldownTests(): void {
  describe('cooldown', () => {
    it('fetches plugin state again when an event arrives during the refresh cooldown', async () => {
      vi.useFakeTimers();

      const updatedEntries = entries.map((entry) => ({...entry, enabled: false}));
      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>()
        .mockResolvedValueOnce(entries)
        .mockResolvedValueOnce(updatedEntries);
      const {service, events, syncPlugins} = createHarness(listPlugins);

      service.start();

      try {
        events.next(pluginInstalled('first-widget'));
        await settlePromises();
        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(500);
        events.next(pluginInstalled('second-widget'));
        await vi.advanceTimersByTimeAsync(500);
        await settlePromises();

        expect(listPlugins).toHaveBeenCalledTimes(2);
        expect(syncPlugins).toHaveBeenLastCalledWith(updatedEntries);
      } finally {
        service.stop();
      }
    });

    it('coalesces a plugin event burst until the refresh cooldown expires', async () => {
      vi.useFakeTimers();

      const {service, events, listPlugins} = createHarness();

      service.start();

      try {
        events.next(pluginInstalled('first-widget'));
        events.next(pluginInstalled('second-widget'));
        events.next(pluginInstalled('third-widget'));
        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(listPlugins).toHaveBeenCalledTimes(2);
      } finally {
        service.stop();
      }
    });
  });
}

function registerPauseAcrossRestartsTests(): void {
  describe('pause across restarts', () => {
    it('keeps the pause between reads across stops and starts of the service', async () => {
      vi.useFakeTimers();

      const readTimes: number[] = [];
      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>().mockImplementation(() => {
        readTimes.push(Date.now());

        return Promise.resolve(entries);
      });
      const {service, resync} = createHarness(listPlugins);

      for (let cycle = 0; cycle < 40; cycle += 1) {
        service.start();
        resync.next();

        await vi.advanceTimersByTimeAsync(100);

        service.stop();
      }

      await vi.advanceTimersByTimeAsync(5000);

      // Every start asked for a read at once; the pause lets one through a second, and the asks keep being served.
      expect(readTimes.length).toBeGreaterThan(3);
      expect(readTimes.slice(1).map((time, index) => time - (readTimes[index] ?? 0))).toSatisfy((gaps: number[]) =>
        gaps.every((gap) => gap >= 1000)
      );
    });

    it('keeps a request made in the pause of an earlier start until the pause ends', async () => {
      vi.useFakeTimers();

      const {service, resync, listPlugins} = createHarness();

      service.start();
      resync.next();
      service.stop();

      await vi.advanceTimersByTimeAsync(300);

      service.start();
      resync.next();

      try {
        await vi.advanceTimersByTimeAsync(699);

        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);

        expect(listPlugins).toHaveBeenCalledTimes(2);
      } finally {
        service.stop();
      }
    });
  });
}

function registerInFlightRequestTests(): void {
  describe('in-flight requests', () => {
    it('waits for an in-flight plugin list request before fetching again', async () => {
      vi.useFakeTimers();

      let resolveFirst: ((plugins: PluginListEntry[]) => void) | undefined;
      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>()
        .mockImplementationOnce(() => new Promise((resolve) => resolveFirst = resolve))
        .mockResolvedValue(entries);
      const {service, events} = createHarness(listPlugins);

      service.start();

      try {
        events.next(pluginInstalled('first-widget'));
        await vi.advanceTimersByTimeAsync(1000);
        events.next(pluginInstalled('second-widget'));
        expect(listPlugins).toHaveBeenCalledTimes(1);

        resolveFirst?.(entries);
        await settlePromises();

        expect(listPlugins).toHaveBeenCalledTimes(2);
      } finally {
        service.stop();
      }
    });

    it('keeps the new lifetime in flight when a stopped lifetime resolves', async () => {
      vi.useFakeTimers();

      let resolveFirst: ((plugins: PluginListEntry[]) => void) | undefined;
      let resolveSecond: ((plugins: PluginListEntry[]) => void) | undefined;
      const updatedEntries = entries.map((entry) => ({...entry, enabled: false}));
      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>()
        .mockImplementationOnce(() => new Promise((resolve) => resolveFirst = resolve))
        .mockImplementationOnce(() => new Promise((resolve) => resolveSecond = resolve))
        .mockResolvedValue(updatedEntries);
      const {service, events, syncPlugins} = createHarness(listPlugins);

      service.start();

      try {
        events.next(pluginInstalled('first-widget'));
        expect(listPlugins).toHaveBeenCalledTimes(1);

        service.stop();
        service.start();
        events.next(pluginInstalled('second-widget'));
        await vi.advanceTimersByTimeAsync(1000);
        events.next(pluginInstalled('third-widget'));

        expect(listPlugins).toHaveBeenCalledTimes(2);

        resolveFirst?.(entries);
        await settlePromises();
        await vi.advanceTimersByTimeAsync(1000);

        expect(listPlugins).toHaveBeenCalledTimes(2);
        expect(syncPlugins).not.toHaveBeenCalled();

        resolveSecond?.(entries);
        await settlePromises();

        // The third request is the refresh the third event left pending; its distinct result must reach the sync.
        expect(listPlugins).toHaveBeenCalledTimes(3);
        expect(syncPlugins).toHaveBeenCalledTimes(2);
        expect(syncPlugins).toHaveBeenLastCalledWith(updatedEntries);
      } finally {
        service.stop();
      }
    });
  });
}

function registerEventFacadeLifecycleTests(): void {
  describe('event facade lifecycle', () => {
    it('discards a pending trailing refresh when its event facade stops', async () => {
      vi.useFakeTimers();

      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>().mockResolvedValue(deviceModeBlockedEntries);
      const {service, events} = createHarness(listPlugins, () => deviceModeBlockedEntries);

      service.start();

      try {
        events.next(pluginInstalled('first-widget'));
        await settlePromises();
        await vi.advanceTimersByTimeAsync(500);
        events.next(pluginInstalled('second-widget'));

        service.stop();
        service.start();
        await vi.advanceTimersByTimeAsync(4500);

        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(500);
        await settlePromises();

        expect(listPlugins).toHaveBeenCalledTimes(2);
      } finally {
        service.stop();
      }
    });

    it('reads nothing once stopped, whatever was asked in the pause', async () => {
      vi.useFakeTimers();

      const {service, resync, listPlugins} = createHarness();

      service.start();
      resync.next();
      resync.next();
      service.stop();

      await vi.advanceTimersByTimeAsync(5000);

      expect(listPlugins).toHaveBeenCalledTimes(1);
    });

    it('ignores a plugin list response owned by a stopped event facade', async () => {
      let resolveFirst: ((plugins: PluginListEntry[]) => void) | undefined;
      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>()
        .mockImplementationOnce(() => new Promise((resolve) => resolveFirst = resolve))
        .mockResolvedValue(entries);
      const {service, events, syncPlugins} = createHarness(listPlugins);

      service.start();

      try {
        events.next(pluginInstalled('first-widget'));
        service.stop();
        service.start();
        resolveFirst?.(entries);
        await settlePromises();

        expect(syncPlugins).not.toHaveBeenCalled();
      } finally {
        service.stop();
      }
    });
  });
}

function registerRefreshRequestTests(): void {
  describe('refresh on request', () => {
    it('reads at once after a start when no read came just before', async () => {
      vi.useFakeTimers();

      const {service, resync, listPlugins} = createHarness();

      service.start();
      resync.next();

      expect(listPlugins).toHaveBeenCalledTimes(1);

      service.stop();

      await vi.advanceTimersByTimeAsync(1000);

      service.start();
      resync.next();

      expect(listPlugins).toHaveBeenCalledTimes(2);

      service.stop();
    });

    it('reloads the plugin list when another host service asks, once started', async () => {
      const {service, listPlugins, syncPlugins} = createHarness();

      service.refreshPlugins();
      await settlePromises();
      expect(listPlugins).not.toHaveBeenCalled();

      service.start();

      try {
        service.refreshPlugins();
        await settlePromises();

        expect(listPlugins).toHaveBeenCalledTimes(1);
        expect(syncPlugins).toHaveBeenCalledWith(entries);
      } finally {
        service.stop();
      }
    });
  });
}

function registerDeviceFactsFollowUpTests(): void {
  describe('device facts follow-ups', () => {
    it('does not retry final device conditions or missing grants', () => {
      const finalBlockers: PluginListEntry[] = deviceModeBlockedEntries.map((entry): PluginListEntry => {
        return {
          ...entry,
          activationBlockers: [
            {capability: 'mws-controller', reason: 'prerequisite-unavailable', prerequisite: 'router-mode'},
            {capability: 'mws-controller', reason: 'prerequisite-unavailable', prerequisite: 'mws-component'},
            {capability: 'persistent-rci-session:read', reason: 'not-granted', prerequisite: 'device-mode'},
          ],
        };
      });

      expect(awaitsDeviceFacts(finalBlockers)).toBe(false);
    });

    it('reloads the plugin list after the device mode becomes known', async () => {
      vi.useFakeTimers();

      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>().mockResolvedValue(runnableMwsEntries);
      const {service, syncPlugins} = createHarness(listPlugins, () => deviceModeBlockedEntries);

      service.start();

      try {
        await vi.advanceTimersByTimeAsync(5000);
        await settlePromises();

        expect(listPlugins).toHaveBeenCalledTimes(1);
        expect(syncPlugins).toHaveBeenCalledWith(runnableMwsEntries);
      } finally {
        service.stop();
      }
    });

    it('makes exactly two bounded follow-up requests and stops when the lifetime ends', async () => {
      vi.useFakeTimers();

      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>().mockResolvedValue(deviceModeBlockedEntries);
      const {service} = createHarness(listPlugins, () => deviceModeBlockedEntries);

      service.start();

      try {
        await vi.advanceTimersByTimeAsync(4999);
        expect(listPlugins).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await settlePromises();
        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(39999);
        expect(listPlugins).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        await settlePromises();
        expect(listPlugins).toHaveBeenCalledTimes(2);

        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(listPlugins).toHaveBeenCalledTimes(2);
      } finally {
        service.stop();
      }
    });
  });
}

function registerResynchronizationTests(): void {
  describe('resynchronization and route refresh', () => {
    it('refetches plugin state after the event stream resynchronizes', async () => {
      const {service, resync, listPlugins} = createHarness();

      service.start();

      try {
        resync.next();
        await settlePromises();

        expect(listPlugins).toHaveBeenCalledTimes(1);
      } finally {
        service.stop();
      }
    });

    it('synchronizes the plugins of the fetched list', async () => {
      const calls: string[] = [];
      let synchronizedPlugins: PluginListEntry[] | undefined;
      const {service, events, listPlugins, syncPlugins} = createHarness();

      listPlugins.mockImplementation(() => {
        calls.push('list');

        return Promise.resolve(entries);
      });
      syncPlugins.mockImplementation((plugins) => {
        calls.push('sync');

        synchronizedPlugins = plugins;

        return Promise.resolve(false);
      });
      service.start();

      try {
        events.next(pluginInstalled('fresh-widget'));
        await settlePromises();

        expect(calls).toEqual(['list', 'sync']);
        expect(synchronizedPlugins).toBe(entries);
        expect(syncPlugins).toHaveBeenCalledWith(entries);
      } finally {
        service.stop();
      }
    });
  });
}

function registerReloadHintTests(): void {
  describe('reload hint', () => {
    it('hints once in a tab that did not update the plugin, however many events repeat the need', async () => {
      vi.useFakeTimers();

      const {service, events, syncPlugins, showReloadHint} = createHarness();

      syncPlugins.mockResolvedValue(true);
      service.start();

      try {
        events.next(pluginInstalled('fresh-widget'));
        await vi.advanceTimersByTimeAsync(1000);
        events.next(pluginInstalled('fresh-widget'));
        await vi.advanceTimersByTimeAsync(1000);

        expect(syncPlugins).toHaveBeenCalledTimes(2);
        expect(showReloadHint).toHaveBeenCalledTimes(1);
      } finally {
        service.stop();
      }
    });

    it('hints again when a different build is installed afterwards', async () => {
      vi.useFakeTimers();

      const newer = entries.map((entry) => ({...entry, version: '1.1.0'}));
      const listPlugins = vi.fn<() => Promise<PluginListEntry[]>>()
        .mockResolvedValueOnce(entries)
        .mockResolvedValueOnce(newer);
      const {service, events, syncPlugins, showReloadHint} = createHarness(listPlugins);

      syncPlugins.mockResolvedValue(true);
      service.start();

      try {
        events.next(pluginInstalled('fresh-widget'));
        await vi.advanceTimersByTimeAsync(1000);
        events.next(pluginInstalled('fresh-widget'));
        await vi.advanceTimersByTimeAsync(1000);

        expect(showReloadHint).toHaveBeenCalledTimes(2);
      } finally {
        service.stop();
      }
    });

    it('stays quiet when no reload is needed', async () => {
      const {service, events, showReloadHint} = createHarness();

      service.start();

      try {
        events.next(pluginInstalled('fresh-widget'));
        await settlePromises();

        expect(showReloadHint).not.toHaveBeenCalled();
      } finally {
        service.stop();
      }
    });
  });
}

function registerUpdatingTabReloadHintTests(): void {
  describe('reload hint in the tab that did the update', () => {
    it('stays quiet, because that tab has its own prompt', async () => {
      const {service, events, syncPlugins, showReloadHint, dismissReloadHint} = createHarness();

      syncPlugins.mockResolvedValue(true);
      service.start();

      try {
        service.markReloadPrompted(entries);
        expect(dismissReloadHint).toHaveBeenCalledTimes(1);

        events.next(pluginInstalled('fresh-widget'));
        await settlePromises();

        expect(syncPlugins).toHaveBeenCalledTimes(1);
        expect(showReloadHint).not.toHaveBeenCalled();
      } finally {
        service.stop();
      }
    });

    it('withdraws the hint when the own prompt of the updating tab arrives after the event', async () => {
      const {service, events, syncPlugins, showReloadHint, dismissReloadHint} = createHarness();

      syncPlugins.mockResolvedValue(true);
      service.start();

      try {
        events.next(pluginInstalled('fresh-widget'));
        await settlePromises();
        expect(showReloadHint).toHaveBeenCalledTimes(1);

        service.markReloadPrompted(entries);

        expect(dismissReloadHint).toHaveBeenCalledTimes(1);
      } finally {
        service.stop();
      }
    });
  });
}

registerCooldownTests();
registerPauseAcrossRestartsTests();
registerInFlightRequestTests();
registerEventFacadeLifecycleTests();
registerRefreshRequestTests();
registerDeviceFactsFollowUpTests();
registerResynchronizationTests();
registerReloadHintTests();
registerUpdatingTabReloadHintTests();

it('asks the event stream for the latest retained daemon.updated', () => {
  const {service, select$} = createHarness();

  service.start();

  try {
    expect(select$).toHaveBeenCalledWith('daemon.updated', {replay: 1});
  } finally {
    service.stop();
  }
});
