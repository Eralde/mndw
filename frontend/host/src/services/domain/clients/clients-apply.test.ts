import type {RciManager, RciQuery} from '@rci-tools/core';
import {
  type Client,
  type ClientAccess,
  type ClientChange,
  type ClientSettings,
  type ClientSpeedLimitChange,
  ClientWriteError,
  type ClientsSnapshot,
} from '@mndw/sdk';
import {type Observable, Subject, firstValueFrom, from, of, throwError} from 'rxjs';
import {type Mock, describe, expect, it, vi} from 'vitest';
import {ERROR_STATUS, WRITE_OK} from '../../interfaces/interfaces-test-harness.js';
import {parseHostAccessRows} from './clients-access.js';
import {
  ClientsApply,
  buildBandQueries,
  buildFixedIpQueries,
  buildNameQueries,
  buildZoneQueries,
  validateClientChanges,
} from './clients-apply.js';
import policies from './fixtures/access/show-sc-ip-policy.json';
import schedules from './fixtures/access/show-sc-schedule.json';
import identification from './fixtures/settings/show-identification.json';
import bridge0 from './fixtures/settings/show-interface-bridge0.json';
import macBands from './fixtures/settings/show-sc-interface-mac-band.json';
import wlan from './fixtures/settings/show-sc-mws-wlan.json';
import zone from './fixtures/settings/show-sc-mws-zone.json';

const CLIENT = '02:7d:4a:91:c3:43';
const A = '11111111-aaaa-4bbb-8ccc-00000000000a';
const B = '11111111-aaaa-4bbb-8ccc-00000000000b';
const C = '11111111-aaaa-4bbb-8ccc-00000000000c';
const STALE = '11111111-aaaa-4bbb-8ccc-0000000000ff';
const SAVE = {path: 'system.configuration.save'};

async function failure(promise: Promise<unknown>): Promise<ClientWriteError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ClientWriteError) {
      return error;
    }

    throw error;
  }

  throw new Error('expected the apply to reject');
}

describe('write builders', () => {
  it('registers a name, and forgets it with null', () => {
    expect(buildNameQueries(CLIENT, ' Laptop ')).toEqual([{path: 'known.host', data: {mac: CLIENT, name: 'Laptop'}}]);
    expect(buildNameQueries(CLIENT, null)).toEqual([{path: 'known.host', data: {mac: CLIENT, no: true}}]);
  });

  it('fixes an address, and releases it with null', () => {
    expect(buildFixedIpQueries(CLIENT, '192.168.1.50')).toEqual([
      {path: 'ip.dhcp.host', data: {mac: CLIENT, ip: '192.168.1.50'}},
    ]);
    expect(buildFixedIpQueries(CLIENT, null)).toEqual([{path: 'ip.dhcp.host', data: {mac: CLIENT, no: true}}]);
  });

  describe('zone', () => {
    interface ZoneWrite {
      cid: string;
      mac: string;
      no?: boolean;
    }

    // The native `configureAllowedMwsNodes`: one entry per node, deleting the ones that are not chosen.
    const nativeWrites = (nodes: string[], chosen: string[]): ZoneWrite[] => {
      return chosen.length === nodes.length
        ? nodes.map((cid) => ({cid, mac: CLIENT, no: true}))
        : nodes.map((cid) => ({cid, mac: CLIENT, no: !chosen.includes(cid)}));
    };
    // What the device does with a zone write: an add stores the entry once, a delete removes it.
    const applyWrites = (stored: ZoneWrite[], writes: ZoneWrite[]): ZoneWrite[] => {
      return writes.reduce(
        (entries, write) => {
          const rest = entries.filter((entry) => !(entry.cid === write.cid && entry.mac === write.mac));

          return write.no === true ? rest : [...rest, {cid: write.cid, mac: write.mac}];
        },
        stored,
      );
    };
    const allowed = (nodes: string[], zoneEntries: ZoneWrite[]): Set<string> => {
      const own = zoneEntries.filter((entry) => entry.mac === CLIENT).map((entry) => entry.cid);

      return new Set(own.length === 0 ? nodes : own);
    };
    const builtWrites = (stored: string[], chosen: string[], nodes: string[]): ZoneWrite[] => {
      return buildZoneQueries(CLIENT, stored, chosen, nodes).map((query) => query.data as ZoneWrite);
    };
    const cases = [
      {label: 'no entries, one node', stored: [], chosen: [A], nodes: [A, B, C]},
      {label: 'no entries, every node', stored: [], chosen: [A, B, C], nodes: [A, B, C]},
      {label: 'one entry, every node', stored: [A], chosen: [A, B, C], nodes: [A, B, C]},
      {label: 'two entries, one of them', stored: [A, B], chosen: [B], nodes: [A, B, C]},
      {label: 'one entry, two others', stored: [A], chosen: [B, C], nodes: [A, B, C]},
      {label: 'every node stored, one chosen', stored: [A, B, C], chosen: [C], nodes: [A, B, C]},
      {label: 'same entries', stored: [A, B], chosen: [B, A], nodes: [A, B, C]},
    ];

    it.each(cases)('leaves the client allowed where the native UI would: $label', (row) => {
      const stored = [...row.stored.map((cid) => ({cid, mac: CLIENT})), {cid: A, mac: '02:7d:4a:91:c3:44'}];
      const ours = applyWrites(stored, builtWrites(row.stored, row.chosen, row.nodes));
      const native = applyWrites(stored, nativeWrites(row.nodes, row.chosen));

      expect(allowed(row.nodes, ours)).toEqual(allowed(row.nodes, native));
      expect(ours.filter((entry) => entry.mac === '02:7d:4a:91:c3:44')).toEqual([{cid: A, mac: '02:7d:4a:91:c3:44'}]);
    });

    it('adds before it deletes, so the client never has an empty zone, and never deletes what is not stored', () => {
      expect(buildZoneQueries(CLIENT, [A], [B, C], [A, B, C])).toEqual([
        {path: 'mws.zone', data: {cid: B, mac: CLIENT}},
        {path: 'mws.zone', data: {cid: C, mac: CLIENT}},
        {path: 'mws.zone', data: {cid: A, mac: CLIENT, no: true}},
      ]);
      expect(buildZoneQueries(CLIENT, [], [A, B, C], [A, B, C])).toEqual([]);
    });

    it('clears an entry for a node that is gone, whatever the choice', () => {
      expect(builtWrites([A, STALE], [A], [A, B, C])).toEqual([{cid: STALE, mac: CLIENT, no: true}]);
      expect(builtWrites([STALE], [B], [A, B, C])).toEqual([{cid: B, mac: CLIENT}, {cid: STALE, mac: CLIENT,
        no: true}]);
    });

    it('writes nothing when the choice equals the stored entries, whatever the order or case', () => {
      expect(buildZoneQueries(CLIENT, [A, B], [B, A], [A, B, C])).toEqual([]);
      expect(buildZoneQueries(CLIENT, [A.toUpperCase()], [A], [A, B, C])).toEqual([]);
    });

    it('throws on an empty choice, a bad cid and a chosen cid that is not a node', () => {
      expect(() => buildZoneQueries(CLIENT, [A], [], [A, B])).toThrow('choose at least one node');
      expect(() => buildZoneQueries(CLIENT, [], ['not-a-cid'], [A, B])).toThrow('invalid cid');
      expect(() => buildZoneQueries(CLIENT, [], [C], [A, B])).toThrow('unknown node');
    });
  });

  describe('band', () => {
    it('writes the native bodies: an index pins the band, "both" removes the entry', () => {
      expect(buildBandQueries(CLIENT, 'Bridge0', 'both', '2.4')).toEqual([
        {path: 'interface', data: {name: 'Bridge0', mac: {band: {mac: CLIENT, band: '0'}}}},
      ]);
      expect(buildBandQueries(CLIENT, 'Bridge0', 'both', '5')[0]?.data).toEqual({
        name: 'Bridge0',
        mac: {band: {mac: CLIENT, band: '1'}},
      });
      expect(buildBandQueries(CLIENT, 'Bridge0', '2.4', 'both')[0]?.data).toEqual({
        name: 'Bridge0',
        mac: {band: {mac: CLIENT, no: true}},
      });
    });

    it('writes one query to go from one band to the other, and none for no change', () => {
      expect(buildBandQueries(CLIENT, 'Bridge0', '2.4', '5')).toHaveLength(1);
      expect(buildBandQueries(CLIENT, 'Bridge0', '5', '5')).toEqual([]);
    });

    it('locks a 6 GHz pin and a bad segment id', () => {
      expect(() => buildBandQueries(CLIENT, 'Bridge0', 'other', 'both')).toThrow('band cannot be changed');
      expect(() => buildBandQueries(CLIENT, 'Bridge 0', 'both', '5')).toThrow('invalid segment');
    });
  });
});

function settingsOf(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: CLIENT,
    name: 'Laptop',
    fixedIp: null,
    lanNetworks: [{segment: 'Bridge0', description: 'Home', network: '192.168.1.0/24', address: '192.168.1.1'}],
    wifi: {
      nodes: [],
      availableNodes: [{cid: A, mac: null}, {cid: B, mac: null}],
      bands: [{segment: 'Bridge0', choice: '2.4'}, {segment: 'Bridge1', choice: 'other'}],
    },
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: 6,
    speedLimit: {kind: 'none'},
    schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: null}],
    policyIds: ['Policy0', 'Policy1'],
    readAt: 1,
    ...overrides,
  };
}

