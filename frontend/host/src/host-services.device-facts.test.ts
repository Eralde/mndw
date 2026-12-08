// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';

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
});
