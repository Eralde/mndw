import {type BaseHttpResponse, type HttpTransport, RciManager} from '@rci-tools/core';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ClientsService} from './clients/clients.service.js';
import {createFakeClientLinks} from '../../testing/client-links.js';
import {createMwsService} from './mws/mws.service.js';

const CLIENT_MAC = '02:00:00:00:00:01';
const CONTROLLER_MAC = '02:00:00:00:00:10';
const NODE_MAC = '02:00:00:00:00:11';
const DEVICE_PATHS = [
  'probe',
  'show.device-list',
  'show.system.mode',
  'show.version',
  'show.identification',
  'show.interface',
  'show.mws.member',
  'show.sc.known.host',
  'show.sc.ip.dhcp.host',
  'show.sc.ip.hotspot.host',
  'show.sc.schedule',
  'show.sc.ip.policy',
  'show.sc.mws.zone',
  'show.sc.interface',
  'show.sc.mws.wlan',
];

type Scenario = 'clients-default' | 'clients-3s' | 'mws-default' | 'both-default' | 'both-clients-3s';

interface RequestCounts {
  readonly posts: number;
  readonly commands: number;
  readonly byPath: Readonly<Record<string, number>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pathsIn(payload: unknown, prefix = ''): string[] {
  if (DEVICE_PATHS.includes(prefix)) {
    return [prefix];
  }

  if (Array.isArray(payload)) {
    return payload.flatMap((entry) => pathsIn(entry, prefix));
  }

  if (!isRecord(payload)) {
    return [];
  }

  return Object.entries(payload).flatMap(([segment, value]) => {
    const path = prefix === '' ? segment : `${prefix}.${segment}`;

    return pathsIn(value, path);
  });
}

function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.');
  let cursor = target;

  segments.slice(0, -1).forEach((segment) => {
    const child = cursor[segment];

    if (!isRecord(child)) {
      cursor[segment] = {};
    }

    cursor = cursor[segment] as Record<string, unknown>;
  });

  const leaf = segments.at(-1);

  if (leaf !== undefined) {
    cursor[leaf] = value;
  }
}

function replyOf(path: string): unknown {
  if (path === 'probe') {
    return {found: true, permitted: true};
  }

  if (path === 'show.device-list') {
    return {host: [{mac: NODE_MAC, active: true}]};
  }

  if (path === 'show.system.mode') {
    return {active: 'router'};
  }

  if (path === 'show.version') {
    return {ndw: {components: 'mws'}, model: 'Controller', title: '5.1.6'};
  }

  if (path === 'show.identification') {
    return {cid: 'controller-cid', mac: CONTROLLER_MAC};
  }

  if (path === 'show.interface') {
    return {mac: CONTROLLER_MAC, address: '192.168.1.1', Bridge0: {
      id: 'Bridge0',
      type: 'Bridge',
      address: '192.168.1.1',
      mask: '255.255.255.0',
    }};
  }

  if (path === 'show.mws.member') {
    return [
      {cid: 'controller-cid', mac: CONTROLLER_MAC},
      {cid: 'node-cid', mac: NODE_MAC, model: 'Node'},
    ];
  }

  if (path === 'show.sc.known.host') {
    return {Desk: {mac: CLIENT_MAC}};
  }

  if (path === 'show.sc.ip.dhcp.host') {
    return {host: []};
  }

  if (path === 'show.sc.ip.hotspot.host') {
    return [];
  }

  return {};
}

class FakeDevice {
  public readonly requests: string[][] = [];
  public readonly rci: RciManager;

  constructor() {
    const transport: HttpTransport<BaseHttpResponse> = {
      post: (_url: string, payload: unknown) => {
        const paths = pathsIn(payload);

        this.requests.push(paths);

        const data = paths.map((path) => {
          const response: Record<string, unknown> = {};

          setPath(response, path, replyOf(path));

          return response;
        });

        return of({status: 200, data});
      },
      get: () => {
        throw new Error('unexpected GET');
      },
      delete: () => {
        throw new Error('unexpected DELETE');
      },
      getHeader: () => null,
      onAuthRequest: () => undefined,
      clearAuthData: () => undefined,
    };

    this.rci = new RciManager('http://fake-device', transport);
  }
}

function makeServices(device: FakeDevice) {
  const session = new AbortController();
  const mws = createMwsService({rci: device.rci, getSessionSignal: () => session.signal});
  const links = createFakeClientLinks();
  const clients = new ClientsService({
    rci: device.rci,
    mws,
    links,
    getSessionSignal: () => session.signal,
  });

  return {mws, clients, links, destroy: (): void => device.rci.destroy()};
}

function countsOf(device: FakeDevice): RequestCounts {
  const allPaths = device.requests.flat();
  const byPath = Object.fromEntries(
    DEVICE_PATHS.flatMap((path) => {
      const count = allPaths.filter((entry) => entry === path).length;

      return count === 0 ? [] : [[path, count]];
    }),
  );

  return {posts: device.requests.length, commands: allPaths.length, byPath};
}