describe('validateClientChanges', () => {
  const codes = (changes: readonly ClientChange[], settings: ClientSettings = settingsOf()): string[] => {
    return validateClientChanges(changes, settings).map((issue) => `${issue.change}:${issue.code}`);
  };

  it.each(
    [
      {
        code: 'NAME_INVALID',
        change: {kind: 'name', name: '  '},
      },
      {
        code: 'NAME_INVALID',
        change: {kind: 'name', name: 'x'.repeat(65)},
      },
      {
        code: 'IP_INVALID',
        change: {kind: 'fixed-ip', ip: '192.168.1'},
      },
      {
        code: 'IP_OUTSIDE_SEGMENTS',
        change: {kind: 'fixed-ip', ip: '10.0.0.5'},
      },
      {
        code: 'IP_OUTSIDE_SEGMENTS',
        change: {kind: 'fixed-ip', ip: '192.168.1.1'},
      },
      {
        code: 'IP_OUTSIDE_SEGMENTS',
        change: {kind: 'fixed-ip', ip: '192.168.1.255'},
      },
      {
        code: 'NO_NODES',
        change: {kind: 'wifi-nodes', nodes: []},
      },
      {
        code: 'UNKNOWN_NODE',
        change: {kind: 'wifi-nodes', nodes: [C]},
      },
      {
        code: 'UNKNOWN_SEGMENT',
        change: {kind: 'wifi-band', segment: 'Bridge9', band: '5'},
      },
      {
        code: 'BAND_LOCKED',
        change: {kind: 'wifi-band', segment: 'Bridge1', band: '5'},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'wifi-band', segment: 'Bridge0', band: 'other'},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'port-forward', port: 80},
      },
      {
        code: 'PRIORITY_INVALID',
        change: {kind: 'priority', priority: 0},
      },
      {
        code: 'PRIORITY_INVALID',
        change: {kind: 'priority', priority: 8},
      },
      {
        code: 'PRIORITY_INVALID',
        change: {kind: 'priority', priority: 3.5},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'priority', priority: '3'},
      },
      {
        code: 'SPEED_INVALID',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 63}},
      },
      {
        code: 'SPEED_INVALID',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 2500001}},
      },
      {
        code: 'SPEED_INVALID',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64.5}},
      },
      {
        code: 'SPEED_INVALID',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 0}},
      },
      {
        code: 'SPEED_INVALID',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64, uploadKbps: 63}},
      },
      {
        code: 'SPEED_INVALID',
        change: {kind: 'speed-limit', limit: {kind: 'limited', schedule: 'schedule1'}},
      },
      {
        code: 'UNKNOWN_SCHEDULE',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64, schedule: 'schedule9'}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: null}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: '64'}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'speed-limit', limit: {kind: 'limited', schedule: 5}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'speed-limit', limit: {kind: 'some'}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'speed-limit', limit: 64},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'speed-limit'},
      },
      {
        code: 'UNKNOWN_SCHEDULE',
        change: {kind: 'access', access: {kind: 'schedule', id: 'schedule9'}},
      },
      {
        code: 'UNKNOWN_POLICY',
        change: {kind: 'access', access: {kind: 'policy', id: 'Policy9'}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'access', access: {kind: 'limited'}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'access', access: {kind: 'policy'}},
      },
      {
        code: 'UNKNOWN_CHANGE',
        change: {kind: 'access'},
      },
    ] as const,
  )('reports $code', ({code, change}) => {
    expect(codes([change as unknown as ClientChange])).toEqual([`0:${code}`]);
  });

  it('accepts a good set of changes, and a fixed address of the one network the client may use', () => {
    expect(codes([
      {kind: 'name', name: 'Desk'},
      {kind: 'fixed-ip', ip: '192.168.1.50'},
      {kind: 'fixed-ip', ip: null},
      {kind: 'wifi-nodes', nodes: [A]},
      {kind: 'wifi-nodes', nodes: 'all'},
      {kind: 'wifi-band', segment: 'Bridge0', band: 'both'},
      {kind: 'access', access: {kind: 'permit'}},
      {kind: 'access', access: {kind: 'deny'}},
      {kind: 'access', access: {kind: 'conform'}},
      {kind: 'access', access: {kind: 'policy', id: 'Policy1'}},
      {kind: 'access', access: {kind: 'schedule', id: 'schedule1'}},
      {kind: 'priority', priority: 1},
      {kind: 'priority', priority: 7},
      {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64}},
      {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 2500000, uploadKbps: 64, schedule: 'schedule1'}},
      {kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64, schedule: null}},
      {kind: 'speed-limit', limit: {kind: 'none'}},
    ])).toEqual([]);
  });

  describe('a speed limit that leaves a member out', () => {
    const limited = {kind: 'limited', downloadKbps: 5000, uploadKbps: 4000, schedule: 'schedule0'} as const;

    it('keeps what the settings hold, so a schedule alone can change over a limit', () => {
      const change: ClientChange = {kind: 'speed-limit', limit: {kind: 'limited', schedule: 'schedule1'}};

      expect(codes([change], settingsOf({speedLimit: limited}))).toEqual([]);
    });

    it.each(
      [
        {why: 'the upload', limit: {kind: 'limited', downloadKbps: 64, schedule: null}},
        {why: 'the schedule', limit: {kind: 'limited', downloadKbps: 64, uploadKbps: 64}},
        {why: 'the download', limit: {kind: 'limited', uploadKbps: 64, schedule: null}},
      ] as const,
    )('cannot, when the limit cannot be read: $why is left out', ({limit}) => {
      expect(codes([{kind: 'speed-limit', limit}], settingsOf({speedLimit: null}))).toEqual(['0:SPEED_UNREADABLE']);
    });

    it('can, when the limit cannot be read and every member is given', () => {
      const whole = {kind: 'limited', downloadKbps: 64, uploadKbps: 64, schedule: null} as const;

      expect(codes([{kind: 'speed-limit', limit: whole}], settingsOf({speedLimit: null}))).toEqual([]);
    });

    it('keeps a schedule that is not in the list, left out or named again, and refuses another one', () => {
      const own = {kind: 'limited', downloadKbps: 5000, uploadKbps: 5000, schedule: 'schedule9'} as const;
      const check = (limit: ClientChange): readonly string[] => codes([limit], settingsOf({speedLimit: own}));

      expect(check({kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 8000}})).toEqual([]);
      expect(check({kind: 'speed-limit', limit: own})).toEqual([]);
      expect(check({kind: 'speed-limit', limit: {...own, schedule: 'schedule8'}})).toEqual(['0:UNKNOWN_SCHEDULE']);
    });

    it('says which rate is wrong', () => {
      const issues = (limit: ClientChange): readonly unknown[] =>
        validateClientChanges([limit], settingsOf()).map(({part}) => part);

      expect(issues({kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 1}})).toEqual(['download']);
      expect(issues({kind: 'speed-limit', limit: {kind: 'limited', downloadKbps: 64, uploadKbps: 1}})).toEqual([
        'upload',
      ]);
    });
  });

  it('carries the networks with IP_OUTSIDE_SEGMENTS', () => {
    expect(validateClientChanges([{kind: 'fixed-ip', ip: '10.0.0.5'}], settingsOf())[0]?.networks).toEqual([
      '192.168.1.0/24',
    ]);
  });

  it.each(
    [
      {what: 'a Wi-Fi limit', change: {kind: 'wifi-nodes', nodes: 'all'}},
      {what: 'an access choice', change: {kind: 'access', access: {kind: 'deny'}}},
      {what: 'a priority', change: {kind: 'priority', priority: 3}},
      {what: 'a speed limit', change: {kind: 'speed-limit', limit: {kind: 'none'}}},
    ] as const,
  )('needs a name for $what, from the client or from a name change in the same apply', ({change}) => {
    const unnamed = settingsOf({name: null, wifi: null});

    expect(codes([change], unnamed)).toEqual(['0:NOT_REGISTERED']);
    expect(codes([{kind: 'name', name: 'Desk'}, change], unnamed)).toEqual([]);
    expect(codes([{kind: 'name', name: null}, change])).toEqual(['1:NOT_REGISTERED']);
  });
});

interface Device {
  known: Record<string, unknown>;
  dhcp: unknown;
  bands: unknown;
  zone: unknown;
  /** `show sc ip hotspot host`. */
  hotspotHosts: unknown;
  /** The client list: `show device-list`. */
  list: unknown;
  /** The rows of `host` in `show rc ip traffic-shape`: the limits, current. Not a list: the reply itself. */
  shape: unknown;
  schedule: unknown;
  policy: unknown;
}

function listRow(access: Record<string, unknown>): unknown {
  return {
    host: [{mac: CLIENT, name: 'Laptop', registered: true, access: 'permit', policy: '', schedule: '', ...access}],
  };
}

function clientRow(name: string | null): Client {
  return {mac: CLIENT, name} as Client;
}

function snapshotOf(name: string | null): ClientsSnapshot {
  return {clients: [clientRow(name)], extenders: [], source: 'device-list', issues: [], memory: 'off', readAt: 1};
}

