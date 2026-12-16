// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Subject} from 'rxjs';
import type {MndwEvent, PluginEventFacade} from '@mndw/sdk';
import type {PluginListEntry} from './runtime/plugin-types.js';
import {applyPluginListSnapshot} from './runtime/plugin-load-state.svelte.js';

const {fetchWithDeadline} = vi.hoisted(() => ({
  fetchWithDeadline: vi.fn<(input: RequestInfo | URL, init?: RequestInit, timeoutMs?: number) => Promise<Response>>(),
}));

vi.mock('./services/pristine-fetch.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./services/pristine-fetch.js')>();

  return {...original, fetchWithDeadline};
});

import {createHostServices} from './host-services.js';

const capability = (device: object): Response => {
  return new Response(
    JSON.stringify({
      store: {state: 'empty'},
      controller: {support: 'unknown', auth: 'unknown', enabled: false},
      extenders: [],
      stale: false,
      device,
    }),
    {status: 200},
  );
};

afterEach(() => {
  fetchWithDeadline.mockReset();
  vi.useRealTimers();
});

describe('device facts in the host service graph', () => {
  it('reloads the plugin list when the session capability report learns the device facts', async () => {
    const services = createHostServices();
    const refreshPlugins = vi.spyOn(services.runtimeEvents, 'refreshPlugins').mockImplementation(() => undefined);

    fetchWithDeadline.mockResolvedValueOnce(capability({mode: 'unknown', mwsComponent: 'unknown'}));
    await services.persistentRci.getCapability();

    fetchWithDeadline.mockResolvedValueOnce(
      capability({mode: 'router', active: 'router', selected: 'router', mwsComponent: 'present'}),
    );
    await services.persistentRci.getCapability();

    expect(refreshPlugins).toHaveBeenCalledTimes(2);
  });

  it('uses the plugin snapshot to retry a list while device facts are unknown', async () => {
    vi.useFakeTimers();

    const waitingForDeviceFacts: PluginListEntry = {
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
    };

    applyPluginListSnapshot([waitingForDeviceFacts]);

    const services = createHostServices();

    const events = new Subject<MndwEvent>();
    const resync = new Subject<void>();
    const facade: PluginEventFacade = {
      select$: vi.fn(() => events.asObservable()),
      resync$: resync.asObservable(),
    };

    vi.spyOn(services.eventStream, 'createFacade').mockReturnValue(facade);

    const listPlugins = vi.spyOn(services.mgmtClient, 'listPlugins').mockResolvedValue([waitingForDeviceFacts]);

    services.runtimeEvents.start();

    try {
      await vi.advanceTimersByTimeAsync(5000);
      expect(listPlugins).toHaveBeenCalledTimes(1);
    } finally {
      services.runtimeEvents.stop();
      applyPluginListSnapshot([]);
    }
  });
});