async function afterCount(scenario: Scenario): Promise<RequestCounts> {
  const device = new FakeDevice();
  const services = makeServices(device);
  const subscriptions = [];

  if (scenario === 'mws-default' || scenario === 'both-default' || scenario === 'both-clients-3s') {
    subscriptions.push(services.mws.watch().subscribe());
  }

  if (scenario === 'clients-default' || scenario === 'both-default') {
    subscriptions.push(services.clients.watch().subscribe());
  } else if (scenario === 'clients-3s' || scenario === 'both-clients-3s') {
    subscriptions.push(services.clients.watch({intervalMs: 3_000}).subscribe());
  }

  await vi.advanceTimersByTimeAsync(29_999);
  subscriptions.forEach((subscription) => subscription.unsubscribe());

  const counts = countsOf(device);

  services.destroy();

  return counts;
}

async function memoryReadCount(minutes: number): Promise<{device: number; mndwd: number}> {
  const device = new FakeDevice();
  const services = makeServices(device);
  const subscription = services.clients.watch({intervalMs: 3_000}).subscribe();

  await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1);
  subscription.unsubscribe();

  const counts = {device: countsOf(device).byPath['show.device-list'] ?? 0, mndwd: services.links.reads()};

  services.destroy();

  return counts;
}

async function settingsCount(supportKnown: boolean): Promise<RequestCounts> {
  const device = new FakeDevice();
  const services = makeServices(device);

  if (supportKnown) {
    const warmClients = services.clients.refresh();

    await vi.advanceTimersByTimeAsync(100);
    await warmClients;
    device.requests.length = 0;
  }

  const settings = services.clients.settings(CLIENT_MAC);

  await vi.advanceTimersByTimeAsync(100);
  await settings;

  const counts = countsOf(device);

  services.destroy();

  return counts;
}

describe('device request counts for client and MWS readers', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks mndwd for the remembered connections once in 5 minutes, beside the client list reads', async () => {
    expect(await memoryReadCount(1)).toEqual({device: 20, mndwd: 1});
    expect(await memoryReadCount(11)).toEqual({device: 220, mndwd: 3});
  });

  it.each([
    {
      scenario: 'clients-default' as const,
      label: 'only clients watched',
      posts: 5,
      commands: 11,
      byPath: {
        probe: 1,
        'show.device-list': 3,
        'show.system.mode': 1,
        'show.version': 1,
        'show.identification': 1,
        'show.interface': 1,
        'show.mws.member': 3,
      },
    },
    {
      scenario: 'mws-default' as const,
      label: 'only MWS watched',
      posts: 5,
      commands: 7,
      byPath: {
        'show.system.mode': 1,
        'show.version': 1,
        'show.identification': 1,
        'show.interface': 1,
        'show.mws.member': 3,
      },
    },
    {
      scenario: 'clients-3s' as const,
      label: 'only clients watched at 3 seconds',
      posts: 12,
      commands: 25,
      byPath: {
        probe: 1,
        'show.device-list': 10,
        'show.system.mode': 1,
        'show.version': 1,
        'show.identification': 1,
        'show.interface': 1,
        'show.mws.member': 10,
      },
    },
    {
      scenario: 'both-default' as const,
      label: 'both watched at default pace',
      posts: 5,
      commands: 11,
      byPath: {
        probe: 1,
        'show.device-list': 3,
        'show.system.mode': 1,
        'show.version': 1,
        'show.identification': 1,
        'show.interface': 1,
        'show.mws.member': 3,
      },
    },
    {
      scenario: 'both-clients-3s' as const,
      label: 'both watched with clients at 3 seconds',
      posts: 12,
      commands: 25,
      byPath: {
        probe: 1,
        'show.device-list': 10,
        'show.system.mode': 1,
        'show.version': 1,
        'show.identification': 1,
        'show.interface': 1,
        'show.mws.member': 10,
      },
    },
  ])('counts fake-device POSTs and commands for $label', async ({scenario, posts, commands, byPath}) => {
    expect(await afterCount(scenario)).toEqual({posts, commands, byPath});
  });

  it('counts opening client settings after support is known', async () => {
    expect(await settingsCount(true)).toEqual({
      posts: 1,
      commands: 12,
      byPath: {
        'show.mws.member': 1,
        'show.sc.known.host': 1,
        'show.sc.ip.dhcp.host': 1,
        'show.sc.ip.hotspot.host': 1,
        'show.sc.schedule': 1,
        'show.sc.ip.policy': 1,
        'show.device-list': 1,
        'show.interface': 1,
        'show.sc.mws.zone': 1,
        'show.sc.interface': 1,
        'show.identification': 1,
        'show.sc.mws.wlan': 1,
      },
    });
  });

  it('counts opening client settings before support is known', async () => {
    expect(await settingsCount(false)).toEqual({
      posts: 4,
      commands: 17,
      byPath: {
        probe: 1,
        'show.device-list': 1,
        'show.sc.ip.hotspot.host': 1,
        'show.sc.schedule': 1,
        'show.sc.ip.policy': 1,
        'show.system.mode': 1,
        'show.version': 1,
        'show.mws.member': 1,
        'show.identification': 2,
        'show.interface': 2,
        'show.sc.known.host': 1,
        'show.sc.ip.dhcp.host': 1,
        'show.sc.mws.zone': 1,
        'show.sc.interface': 1,
        'show.sc.mws.wlan': 1,
      },
    });
  });
});