function harness(initial: Partial<Device> = {}) {
  const device: Device = {
    known: {Laptop: {mac: CLIENT}},
    dhcp: {host: []},
    bands: macBands,
    zone,
    hotspotHosts: [],
    list: listRow({}),
    shape: [],
    schedule: schedules,
    policy: policies,
    ...initial,
  };
  let now = 1_000;
  const reads: RciQuery[][] = [];
  const writes: RciQuery[][] = [];
  const replies = vi.fn((queries: readonly RciQuery[]): unknown[] => queries.map(() => WRITE_OK));
  const memberNodes = [
    {cid: '1a2c405a-fabb-11ee-911a-2559b061cca4', mac: '02:7d:4a:91:c3:21'},
    {cid: 'b89c0078-ad47-11f0-9396-67006fcfba96', mac: '02:7d:4a:91:c3:32'},
  ];
  const readWifiNodes = vi.fn(() => Promise.resolve(memberNodes));
  const queue = vi.fn((queries: readonly RciQuery[]) => {
    reads.push([...queries]);

    const byPath: Record<string, unknown> = {
      'show.sc.known.host': device.known,
      'show.sc.ip.dhcp.host': device.dhcp,
      'show.interface': {Bridge0: bridge0},
      'show.sc.mws.zone': device.zone,
      'show.sc.interface': device.bands,
      'show.identification': identification,
      'show.sc.mws.wlan': wlan,
      'show.sc.ip.hotspot.host': device.hotspotHosts,
      'show.sc.schedule': device.schedule,
      'show.sc.ip.policy': device.policy,
      'show.rc.ip.traffic-shape': Array.isArray(device.shape) ? {host: device.shape} : device.shape,
      'show.device-list': device.list,
      'show.ip.hotspot': device.list,
    };

    return of(queries.map((query) => byPath[query.path]));
  });
  const execute = vi.fn((queries: readonly RciQuery[]) => {
    writes.push([...queries]);

    return of(replies(queries));
  });
  const refreshClients = vi.fn((): Promise<ClientsSnapshot> => Promise.resolve(snapshotOf('Laptop')));
  const listQuery = {path: 'show.device-list'} as RciQuery;
  const hostListQuery = vi.fn((): Promise<RciQuery> => Promise.resolve(listQuery));
  const deps = {
    rci: {queue, execute} as unknown as Pick<RciManager, 'queue' | 'execute'>,
    now: () => now,
    wifiSupport: () => true,
    readWifiNodes,
    clientIp: () => null,
    refreshClients,
    hostListQuery,
    hostAccessRow: (_snapshot: ClientsSnapshot, mac: string) => parseHostAccessRows(device.list).get(mac),
  };
  const apply = new ClientsApply(deps);

  return {
    apply,
    deps,
    hostListQuery,
    device,
    reads,
    writes,
    replies,
    readWifiNodes,
    execute,
    refreshClients,
    session: new AbortController().signal,
    advance: (ms: number): void => void (now += ms),
  };
}

const CLIENT_ZONE_A = '11111111-aaaa-4bbb-8ccc-0000000000c0';

