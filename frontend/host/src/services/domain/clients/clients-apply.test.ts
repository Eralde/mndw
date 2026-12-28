import type {RciManager, RciQuery} from '@rci-tools/core';
import {type Client, type ClientChange, type ClientSettings, ClientWriteError, type ClientsSnapshot} from '@mndw/sdk';
import {Subject, of, throwError} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {ERROR_STATUS, WRITE_OK} from '../../interfaces/interfaces-test-harness.js';
import {
  ClientsApply,
  buildBandQueries,
  buildFixedIpQueries,
  buildNameQueries,
  buildZoneQueries,
  validateClientChanges,
} from './clients-apply.js';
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
      {code: 'NAME_INVALID', change: {kind: 'name', name: '  '}},
      {code: 'NAME_INVALID', change: {kind: 'name', name: 'x'.repeat(65)}},
      {code: 'IP_INVALID', change: {kind: 'fixed-ip', ip: '192.168.1'}},
      {code: 'IP_OUTSIDE_SEGMENTS', change: {kind: 'fixed-ip', ip: '10.0.0.5'}},
      {code: 'IP_OUTSIDE_SEGMENTS', change: {kind: 'fixed-ip', ip: '192.168.1.1'}},
      {code: 'IP_OUTSIDE_SEGMENTS', change: {kind: 'fixed-ip', ip: '192.168.1.255'}},
      {code: 'NO_NODES', change: {kind: 'wifi-nodes', nodes: []}},
      {code: 'UNKNOWN_NODE', change: {kind: 'wifi-nodes', nodes: [C]}},
      {code: 'UNKNOWN_SEGMENT', change: {kind: 'wifi-band', segment: 'Bridge9', band: '5'}},
      {code: 'BAND_LOCKED', change: {kind: 'wifi-band', segment: 'Bridge1', band: '5'}},
      {code: 'UNKNOWN_CHANGE', change: {kind: 'wifi-band', segment: 'Bridge0', band: 'other'}},
      {code: 'UNKNOWN_CHANGE', change: {kind: 'priority', priority: 3}},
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
    ])).toEqual([]);
  });

  it('carries the networks with IP_OUTSIDE_SEGMENTS', () => {
    expect(validateClientChanges([{kind: 'fixed-ip', ip: '10.0.0.5'}], settingsOf())[0]?.networks).toEqual([
      '192.168.1.0/24',
    ]);
  });

  it('needs a name for Wi-Fi limits, from the client or from a name change in the same apply', () => {
    const unnamed = settingsOf({name: null, wifi: null});
    const limit = {kind: 'wifi-nodes', nodes: 'all'} as const;

    expect(codes([limit], unnamed)).toEqual(['0:NOT_REGISTERED']);
    expect(codes([{kind: 'name', name: 'Desk'}, limit], unnamed)).toEqual([]);
    expect(codes([{kind: 'name', name: null}, limit])).toEqual(['1:NOT_REGISTERED']);
  });
});

interface Device {
  known: Record<string, unknown>;
  dhcp: unknown;
  bands: unknown;
  zone: unknown;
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
    };

    return of(queries.map((query) => byPath[query.path]));
  });
  const execute = vi.fn((queries: readonly RciQuery[]) => {
    writes.push([...queries]);

    return of(replies(queries));
  });
  const refreshClients = vi.fn((): Promise<ClientsSnapshot> => Promise.resolve(snapshotOf('Laptop')));
  const apply = new ClientsApply({
    rci: {queue, execute} as unknown as Pick<RciManager, 'queue' | 'execute'>,
    now: () => now,
    wifiSupport: () => true,
    readWifiNodes,
    clientIp: () => null,
    refreshClients,
  });

  return {
    apply,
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
      rci: {queue: vi.fn(() => of([{Laptop: {mac: CLIENT}}, {host: []}, {Bridge0: bridge0}])),
        execute: test.execute} as never,
      now: () => 1,
      wifiSupport: () => false,
      readWifiNodes: () => Promise.resolve(null),
      clientIp: () => null,
      refreshClients: test.refreshClients,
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
      'show.sc.mws.zone',
      'show.sc.interface',
      'show.identification',
      'show.sc.mws.wlan',
    ]);
    expect(test.readWifiNodes).toHaveBeenCalledOnce();
  });
});