describe('apply', () => {
  it('writes in the native order and saves once, in one batch', async () => {
    const test = harness();
    const result = await test.apply.apply(
      CLIENT,
      [
        {kind: 'wifi-nodes', nodes: [CLIENT_ZONE_A]},
        {kind: 'fixed-ip', ip: '192.168.1.50'},
        {kind: 'name', name: 'Desk'},
        {kind: 'wifi-band', segment: 'Bridge0', band: 'both'},
      ],
      test.session,
    );

    expect(test.writes).toHaveLength(1);
    expect(test.writes[0]?.map((query) => query.path)).toEqual([
      'interface',
      'known.host',
      'ip.dhcp.host',
      'mws.zone',
      'mws.zone',
      'mws.zone',
      'system.configuration.save',
    ]);
    expect(result).toMatchObject({kind: 'written', unconfirmed: [{change: 2, fields: ['name']}]});
  });

  it('returns the settings read before the write with the changes applied', async () => {
    const test = harness();
    const result = await test.apply.apply(
      CLIENT,
      [{kind: 'fixed-ip', ip: '192.168.1.50'}, {kind: 'wifi-band', segment: 'Bridge2', band: '5'}],
      test.session,
    );

    expect(result.kind).toBe('written');

    if (result.kind === 'written') {
      expect(result.settings).toMatchObject({name: 'Laptop', fixedIp: '192.168.1.50'});
      expect(result.settings.wifi?.bands).toEqual([{segment: 'Bridge0', choice: '2.4'}, {segment: 'Bridge2',
        choice: '5'}]);
    }
  });

  it('returns the Wi-Fi settings of a controller after a write that has no Wi-Fi change', async () => {
    const test = harness();
    const result = await test.apply.apply(CLIENT, [{kind: 'fixed-ip', ip: '192.168.1.50'}], test.session);

    expect(result.kind === 'written' && result.settings.wifi?.availableNodes).toHaveLength(3);
  });

  it('rejects with NOT_SAVED when the save is refused, and keeps what the device took', async () => {
    const test = harness();

    test.replies.mockImplementation((queries) =>
      queries.map((query) => query.path === SAVE.path ? ERROR_STATUS : WRITE_OK)
    );

    const error = await failure(test.apply.apply(CLIENT, [{kind: 'fixed-ip', ip: '192.168.1.50'}], test.session));

    expect(error).toBeInstanceOf(ClientWriteError);
    expect(error).toMatchObject({code: 'NOT_SAVED', failures: [{change: 'save'}]});
    expect(error.settings?.fixedIp).toBe('192.168.1.50');
    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: '192.168.1.50'});
  });

  it('fails only the change whose query got an error status', async () => {
    const test = harness();

    test.replies.mockImplementation((queries) =>
      queries.map((query) => query.path === 'ip.dhcp.host' ? ERROR_STATUS : WRITE_OK)
    );

    const error = await failure(test.apply.apply(
      CLIENT,
      [{kind: 'name', name: 'Desk'}, {kind: 'fixed-ip', ip: '192.168.1.50'}],
      test.session,
    ));

    expect(error).toMatchObject({code: 'REFUSED', failures: [{change: 1, message: 'rejected'}]});
    expect(error.settings).toMatchObject({name: 'Desk', fixedIp: null});
    expect(test.writes[0]?.at(-1)).toEqual(SAVE);
  });

  describe('when the device takes only some of the zone commands of one change', () => {
    const E1 = '1a2c405a-fabb-11ee-911a-2559b061cca4';
    const refuse = (cid: string) => (queries: readonly RciQuery[]) =>
      queries.map((query) => (query.data as {cid?: string} | undefined)?.cid === cid ? ERROR_STATUS : WRITE_OK);

    it('shows the entries that are left when a delete is refused', async () => {
      const test = harness();
      const stale = '11111111-aaaa-4bbb-8ccc-000000000002';

      test.replies.mockImplementation(refuse(stale));

      const error = await failure(test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: 'all'}], test.session));

      expect(error).toMatchObject({code: 'REFUSED', failures: [{change: 0}]});
      expect(error.settings?.wifi?.nodes).toEqual([stale]);
    });

    it('shows the node that was added when the delete that goes with it is refused', async () => {
      const test = harness();
      const stored = '11111111-aaaa-4bbb-8ccc-000000000001';

      test.replies.mockImplementation(refuse(stored));

      const error = await failure(
        test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: [E1]}], test.session),
      );

      expect(error.settings?.wifi?.nodes).toEqual(expect.arrayContaining([E1, stored]));
      expect(error.settings?.wifi?.nodes).not.toContain('11111111-aaaa-4bbb-8ccc-000000000002');
    });

    it('lets the next read show what was taken, as for a change that went through', async () => {
      const test = harness();

      test.replies.mockImplementation(refuse('11111111-aaaa-4bbb-8ccc-000000000002'));

      await failure(test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: 'all'}], test.session));

      await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({
        wifi: {nodes: ['11111111-aaaa-4bbb-8ccc-000000000002']},
      });
    });

    describe('with an entry for every node left', () => {
      const CONTROLLER = CLIENT_ZONE_A;
      const E2 = 'b89c0078-ad47-11f0-9396-67006fcfba96';
      const zoneOf = (...cids: string[]) => cids.map((cid) => ({mac: CLIENT, cid}));
      const deletes = (writes: readonly RciQuery[]): unknown[] =>
        writes.filter((query) => (query.data as {no?: boolean} | undefined)?.no === true).map((query) => query.data);

      it('sends the delete again with two nodes when the first save refused it', async () => {
        const test = harness({zone: zoneOf(CONTROLLER)});

        test.readWifiNodes.mockResolvedValue([{cid: E1, mac: '02:7d:4a:91:c3:21'}]);
        test.replies.mockImplementationOnce(refuse(CONTROLLER));

        const error = await failure(test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: [E1]}], test.session));

        expect(error.settings?.wifi?.nodes).toEqual(expect.arrayContaining([CONTROLLER, E1]));

        await test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: [E1]}], test.session);

        expect(deletes(test.writes[1] ?? [])).toEqual([{cid: CONTROLLER, mac: CLIENT, no: true}]);
      });

      it('sends the delete again with three nodes when the first save refused it', async () => {
        const test = harness({zone: zoneOf(E1)});

        test.replies.mockImplementationOnce(refuse(E1));

        const error = await failure(
          test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: [CONTROLLER, E2]}], test.session),
        );

        expect(error.settings?.wifi?.nodes).toHaveLength(3);

        await test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: [CONTROLLER, E2]}], test.session);

        expect(deletes(test.writes[1] ?? [])).toEqual([{cid: E1, mac: CLIENT, no: true}]);
      });

      it('shows no entry when the last one was deleted and the add was refused', async () => {
        const test = harness({zone: zoneOf(CONTROLLER)});

        test.readWifiNodes.mockResolvedValue([{cid: E1, mac: '02:7d:4a:91:c3:21'}]);
        test.replies.mockImplementationOnce(refuse(E1));

        const error = await failure(test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: [E1]}], test.session));

        expect(error.settings?.wifi?.nodes).toEqual([]);
      });
    });

    it('keeps the old band when the one command of a band change is refused', async () => {
      const test = harness();

      test.replies.mockImplementation((queries) =>
        queries.map((query) => query.path === 'interface' ? ERROR_STATUS : WRITE_OK)
      );

      const error = await failure(
        test.apply.apply(CLIENT, [{kind: 'wifi-band', segment: 'Bridge0', band: 'both'}], test.session),
      );

      expect(error.settings?.wifi?.bands).toContainEqual({segment: 'Bridge0', choice: '2.4'});
    });
  });

  it('runs two applies one after the other', async () => {
    const test = harness();
    const first = new Subject<unknown[]>();

    test.execute.mockImplementationOnce((queries) => {
      test.writes.push([...queries]);

      return first.asObservable();
    });

    const one = test.apply.apply(CLIENT, [{kind: 'name', name: 'One'}], test.session);
    const two = test.apply.apply(CLIENT, [{kind: 'name', name: 'Two'}], test.session);

    await vi.waitFor(() => expect(test.writes).toHaveLength(1));
    await Promise.resolve();

    expect(test.writes).toHaveLength(1);

    first.next([WRITE_OK, WRITE_OK]);

    await Promise.all([one, two]);

    expect(test.writes.map((batch) => batch[0]?.data)).toEqual([
      {mac: CLIENT, name: 'One'},
      {mac: CLIENT, name: 'Two'},
    ]);
  });

  it('does not start a client write aborted while waiting for its turn', async () => {
    const test = harness();
    const first = new Subject<unknown[]>();

    test.execute.mockImplementationOnce((queries) => {
      test.writes.push([...queries]);

      return first.asObservable();
    });

    const one = test.apply.apply(CLIENT, [{kind: 'name', name: 'One'}], test.session);
    const secondSignal = new AbortController();
    const two = test.apply.apply(
      CLIENT,
      [{kind: 'name', name: 'Two'}],
      test.session,
      secondSignal.signal,
    );
    const barrier = test.apply.apply('bad', [{kind: 'name', name: 'Three'}], test.session);

    await vi.waitFor(() => expect(test.writes).toHaveLength(1));

    const readsBeforeAbort = test.reads.length;
    const hostQueriesBeforeAbort = test.hostListQuery.mock.calls.length;

    secondSignal.abort();
    await expect(two).rejects.toMatchObject({name: 'AbortError'});

    first.next([WRITE_OK, WRITE_OK]);
    await one;
    await expect(barrier).rejects.toMatchObject({code: 'INVALID'});

    expect(test.hostListQuery).toHaveBeenCalledTimes(hostQueriesBeforeAbort);
    expect(test.reads).toHaveLength(readsBeforeAbort);
    expect(test.writes).toHaveLength(1);
  });

  it('sends nothing for changes the client already has', async () => {
    const test = harness();

    await expect(test.apply.apply(CLIENT, [{kind: 'name', name: 'Laptop'}], test.session)).resolves.toEqual({
      kind: 'unchanged',
    });
    await expect(test.apply.apply(CLIENT, [], test.session)).resolves.toEqual({kind: 'unchanged'});
    expect(test.execute).not.toHaveBeenCalled();
  });

  it('rejects invalid changes with their issues before anything is written', async () => {
    const test = harness();
    const error = await failure(test.apply.apply(CLIENT, [{kind: 'fixed-ip', ip: '10.0.0.5'}], test.session));

    expect(error).toMatchObject({code: 'INVALID', issues: [{change: 0, code: 'IP_OUTSIDE_SEGMENTS'}]});
    expect(test.execute).not.toHaveBeenCalled();
  });

  it('registers the client and limits its nodes in one apply', async () => {
    const test = harness({known: {}});
    const result = await test.apply.apply(
      CLIENT,
      [{kind: 'name', name: 'Desk'}, {kind: 'wifi-nodes', nodes: [CLIENT_ZONE_A]}],
      test.session,
    );

    expect(result.kind).toBe('written');
    expect(test.writes[0]?.map((query) => query.path)).toEqual([
      'known.host',
      'mws.zone',
      'mws.zone',
      'mws.zone',
      'system.configuration.save',
    ]);
  });

  it('rejects a Wi-Fi limit on a device that is not an MWS controller with UNSUPPORTED', async () => {
    const test = harness();
    const noWifi = new ClientsApply({
      rci: {
        queue: vi.fn((queries: readonly RciQuery[]) =>
          of(queries.map((query) => query.path === 'show.sc.known.host' ? {Laptop: {mac: CLIENT}} : {}))
        ),
        execute: test.execute,
      } as never,
      now: () => 1,
      wifiSupport: () => false,
      readWifiNodes: () => Promise.resolve(null),
      clientIp: () => null,
      refreshClients: test.refreshClients,
      hostListQuery: test.deps.hostListQuery,
      hostAccessRow: test.deps.hostAccessRow,
    });

    await expect(noWifi.apply(CLIENT, [{kind: 'wifi-nodes', nodes: 'all'}], test.session)).rejects.toMatchObject({
      code: 'UNSUPPORTED',
    });
    expect(test.execute).not.toHaveBeenCalled();
  });

  it('rejects with NO_ANSWER when the write cannot be sent', async () => {
    const test = harness();

    test.execute.mockImplementationOnce(() => throwError(() => new Error('offline')));

    await expect(test.apply.apply(CLIENT, [{kind: 'name', name: 'Desk'}], test.session)).rejects.toMatchObject({
      code: 'NO_ANSWER',
    });
  });

  it('saves again with save(), and rejects with NOT_SAVED when that is refused too', async () => {
    const test = harness();

    await expect(test.apply.save(test.session)).resolves.toBeUndefined();

    test.replies.mockReturnValueOnce([ERROR_STATUS]);

    await expect(test.apply.save(test.session)).rejects.toMatchObject({code: 'NOT_SAVED'});
  });
});

describe('read-back after a write', () => {
  it('reports a name the client list does not show as unconfirmed', async () => {
    const test = harness();

    test.refreshClients.mockResolvedValueOnce(snapshotOf(null));

    const result = await test.apply.apply(CLIENT, [{kind: 'name', name: 'Desk'}], test.session);

    expect(result).toMatchObject({kind: 'written', unconfirmed: [{change: 0, fields: ['name']}]});
  });

  it('does not report a name it did not write as unconfirmed', async () => {
    const test = harness();

    test.refreshClients.mockResolvedValueOnce(snapshotOf(null));

    const result = await test.apply.apply(
      CLIENT,
      [{kind: 'name', name: 'Laptop'}, {kind: 'fixed-ip', ip: '192.168.1.50'}],
      test.session,
    );

    expect(result).toMatchObject({kind: 'written', unconfirmed: []});
  });

  it('shows every node after choosing all of them in another letter case', async () => {
    const test = harness();
    const nodes = [
      '11111111-aaaa-4bbb-8ccc-0000000000c0',
      '1a2c405a-fabb-11ee-911a-2559b061cca4',
      'b89c0078-ad47-11f0-9396-67006fcfba96',
    ];

    await test.apply.apply(CLIENT, [{kind: 'wifi-nodes', nodes: nodes.map((cid) => cid.toUpperCase())}], test.session);

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({wifi: {nodes: []}});
  });

  it('reports a name missing from the client list as unconfirmed, and a forgotten one as confirmed', async () => {
    const test = harness();

    test.refreshClients.mockResolvedValue({...snapshotOf(null), clients: []});

    await expect(test.apply.apply(CLIENT, [{kind: 'name', name: 'Desk'}], test.session)).resolves.toMatchObject({
      unconfirmed: [{change: 0, fields: ['name']}],
    });
    await expect(test.apply.apply(CLIENT, [{kind: 'name', name: null}], test.session)).resolves.toMatchObject({
      kind: 'written',
      unconfirmed: [],
    });
  });

  it('never reads show sc again to confirm: a stale answer cannot make a write unconfirmed', async () => {
    const test = harness();

    test.refreshClients.mockResolvedValueOnce(snapshotOf('Desk'));

    const result = await test.apply.apply(
      CLIENT,
      [{kind: 'name', name: 'Desk'}, {kind: 'fixed-ip', ip: '192.168.1.50'}],
      test.session,
    );
    const readsBefore = test.reads.length;

    expect(result).toMatchObject({kind: 'written', unconfirmed: []});
    expect(readsBefore).toBe(1);
  });

  it('reports written-not-reread when the client list cannot be read', async () => {
    const test = harness();
    const offline = new Error('offline');

    test.refreshClients.mockRejectedValueOnce(offline);

    await expect(test.apply.apply(CLIENT, [{kind: 'name', name: 'Desk'}], test.session)).resolves.toMatchObject({
      kind: 'written-not-reread',
      error: offline,
      settings: {name: 'Desk'},
    });
  });

  it('shows the written fixed address over a stale show sc for 120 s, and drops it when show sc agrees', async () => {
    const test = harness();

    await test.apply.apply(CLIENT, [{kind: 'fixed-ip', ip: '192.168.1.50'}], test.session);

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: '192.168.1.50'});

    test.advance(60_000);

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: '192.168.1.50'});

    test.device.dhcp = {host: [{mac: CLIENT, ip: '192.168.1.50'}]};

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: '192.168.1.50'});

    test.device.dhcp = {host: [{mac: CLIENT, ip: '192.168.1.77'}]};

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: '192.168.1.77'});
  });

  it('shows what show sc says again once 120 s are over', async () => {
    const test = harness();

    await test.apply.apply(CLIENT, [{kind: 'fixed-ip', ip: '192.168.1.50'}], test.session);

    test.advance(120_000);

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: null});
  });

  it('forgets everything a session wrote when the session is reset', async () => {
    const test = harness();

    await test.apply.apply(CLIENT, [{kind: 'fixed-ip', ip: '192.168.1.50'}], test.session);

    test.apply.reset();

    await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: null});
  });

  describe('a removed name takes the fixed address with it', () => {
    type Harness = ReturnType<typeof harness>;

    const FIXED = {host: [{mac: CLIENT, ip: '192.168.1.50'}]};
    const REMOVE_NAME: ClientChange = {kind: 'name', name: null};
    const written = (test: Harness): string[] => (test.writes[0] ?? []).map((query) => query.path);
    const refuse = (test: Harness, path: string): void => {
      test.replies.mockImplementation((queries) =>
        queries.map((query) => query.path === path ? ERROR_STATUS : WRITE_OK)
      );
    };

    it('releases the address in the same batch, after the name', async () => {
      const test = harness({dhcp: FIXED});

      test.refreshClients.mockResolvedValue(snapshotOf(null));

      const result = await test.apply.apply(CLIENT, [REMOVE_NAME], test.session);

      expect(test.writes[0]).toEqual([
        {path: 'known.host', data: {mac: CLIENT, no: true}},
        {path: 'ip.dhcp.host', data: {mac: CLIENT, no: true}},
        SAVE,
      ]);
      expect(result).toMatchObject({kind: 'written', settings: {name: null, fixedIp: null}, unconfirmed: []});
    });

    it('writes nothing more for a client with no address', async () => {
      const test = harness();

      await test.apply.apply(CLIENT, [REMOVE_NAME], test.session);

      expect(written(test)).toEqual(['known.host', SAVE.path]);
    });

    it('keeps the address of a client that has no name to remove', async () => {
      const test = harness({known: {}, dhcp: FIXED});

      await expect(test.apply.apply(CLIENT, [REMOVE_NAME], test.session)).resolves.toEqual({kind: 'unchanged'});
      expect(test.writes).toEqual([]);
    });

    it.each(
      [
        {
          why: 'a new address',
          fixed: {kind: 'fixed-ip', ip: '192.168.1.60'},
          paths: ['known.host', 'ip.dhcp.host'],
          ip: '192.168.1.60',
        },
        {
          why: 'a release',
          fixed: {kind: 'fixed-ip', ip: null},
          paths: ['known.host', 'ip.dhcp.host'],
          ip: null,
        },
      ] as const,
    )('lets $why named in the same call decide, with no second write', async ({fixed, paths, ip}) => {
      const test = harness({dhcp: FIXED});
      const result = await test.apply.apply(CLIENT, [REMOVE_NAME, fixed], test.session);

      expect(written(test)).toEqual([...paths, SAVE.path]);
      expect(result).toMatchObject({settings: {name: null, fixedIp: ip}});
    });

    it('keeps the address when the last name change of the call gives the client a name', async () => {
      const test = harness({dhcp: FIXED});

      await test.apply.apply(CLIENT, [REMOVE_NAME, {kind: 'name', name: 'Desk'}], test.session);

      expect(written(test)).not.toContain('ip.dhcp.host');
    });

    it('shows the address as gone while show sc still lists it, and drops that when show sc agrees', async () => {
      const test = harness({dhcp: FIXED});

      await test.apply.apply(CLIENT, [REMOVE_NAME], test.session);

      await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({name: null, fixedIp: null});

      test.advance(120_000);

      await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({fixedIp: '192.168.1.50'});
    });

    it('reports a refused release on the name change, and shows the name gone and the address kept', async () => {
      const test = harness({dhcp: FIXED});

      refuse(test, 'ip.dhcp.host');

      const error = await failure(test.apply.apply(CLIENT, [REMOVE_NAME], test.session));

      expect(error).toMatchObject({
        code: 'REFUSED',
        failures: [{change: 0, message: 'rejected'}],
        settings: {name: null, fixedIp: '192.168.1.50'},
      });
      await expect(test.apply.settings(CLIENT, test.session)).resolves.toMatchObject({
        name: null,
        fixedIp: '192.168.1.50',
      });
    });

    it('reports a refused name removal, and shows the name kept and the address gone', async () => {
      const test = harness({dhcp: FIXED});

      refuse(test, 'known.host');

      const error = await failure(test.apply.apply(CLIENT, [REMOVE_NAME], test.session));

      expect(error).toMatchObject({
        code: 'REFUSED',
        failures: [{change: 0}],
        settings: {name: 'Laptop', fixedIp: null},
      });
    });
  });
});

describe('settings', () => {
  it('rejects an invalid MAC and a read the device did not answer', async () => {
    const test = harness();

    await expect(test.apply.settings('bad', test.session)).rejects.toMatchObject({code: 'INVALID_MAC'});

    const refusing = new ClientsApply({
      rci: {queue: () => throwError(() => new Error('offline')), execute: test.execute} as never,
      now: () => 1,
      wifiSupport: () => false,
      readWifiNodes: () => Promise.resolve(null),
      clientIp: () => null,
      refreshClients: test.refreshClients,
      hostListQuery: test.deps.hostListQuery,
      hostAccessRow: test.deps.hostAccessRow,
    });

    await expect(refusing.settings(CLIENT, test.session)).rejects.toMatchObject({code: 'NO_ANSWER'});
  });

  it('asks for the Wi-Fi replies only on an MWS controller', async () => {
    const test = harness();

    await test.apply.settings(CLIENT, test.session);

    expect(test.reads[0]?.map((query) => query.path)).toEqual([
      'show.sc.known.host',
      'show.sc.ip.dhcp.host',
      'show.interface',
      'show.sc.ip.hotspot.host',
      'show.sc.schedule',
      'show.sc.ip.policy',
      'show.rc.ip.traffic-shape',
      'show.device-list',
      'show.sc.mws.zone',
      'show.sc.interface',
      'show.identification',
      'show.sc.mws.wlan',
    ]);
    expect(test.readWifiNodes).toHaveBeenCalledOnce();
  });
});

describe('internet access', () => {
  type Harness = ReturnType<typeof harness>;

  /** What the client list shows when the apply reads it again after its write. */
  const listAfterWrite = (test: Harness, access: Record<string, unknown>): void => {
    test.refreshClients.mockImplementationOnce(() => {
      test.device.list = listRow(access);

      return Promise.resolve(snapshotOf('Laptop'));
    });
  };
  const accessOf = (test: Harness): Promise<ClientAccess | null> => {
    return test.apply.settings(CLIENT, test.session).then(({access}) => access);
  };
  const savedRow = (row: Record<string, unknown>): unknown[] => [{mac: CLIENT, ...row}];
  const CONFORM_ROW = savedRow({access: 'permit', permit: true, schedule: 'schedule0', conform: true});
  const DENY_ROW = savedRow({access: 'deny', permit: false, deny: true});
  const REFUSED = {status: [{status: 'error', code: '1', message: 'no'}]};

  it('writes an access as one ip hotspot host row and saves', async () => {
    const test = harness();

    await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'schedule', id: 'schedule1'}}], test.session);

    expect(test.writes).toEqual([[
      {
        path: 'ip.hotspot.host',
        data: {mac: CLIENT, permit: true, conform: {no: true}, policy: {no: true}, schedule: 'schedule1'},
      },
      SAVE,
    ]]);
  });

  it('writes the access after the fixed address and before the Wi-Fi nodes', async () => {
    const test = harness();

    await test.apply.apply(
      CLIENT,
      [
        {kind: 'wifi-nodes', nodes: [CLIENT_ZONE_A]},
        {kind: 'access', access: {kind: 'deny'}},
        {kind: 'fixed-ip', ip: '192.168.1.50'},
        {kind: 'name', name: 'Desk'},
      ],
      test.session,
    );

    expect(test.writes[0]?.map((query) => query.path)).toEqual([
      'known.host',
      'ip.dhcp.host',
      'ip.hotspot.host',
      'mws.zone',
      'mws.zone',
      'mws.zone',
      'system.configuration.save',
    ]);
  });

  it('writes the name of a client that has none first, in the same call', async () => {
    const test = harness({known: {}});
    const result = await test.apply.apply(
      CLIENT,
      [{kind: 'access', access: {kind: 'deny'}}, {kind: 'name', name: 'Desk'}],
      test.session,
    );

    expect(test.writes[0]?.map((query) => query.path)).toEqual(['known.host', 'ip.hotspot.host', SAVE.path]);
    expect(result).toMatchObject({kind: 'written', settings: {name: 'Desk', access: {kind: 'deny'}}});
  });

  it('rejects an access for a client without a name before anything is written', async () => {
    const test = harness({known: {}});
    const error = await failure(
      test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'deny'}}], test.session),
    );

    expect(error).toMatchObject({code: 'INVALID', issues: [{change: 0, code: 'NOT_REGISTERED'}]});
    expect(test.execute).not.toHaveBeenCalled();
  });

  it('reads a client without a name as following its segment, which a name and an access then change', async () => {
    const test = harness({known: {}});

    await expect(accessOf(test)).resolves.toEqual({kind: 'conform'});
  });

  it('writes the choice again when the client already shows it, as the display cannot tell conform apart', async () => {
    const test = harness();

    await expect(test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'permit'}}], test.session)).resolves
      .toMatchObject({kind: 'written'});
    expect(test.execute).toHaveBeenCalledOnce();
  });

  it.each(
    [
      {why: 'no internet', list: {access: 'deny'}, access: {kind: 'deny'}},
      {why: 'the same user policy', list: {policy: 'Policy0'}, access: {kind: 'policy', id: 'Policy0'}},
    ] as const,
  )('writes nothing when the list shows $why with nothing else left in the row', async ({list, access}) => {
    const test = harness({list: listRow(list)});

    await expect(test.apply.apply(CLIENT, [{kind: 'access', access}], test.session)).resolves.toEqual({
      kind: 'unchanged',
    });
    expect(test.execute).not.toHaveBeenCalled();
  });

  it.each(
    [
      {
        why: 'a schedule next to the same policy',
        list: {policy: 'Policy0', schedule: 'schedule0'},
        access: {kind: 'policy', id: 'Policy0'},
      },
      {
        why: 'a policy next to no internet',
        list: {access: 'deny', policy: 'Policy0'},
        access: {kind: 'deny'},
      },
      {
        why: 'another policy',
        list: {policy: 'Policy1'},
        access: {kind: 'policy', id: 'Policy0'},
      },
    ] as const,
  )('still writes $access.kind when the row has $why', async ({list, access}) => {
    const test = harness({list: listRow(list)});

    await test.apply.apply(CLIENT, [{kind: 'access', access}], test.session);

    expect(test.execute).toHaveBeenCalledOnce();
  });

  it('returns the settings with the access written, and the stored schedule it leaves', async () => {
    const test = harness({list: listRow({schedule: 'schedule0'})});
    const result = await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

    expect(result).toMatchObject({kind: 'written', settings: {access: {kind: 'conform'}, storedSchedule: 'schedule0'}});
  });

  it('writes two access changes of one call in order, and the last one counts', async () => {
    const test = harness();

    listAfterWrite(test, {policy: 'Policy1'});

    const result = await test.apply.apply(
      CLIENT,
      [{kind: 'access', access: {kind: 'deny'}}, {kind: 'access', access: {kind: 'policy', id: 'Policy1'}}],
      test.session,
    );

    expect(test.writes[0]?.map((query) => query.data)).toEqual([
      expect.objectContaining({deny: true}),
      expect.objectContaining({permit: true, policy: 'Policy1'}),
      undefined,
    ]);
    expect(result).toMatchObject({
      settings: {access: {kind: 'policy', id: 'Policy1'}},
      unconfirmed: [],
    });
  });

  it('checks the last of two access changes against the list, not the first', async () => {
    const test = harness();

    listAfterWrite(test, {access: 'deny'});

    await expect(
      test.apply.apply(
        CLIENT,
        [{kind: 'access', access: {kind: 'deny'}}, {kind: 'access', access: {kind: 'policy', id: 'Policy1'}}],
        test.session,
      ),
    ).resolves.toMatchObject({unconfirmed: [{change: 1, fields: ['access']}]});
  });

  describe('read back', () => {
    const changed = [{change: 0, fields: ['access']}];

    it.each(
      [
        {why: 'no internet is shown', list: {access: 'deny'}, unconfirmed: []},
        {why: 'no internet is not shown', list: {}, unconfirmed: changed},
      ] as const,
    )('says $unconfirmed when $why', async ({list, unconfirmed}) => {
      const test = harness();

      listAfterWrite(test, list);

      await expect(test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'deny'}}], test.session)).resolves
        .toMatchObject({kind: 'written', unconfirmed});
    });

    it('says unconfirmed when the client list has no row for the client after the write', async () => {
      const test = harness();

      test.refreshClients.mockImplementationOnce(() => {
        test.device.list = {host: []};

        return Promise.resolve(snapshotOf('Laptop'));
      });

      await expect(test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'deny'}}], test.session)).resolves
        .toMatchObject({unconfirmed: changed});
    });
  });

  describe('outside the hours of a schedule', () => {
    it('shows the schedule that was written, though the list calls the client denied', async () => {
      const test = harness({list: listRow({access: 'deny'}), hotspotHosts: DENY_ROW});

      listAfterWrite(test, {access: 'deny', schedule: 'schedule0'});

      const result = await test.apply.apply(
        CLIENT,
        [{kind: 'access', access: {kind: 'schedule', id: 'schedule0'}}],
        test.session,
      );

      expect(result).toMatchObject({kind: 'written', unconfirmed: [], settings: {access: {kind: 'schedule'}}});

      // The saved configuration still says deny for a while; what was written is shown over it.
      await expect(accessOf(test)).resolves.toEqual({kind: 'schedule', id: 'schedule0'});

      test.device.hotspotHosts = savedRow({access: 'permit', permit: true, schedule: 'schedule0'});

      await expect(accessOf(test)).resolves.toEqual({kind: 'schedule', id: 'schedule0'});
    });

    it('shows a block set elsewhere as no internet once the saved configuration says it', async () => {
      const test = harness({
        list: listRow({access: 'deny', schedule: 'schedule0'}),
        hotspotHosts: savedRow({access: 'deny', deny: true, schedule: 'schedule0'}),
      });

      await expect(accessOf(test)).resolves.toEqual({kind: 'deny'});
    });
  });

  it('fails only a refused access, does not remember it, and does not call it unconfirmed', async () => {
    const test = harness();

    test.replies.mockImplementation((queries) =>
      queries.map((query) => query.path === 'ip.hotspot.host' ? ERROR_STATUS : WRITE_OK)
    );

    const error = await failure(test.apply.apply(
      CLIENT,
      [{kind: 'fixed-ip', ip: '192.168.1.50'}, {kind: 'access', access: {kind: 'deny'}}],
      test.session,
    ));

    expect(error).toMatchObject({code: 'REFUSED', failures: [{change: 1, message: 'rejected'}], unconfirmed: []});
    expect(error.settings).toMatchObject({fixedIp: '192.168.1.50', access: {kind: 'permit'}});
    await expect(accessOf(test)).resolves.toEqual({kind: 'permit'});
  });

  describe('after a refused access', () => {
    const refuse = (test: Harness): void => {
      test.replies.mockImplementation((queries) =>
        queries.map((query) => query.path === 'ip.hotspot.host' ? ERROR_STATUS : WRITE_OK)
      );
    };

    it.each(
      [
        {why: 'the list now shows the default policy', after: {}, access: {kind: 'permit'}},
        {why: 'the list still shows no internet', after: {access: 'deny'}, access: {kind: 'deny'}},
      ] as const,
    )('says what the list shows when $why', async ({after, access}) => {
      const test = harness({list: listRow({access: 'deny'}), hotspotHosts: DENY_ROW});

      refuse(test);
      listAfterWrite(test, after);

      const error = await failure(test.apply.apply(
        CLIENT,
        [{kind: 'access', access: {kind: 'schedule', id: 'schedule0'}}],
        test.session,
      ));

      expect(error.settings?.access).toEqual(access);
      expect(error.unconfirmed).toEqual([]);
    });

    it.each(
      [
        {why: 'has no row for the client', reread: () => Promise.resolve(snapshotOf('Laptop')), list: {host: []}},
        {why: 'cannot be read', reread: () => Promise.reject(new Error('no answer')), list: undefined},
      ],
    )('says the access is unknown when the client list $why', async ({reread, list}) => {
      const test = harness({list: listRow({access: 'deny'}), hotspotHosts: DENY_ROW});

      refuse(test);
      test.refreshClients.mockImplementationOnce(() => {
        if (list !== undefined) {
          test.device.list = list;
        }

        return reread();
      });

      const error = await failure(test.apply.apply(
        CLIENT,
        [{kind: 'access', access: {kind: 'schedule', id: 'schedule0'}}],
        test.session,
      ));

      expect(error.settings?.access).toBeNull();
    });
  });

  describe('while the saved configuration lags', () => {
    it('shows "as the segment" over a saved configuration without conform until it agrees', async () => {
      const test = harness({list: listRow({schedule: 'schedule0'})});

      await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

      await expect(accessOf(test)).resolves.toEqual({kind: 'conform'});

      test.device.hotspotHosts = CONFORM_ROW;

      await expect(accessOf(test)).resolves.toEqual({kind: 'conform'});

      test.device.hotspotHosts = [];

      await expect(accessOf(test)).resolves.toEqual({kind: 'schedule', id: 'schedule0'});
    });

    it('shows another choice over a saved configuration that still says conform', async () => {
      const test = harness({list: listRow({schedule: 'schedule0'}), hotspotHosts: CONFORM_ROW});

      await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'schedule', id: 'schedule1'}}], test.session);

      test.device.list = listRow({schedule: 'schedule1'});

      await expect(accessOf(test)).resolves.toEqual({kind: 'schedule', id: 'schedule1'});
    });

    it('lets two changes in a row each replace the other, and the last one stand', async () => {
      const test = harness({list: listRow({schedule: 'schedule0'})});

      await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

      const second = await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'permit'}}], test.session);

      test.device.list = listRow({});

      expect(second).toMatchObject({settings: {access: {kind: 'permit'}, storedSchedule: null}});
      expect(test.writes).toHaveLength(2);
      expect(test.writes[1]?.[0]?.data).toMatchObject({permit: true, schedule: {no: true}});
      await expect(accessOf(test)).resolves.toEqual({kind: 'permit'});
    });

    it('forgets what it remembered of the access when a later write got no answer', async () => {
      const test = harness();

      await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

      test.execute.mockReturnValueOnce(throwError(() => new Error('lost')));

      await expect(failure(test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'permit'}}], test.session)))
        .resolves.toMatchObject({code: 'NO_ANSWER'});

      // The default policy reached the device after all: its saved row has no conform.
      test.device.hotspotHosts = savedRow({access: 'permit', permit: true});

      await expect(accessOf(test)).resolves.toEqual({kind: 'permit'});
    });

    it('does not mix the two sides of a write into a read that was open while the write ran', async () => {
      const test = harness({list: listRow({schedule: 'schedule0'}), hotspotHosts: CONFORM_ROW});
      const queue = test.deps.rci.queue as unknown as Mock;
      const original = queue.getMockImplementation() as (queries: readonly RciQuery[]) => Observable<unknown>;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });

      // The first read gets its replies from before the write and delivers them after it.
      queue.mockImplementationOnce((queries: readonly RciQuery[]) => {
        const replies = firstValueFrom(original(queries));

        return from(gate.then(() => replies));
      });

      const read = test.apply.settings(CLIENT, test.session);

      listAfterWrite(test, {access: 'deny'});

      await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'deny'}}], test.session);

      release();

      await expect(read).resolves.toMatchObject({access: {kind: 'deny'}});
    });
  });

  it('shows a choice made on the policies page over a saved configuration that still says conform', async () => {
    const test = harness();

    await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

    test.apply.accessWrittenElsewhere(CLIENT.toUpperCase(), {kind: 'permit'});

    await expect(accessOf(test)).resolves.toEqual({kind: 'permit'});

    test.apply.accessWrittenElsewhere(CLIENT, {kind: 'conform'});

    await expect(accessOf(test)).resolves.toEqual({kind: 'conform'});
  });

  it('forgets what it knew of a client whose policies page write got no answer', async () => {
    const test = harness();

    await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

    test.apply.accessWrittenElsewhere(CLIENT, null);

    await expect(accessOf(test)).resolves.toEqual({kind: 'permit'});
  });

  it.each(
    [
      {name: 'a policy', row: {policy: 'Policy1'}, access: {kind: 'policy', id: 'Policy1'}},
      {name: 'no internet', row: {access: 'deny'}, access: {kind: 'deny'}},
    ] as const,
  )('shows $name set on the policies page right after "as the segment" from here', async ({row, access}) => {
    const test = harness({list: listRow({schedule: 'schedule0'})});

    await test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'conform'}}], test.session);

    test.device.list = listRow(row);

    await expect(accessOf(test)).resolves.toEqual(access);
  });

  describe('when show sc ip hotspot host is refused', () => {
    it('still reads and writes the name, and does not know what the saved row would say', async () => {
      const test = harness({hotspotHosts: REFUSED});

      await expect(accessOf(test)).resolves.toBeNull();
      await expect(test.apply.apply(CLIENT, [{kind: 'name', name: 'Desk'}], test.session)).resolves
        .toMatchObject({kind: 'written', settings: {name: 'Desk'}});
    });

    it('still writes an access', async () => {
      const test = harness({hotspotHosts: REFUSED});

      await expect(test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'deny'}}], test.session)).resolves
        .toMatchObject({kind: 'written', settings: {access: {kind: 'deny'}}});
    });
  });

  describe('on firmware without show device-list', () => {
    const bare = (access: string = 'permit'): unknown => ({host: [{mac: CLIENT, access}]});
    const onFallback = (initial: Partial<Device>): Harness => {
      const test = harness(initial);

      test.hostListQuery.mockResolvedValue({path: 'show.ip.hotspot'});

      return test;
    };

    it('asks show ip hotspot, not show device-list', async () => {
      const test = onFallback({list: bare()});

      await test.apply.settings(CLIENT, test.session);

      expect(test.reads[0]?.map((query) => query.path)).toContain('show.ip.hotspot');
      expect(test.reads[0]?.map((query) => query.path)).not.toContain('show.device-list');
    });

    it.each(
      [
        {
          why: 'the client has no saved row',
          saved: [],
          access: {kind: 'permit'},
        },
        {
          why: 'the saved row says conform',
          saved: CONFORM_ROW,
          access: {kind: 'conform'},
        },
        {
          why: 'the saved row has a policy',
          saved: savedRow({access: 'permit', permit: true, policy: 'Policy1'}),
          access: {kind: 'policy', id: 'Policy1'},
        },
        {
          why: 'the saved row has a schedule',
          saved: savedRow({access: 'permit', permit: true, schedule: 'schedule1'}),
          access: {kind: 'schedule', id: 'schedule1'},
        },
        {
          why: 'the saved row cannot be read',
          saved: REFUSED,
          access: null,
        },
      ] as const,
    )('reads the access from the saved row when $why', async ({saved, access}) => {
      const test = onFallback({list: bare(), hotspotHosts: saved});

      await expect(accessOf(test)).resolves.toEqual(access);
    });

    it('reads no internet from the list alone', async () => {
      const test = onFallback({list: bare('deny'), hotspotHosts: REFUSED});

      await expect(accessOf(test)).resolves.toEqual({kind: 'deny'});
    });

    it('writes an access and shows it', async () => {
      const test = onFallback({list: bare()});

      await expect(test.apply.apply(CLIENT, [{kind: 'access', access: {kind: 'deny'}}], test.session)).resolves
        .toMatchObject({kind: 'written', settings: {access: {kind: 'deny'}}});
    });
  });
});

describe('priority and speed limit', () => {
  type Harness = ReturnType<typeof harness>;

  const listed = (priority: unknown, shape?: unknown): Record<string, unknown> => ({
    priority,
    ...(shape === undefined ? {} : {'traffic-shape': shape}),
  });
  /** What the client list shows when the apply reads it again after its write. */
  const listAfterWrite = (test: Harness, row: Record<string, unknown>): void => {
    test.refreshClients.mockImplementationOnce(() => {
      test.device.list = listRow(row);

      return Promise.resolve(snapshotOf('Laptop'));
    });
  };
  const settingsNow = (test: Harness): Promise<ClientSettings> => test.apply.settings(CLIENT, test.session);
  const row = (rest: Record<string, unknown>): Record<string, unknown> => ({mac: CLIENT, ...rest});
  const speed = (limit: ClientSpeedLimitChange): ClientChange => ({kind: 'speed-limit', limit});
  const limitedTo = (downloadKbps: number): ClientChange => speed({kind: 'limited', downloadKbps});
  const refuseLimit = (test: Harness, kept?: unknown): void => {
    test.replies.mockImplementation((queries) =>
      queries.map((query) => {
        if (query.path !== 'ip.traffic-shape.host') {
          return WRITE_OK;
        }

        if (kept !== undefined) {
          test.device.shape = kept;
        }

        return ERROR_STATUS;
      })
    );
  };

  it('reads the priority from the client list and the limit from show rc, which is not the list', async () => {
    const test = harness({
      list: listRow(listed(4, {rx: 5000, tx: 10000, mode: 'mac', schedule: ''})),
      shape: [row({rate: 8000, schedule: 'schedule0'})],
    });
    const bare = harness();

    await expect(settingsNow(test)).resolves.toMatchObject({
      priority: 4,
      speedLimit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: 'schedule0'},
    });
    await expect(settingsNow(bare)).resolves.toMatchObject({priority: null, speedLimit: {kind: 'none'}});
  });

  it('writes the priority, then the limit, after the access and before the Wi-Fi nodes', async () => {
    const test = harness({list: listRow(listed(6))});

    await test.apply.apply(
      CLIENT,
      [
        {kind: 'wifi-nodes', nodes: [CLIENT_ZONE_A]},
        limitedTo(2000),
        {kind: 'priority', priority: 3},
        {kind: 'access', access: {kind: 'deny'}},
      ],
      test.session,
    );

    expect(test.writes[0]?.map(({path}) => path)).toEqual([
      'ip.hotspot.host',
      'ip.hotspot.host',
      'ip.traffic-shape.host',
      'mws.zone',
      'mws.zone',
      'mws.zone',
      SAVE.path,
    ]);
    expect(test.writes[0]?.slice(1, 3).map(({data}) => data)).toEqual([
      {mac: CLIENT, priority: 3},
      {mac: CLIENT, rate: 2000},
    ]);
  });

  it('writes nothing else for a priority or a limit: not the access, the schedule or the other one', async () => {
    const test = harness({list: listRow({schedule: 'schedule0', ...listed(4)})});

    await test.apply.apply(CLIENT, [{kind: 'priority', priority: 2}], test.session);
    await test.apply.apply(CLIENT, [limitedTo(500)], test.session);

    expect(test.writes).toEqual([
      [{path: 'ip.hotspot.host', data: {mac: CLIENT, priority: 2}}, SAVE],
      [{path: 'ip.traffic-shape.host', data: {mac: CLIENT, rate: 500}}, SAVE],
    ]);
  });

  it.each([{kind: 'priority', priority: 2}, limitedTo(500)] as const)(
    'keeps the access and the stored schedule of the settings it returns after $kind',
    async (change) => {
      const test = harness({
        list: listRow({schedule: 'schedule0', ...listed(6)}),
        hotspotHosts: [{mac: CLIENT, access: 'permit', permit: true, schedule: 'schedule0', conform: true}],
      });
      const before = await settingsNow(test);
      const result = await test.apply.apply(CLIENT, [change], test.session);

      expect(before).toMatchObject({access: {kind: 'conform'}, storedSchedule: 'schedule0'});
      expect(result).toMatchObject({settings: {access: before.access, storedSchedule: before.storedSchedule}});
    },
  );

  it('writes the whole limit: what the device holds right before the write fills the members left out', async () => {
    const test = harness({shape: [row({'rate': 10000, 'upstream-rate': 5000, 'schedule': 'schedule0'})]});

    await test.apply.apply(CLIENT, [limitedTo(8000)], test.session);
    await test.apply.apply(CLIENT, [speed({kind: 'limited', schedule: null})], test.session);

    expect(test.writes.map(([query]) => query?.data)).toEqual([
      {'mac': CLIENT, 'rate': 8000, 'asymmetric': true, 'upstream-rate': 5000, 'schedule': 'schedule0'},
      {'mac': CLIENT, 'rate': 10000, 'asymmetric': true, 'upstream-rate': 5000},
    ]);
  });

  it.each(
    [
      {
        why: 'the priority the list shows',
        list: listRow(listed(3)),
        change: {kind: 'priority', priority: 3},
      },
      {
        why: 'no limit over no limit',
        change: speed({kind: 'none'}),
      },
      {
        why: 'the limit show rc holds',
        shape: [row({rate: 5000})],
        change: limitedTo(5000),
      },
      {
        why: 'the limit show rc holds, every member given',
        shape: [row({'rate': 5000, 'upstream-rate': 4000, 'schedule': 'schedule0'})],
        change: speed({kind: 'limited', downloadKbps: 5000, uploadKbps: 4000, schedule: 'schedule0'}),
      },
    ] as const,
  )('writes nothing for $why', async ({change, ...device}) => {
    const test = harness({list: listRow(listed(6)), ...device});

    await expect(test.apply.apply(CLIENT, [change], test.session)).resolves.toEqual({kind: 'unchanged'});
    expect(test.execute).not.toHaveBeenCalled();
  });

  it.each(
    [
      {
        why: 'a limit the list shows but show rc does not',
        shape: [],
        change: limitedTo(5000),
      },
      {
        why: 'another upload rate',
        shape: [row({'rate': 5000, 'upstream-rate': 4000})],
        change: speed({kind: 'limited', uploadKbps: 5000}),
      },
      {
        why: 'a row it cannot read',
        shape: [row({rate: 'fast'})],
        change: speed({kind: 'none'}),
      },
    ] as const,
  )('writes when show rc holds $why', async ({shape, change}) => {
    const test = harness({list: listRow(listed(6, {rx: 5000, tx: 5000, mode: 'mac', schedule: ''})), shape});

    await test.apply.apply(CLIENT, [change], test.session);

    expect(test.writes[0]?.[0]?.path).toBe('ip.traffic-shape.host');
  });

  it('writes the name first for a client that has none, and needs it', async () => {
    const test = harness({known: {}});
    const error = await failure(test.apply.apply(CLIENT, [{kind: 'priority', priority: 3}], test.session));

    expect(error).toMatchObject({code: 'INVALID', issues: [{change: 0, code: 'NOT_REGISTERED'}]});

    await test.apply.apply(
      CLIENT,
      [limitedTo(100), {kind: 'priority', priority: 3}, {kind: 'name', name: 'Desk'}],
      test.session,
    );

    expect(test.writes[0]?.map(({path}) => path)).toEqual([
      'known.host',
      'ip.hotspot.host',
      'ip.traffic-shape.host',
      SAVE.path,
    ]);
  });

  describe('after the write', () => {
    it.each(
      [
        {why: 'shows the priority', list: listed(3), unconfirmed: []},
        {why: 'shows another priority', list: listed(5), unconfirmed: [{change: 0, fields: ['priority']}]},
        {why: 'does not report a priority', list: {}, unconfirmed: [{change: 0, fields: ['priority']}]},
      ] as const,
    )('checks the priority in the list that is read again: the list $why', async ({list, unconfirmed}) => {
      const test = harness({list: listRow(listed(6))});

      listAfterWrite(test, list);

      await expect(test.apply.apply(CLIENT, [{kind: 'priority', priority: 3}], test.session)).resolves
        .toMatchObject({kind: 'written', settings: {priority: 3}, unconfirmed});
    });

    it('does not call a refused priority unconfirmed too', async () => {
      const test = harness({list: listRow(listed(6))});

      listAfterWrite(test, listed(5));

      test.replies.mockImplementation((queries) =>
        queries.map((query) => query.path === 'ip.hotspot.host' ? ERROR_STATUS : WRITE_OK)
      );

      const error = await failure(test.apply.apply(CLIENT, [{kind: 'priority', priority: 3}], test.session));

      expect(error).toMatchObject({code: 'REFUSED', unconfirmed: []});
    });

    it('confirms the limit by its reply alone, though the list still shows the old rates', async () => {
      const test = harness({
        list: listRow(listed(6, {rx: 5000, tx: 10000, mode: 'mac', schedule: ''})),
        shape: [row({'rate': 10000, 'upstream-rate': 5000})],
      });
      const result = await test.apply.apply(CLIENT, [limitedTo(8000)], test.session);

      expect(result).toMatchObject({
        kind: 'written',
        settings: {speedLimit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 5000, schedule: null}},
        unconfirmed: [],
      });
    });

    it.each(
      [
        {
          why: 'the row that the device kept with the refusal',
          kept: [row({rate: 10000, schedule: 'schedule9'})],
          limit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000, schedule: 'schedule9'},
        },
        {
          why: 'the client list row when show rc cannot be read',
          kept: ERROR_STATUS,
          list: listRow(listed(6, {rx: 5000, tx: 5000, mode: 'mac', schedule: ''})),
          limit: {kind: 'limited', downloadKbps: 5000, uploadKbps: 5000, schedule: null},
        },
        {
          why: 'nothing when neither can be read',
          kept: ERROR_STATUS,
          list: ERROR_STATUS,
          limit: null,
        },
      ] as const,
    )('shows $why when the device refuses a limit', async ({kept, list, limit: shown}) => {
      const test = harness({shape: [row({rate: 5000})], ...(list === undefined ? {} : {list})});

      refuseLimit(test, kept);

      const error = await failure(test.apply.apply(CLIENT, [limitedTo(10000)], test.session));

      expect(error).toMatchObject({code: 'REFUSED', failures: [{change: 0}], settings: {speedLimit: shown}});
    });

    it('applies two limit changes in one call, each over the one before', async () => {
      const test = harness({shape: [row({'rate': 10000, 'upstream-rate': 5000})]});
      const result = await test.apply.apply(
        CLIENT,
        [limitedTo(8000), speed({kind: 'limited', uploadKbps: 4000})],
        test.session,
      );

      expect(result).toMatchObject({settings: {speedLimit: {downloadKbps: 8000, uploadKbps: 4000}}});
    });

    it('finds the row of a client whose address the device writes in capitals', async () => {
      const test = harness({shape: [{mac: CLIENT.toUpperCase(), rate: 10000, schedule: 'schedule0'}]});
      const result = await test.apply.apply(CLIENT, [limitedTo(8000)], test.session);

      expect(result).toMatchObject({settings: {speedLimit: {downloadKbps: 8000, schedule: 'schedule0'}}});
    });

    it('does not read the limit again when no limit change was refused', async () => {
      const test = harness();

      test.replies.mockImplementation((queries) =>
        queries.map((query) => query.path === 'ip.hotspot.host' ? ERROR_STATUS : WRITE_OK)
      );

      await failure(test.apply.apply(CLIENT, [{kind: 'priority', priority: 3}, limitedTo(500)], test.session));

      expect(test.reads.filter((reads) => reads.length === 1)).toEqual([]);
    });
  });
});
