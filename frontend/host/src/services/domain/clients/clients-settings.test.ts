import {type ClientAccess, ClientsReadError} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import identification from './fixtures/settings/show-identification.json';
import bridge0 from './fixtures/settings/show-interface-bridge0.json';
import macBands from './fixtures/settings/show-sc-interface-mac-band.json';
import wlan from './fixtures/settings/show-sc-mws-wlan.json';
import zone from './fixtures/settings/show-sc-mws-zone.json';
import deviceList from './fixtures/access/show-device-list-access.json';
import hotspotHosts from './fixtures/access/show-sc-ip-hotspot-host.json';
import policies from './fixtures/access/show-sc-ip-policy.json';
import schedules from './fixtures/access/show-sc-schedule.json';
import {
  ClientSettingsParseError,
  type SettingsState,
  bandChoiceOf,
  parseDualBandSegments,
  parseFixedIp,
  parseIdentification,
  parseKnownHostName,
  parseLanNetworks,
  parseMacBandRestrictions,
  parseSettingsState,
  parseZoneEntries,
  settingsOf,
  stateAfter,
  zoneCidsForMac,
} from './clients-settings.js';

const CLIENT = '02:7d:4a:91:c3:43';
const CID_A = '11111111-aaaa-4bbb-8ccc-000000000001';
const CID_B = '11111111-aaaa-4bbb-8ccc-000000000002';

describe('parseZoneEntries', () => {
  const entries = parseZoneEntries(zone);

  it('reads the array and lowercases the MACs', () => {
    expect(entries).toEqual([
      {mac: CLIENT, cid: CID_A},
      {mac: CLIENT, cid: CID_B},
      {mac: '02:7d:4a:91:c3:44', cid: CID_A},
    ]);
    expect(zoneCidsForMac(entries, CLIENT)).toEqual([CID_A, CID_B]);
  });

  it('reads a single object as one entry', () => {
    expect(parseZoneEntries({mac: '02:7D:4A:91:C3:43', cid: 'c1'})).toEqual([{mac: CLIENT, cid: 'c1'}]);
  });

  it.each([null, undefined, [], {}])('reads %j as no entries', (raw) => {
    expect(parseZoneEntries(raw)).toEqual([]);
  });

  it.each([
    'text',
    7,
    [{mac: CLIENT}],
    [{cid: 'c1'}],
    [{mac: 'bad', cid: 'c1'}],
    ['x'],
  ])('throws on a half-read list, whose pin a save would overwrite: %j', (raw) => {
    expect(() => parseZoneEntries(raw)).toThrow(ClientSettingsParseError);
  });
});

describe('parseMacBandRestrictions and bandChoiceOf', () => {
  const restrictions = parseMacBandRestrictions(macBands);

  it('copies mac.band of each segment and nothing else of the interfaces', () => {
    expect(restrictions).toEqual([
      {segment: 'Bridge0', mac: CLIENT, band: '0'},
      {segment: 'Bridge0', mac: '02:7d:4a:91:c3:44', band: '1'},
      {segment: 'Bridge0', mac: '02:7d:4a:91:c3:45', band: '2'},
      {segment: 'Bridge1', mac: CLIENT, band: '1'},
    ]);
    expect(JSON.stringify(restrictions)).not.toContain('fake-secret');
  });

  it('names the choice per segment, "both" for no entry and "other" for 6 GHz', () => {
    expect(bandChoiceOf(restrictions, 'Bridge0', CLIENT)).toBe('2.4');
    expect(bandChoiceOf(restrictions, 'Bridge1', CLIENT)).toBe('5');
    expect(bandChoiceOf(restrictions, 'Bridge1', '02:7d:4a:91:c3:44')).toBe('both');
    expect(bandChoiceOf(restrictions, 'Bridge0', '02:7d:4a:91:c3:45')).toBe('other');
  });

  it('lets the last entry for the MAC win', () => {
    const list = parseMacBandRestrictions({Bridge0: {mac: {band: [{mac: CLIENT, band: 0}, {mac: CLIENT, band: 1}]}}});

    expect(bandChoiceOf(list, 'Bridge0', CLIENT)).toBe('5');
  });

  it.each([
    'text',
    [],
    {Bridge0: {mac: {band: [{mac: CLIENT}]}}},
    {Bridge0: {mac: {band: [{band: '0'}]}}},
  ])('throws on a bad reply without quoting it: %j', (raw) => {
    expect(() => parseMacBandRestrictions(raw)).toThrow(ClientSettingsParseError);
  });
});

describe('the other settings parsers', () => {
  it('finds the registered name by MAC in the map keyed by name', () => {
    const hosts = {Laptop: {mac: '02:7D:4A:91:C3:43'}, Phone: {mac: '02:7d:4a:91:c3:44'}};

    expect(parseKnownHostName(hosts, CLIENT)).toBe('Laptop');
    expect(parseKnownHostName(hosts, '02:7d:4a:91:c3:99')).toBeNull();
    expect(parseKnownHostName({}, CLIENT)).toBeNull();
    expect(() => parseKnownHostName('text', CLIENT)).toThrow(ClientSettingsParseError);
  });

  it.each([
    {label: 'a host list', raw: {host: [{mac: CLIENT, ip: '192.168.1.50'}]}},
    {label: 'one host', raw: {host: {mac: CLIENT, ip: '192.168.1.50'}}},
    {label: 'a bare list', raw: [{mac: '02:7D:4A:91:C3:43', ip: '192.168.1.50'}]},
  ])('finds the fixed address in $label', ({raw}) => {
    expect(parseFixedIp(raw, CLIENT)).toBe('192.168.1.50');
    expect(parseFixedIp(raw, '02:7d:4a:91:c3:99')).toBeNull();
  });

  it('reads the controller cid and MAC, and null when there is no cid', () => {
    expect(parseIdentification(identification)).toEqual({cid: '11111111-aaaa-4bbb-8ccc-0000000000c0',
      mac: '02:7d:4a:91:c3:01'});
    expect(parseIdentification({})).toBeNull();
    expect(() => parseIdentification('text')).toThrow(ClientSettingsParseError);
  });

  it('lists the segments that have both a 2.4 GHz and a 5 GHz network, even a switched off one, and never reads a key', () => {
    expect(parseDualBandSegments(wlan)).toEqual(['Bridge0', 'Bridge2']);
    expect(parseDualBandSegments({a: {bind: {interface: 'B'}, band: ['0']}, b: {bind: {interface: 'B'}, band: ['1']}}))
      .toEqual(['B']);
    expect(parseDualBandSegments({a: {enable: false, bind: {interface: 'B'}, band: ['0', '1']}})).toEqual(['B']);
    expect(() => parseDualBandSegments({a: 'text'})).toThrow(ClientSettingsParseError);
  });

  it('lists the bridges with an IPv4 network, only the client\'s own when its address is known', () => {
    const interfaces = {
      Bridge0: bridge0,
      Bridge1: {id: 'Bridge1', type: 'Bridge', address: '10.1.30.1', mask: '255.255.255.0'},
      GigabitEthernet0: {id: 'GigabitEthernet0', type: 'GigabitEthernet', address: '192.0.2.5', mask: '255.255.255.0'},
    };

    expect(parseLanNetworks(interfaces, null).map(({segment, network}) => [segment, network])).toEqual([
      ['Bridge0', '192.168.1.0/24'],
      ['Bridge1', '10.1.30.0/24'],
    ]);
    expect(parseLanNetworks(interfaces, '10.1.30.7')).toEqual([
      {segment: 'Bridge1', description: null, network: '10.1.30.0/24', address: '10.1.30.1'},
    ]);
    expect(parseLanNetworks(interfaces, '172.16.0.4')).toHaveLength(2);
  });
});

describe('parseSettingsState', () => {
  const core = [
    {Laptop: {mac: CLIENT}},
    {host: [{mac: CLIENT, ip: '192.168.1.50'}]},
    {Bridge0: bridge0},
    [],
    schedules,
    policies,
    [],
  ];
  const wifi = [zone, macBands, identification, wlan];
  const memberNodes = [
    {cid: '1a2c405a-fabb-11ee-911a-2559b061cca4', mac: '02:7d:4a:91:c3:21'},
    {cid: 'b89c0078-ad47-11f0-9396-67006fcfba96', mac: '02:7d:4a:91:c3:32'},
  ];

  it('makes the settings of a registered client with its Wi-Fi nodes and bands', () => {
    const settings = settingsOf(parseSettingsState(CLIENT, core, wifi, 5, null, memberNodes));

    expect(settings).toMatchObject({mac: CLIENT, name: 'Laptop', fixedIp: '192.168.1.50', readAt: 5});
    expect(settings.wifi).toEqual({
      nodes: [CID_A, CID_B],
      availableNodes: [
        {cid: '11111111-aaaa-4bbb-8ccc-0000000000c0', mac: '02:7d:4a:91:c3:01'},
        {cid: '1a2c405a-fabb-11ee-911a-2559b061cca4', mac: '02:7d:4a:91:c3:21'},
        {cid: 'b89c0078-ad47-11f0-9396-67006fcfba96', mac: '02:7d:4a:91:c3:32'},
      ],
      bands: [{segment: 'Bridge0', choice: '2.4'}, {segment: 'Bridge2', choice: 'both'}],
    });
  });

  it('offers no Wi-Fi settings for a client without a name, or when the Wi-Fi reads are not used', () => {
    const unnamed = parseSettingsState(CLIENT, [{}, ...core.slice(1)], wifi, 5, null, memberNodes);

    expect(unnamed.wifi).not.toBeNull();
    expect(settingsOf(unnamed).wifi).toBeNull();
    expect(settingsOf(parseSettingsState(CLIENT, core, null, 5, null)).wifi).toBeNull();
  });

  it('gives no Wi-Fi data when one of its replies is refused or unusable, and keeps the rest', () => {
    const refused = {status: [{status: 'error', code: '1', message: 'no'}]};

    expect(parseSettingsState(CLIENT, core, [refused, ...wifi.slice(1)], 5, null).wifi).toBeNull();
    expect(parseSettingsState(CLIENT, core, [[{mac: 'bad'}], ...wifi.slice(1)], 5, null).wifi).toBeNull();
    expect(parseSettingsState(CLIENT, core, wifi, 5, null, memberNodes).name).toBe('Laptop');
  });

  it('rejects a refused or unusable core reply with a read error', () => {
    const refused = {status: [{status: 'error', code: '1', message: 'no'}]};

    const codeOf = (replies: readonly unknown[]): unknown => {
      try {
        parseSettingsState(CLIENT, replies, null, 5, null);
      } catch (error) {
        return error instanceof ClientsReadError ? error.code : error;
      }

      return null;
    };

    expect(codeOf([refused, ...core.slice(1)])).toBe('UNAVAILABLE');
    expect(codeOf([core[0], core[1], 'text', ...core.slice(3)])).toBe('SHAPE');
    expect(() => parseSettingsState(CLIENT, [core[0]], null, 5, null)).toThrow(ClientsReadError);
  });
});

describe('the access in the settings', () => {
  const refused = {status: [{status: 'error', code: '1', message: 'no'}]};
  const hosts = deviceList.host as readonly {readonly mac: string; readonly name?: string}[];
  const known = {
    ...Object.fromEntries(hosts.flatMap(({mac, name}) => name === undefined ? [] : [[name, {mac}]])),
    Nobody: {mac: '02:7d:4a:91:c3:ff'},
  };
  const core = [known, {}, {Bridge0: bridge0}, hotspotHosts, schedules, policies, []];
  const withReply = (index: number, reply: unknown): unknown[] => core.map((own, at) => at === index ? reply : own);
  const stateOf = (suffix: string, replies: readonly unknown[] = core, list: unknown = deviceList): SettingsState =>
    parseSettingsState(`02:7d:4a:91:c3:${suffix}`, replies, null, 5, null, [], list);

  it('reads the access from the client list and conform from the saved configuration', () => {
    expect(settingsOf(stateOf('04'))).toMatchObject({access: {kind: 'policy', id: 'Policy0'}, storedSchedule: null});
    expect(settingsOf(stateOf('03'))).toMatchObject({access: {kind: 'conform'}, storedSchedule: 'schedule0'});
    expect(settingsOf(stateOf('03', withReply(3, []))).access).toEqual({kind: 'schedule', id: 'schedule0'});
  });

  it('reads a client listed as denied outside its schedule hours as what the saved row says', () => {
    expect(settingsOf(stateOf('0c'))).toMatchObject({access: {kind: 'schedule', id: 'schedule0'},
      storedSchedule: null});
    expect(settingsOf(stateOf('0d'))).toMatchObject({access: {kind: 'conform'}, storedSchedule: 'schedule0'});
    expect(settingsOf(stateOf('06'))).toMatchObject({access: {kind: 'deny'}, storedSchedule: 'schedule0'});
  });

  it('reads a client without a registered name as following its segment', () => {
    expect(settingsOf(stateOf('0b', [{}, ...core.slice(1)]))).toMatchObject({name: null, access: {kind: 'conform'}});
    expect(settingsOf(stateOf('01', [{}, ...core.slice(1)])).access).toEqual({kind: 'conform'});
  });

  it('carries the schedules and the policy ids of the device', () => {
    expect(settingsOf(stateOf('01'))).toMatchObject({
      schedules: [{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: null}],
      policyIds: ['Policy0', 'Policy1'],
    });
  });

  it('adds the schedule and the policy of the client row when the saved configuration does not list them', () => {
    const unlisted = [{mac: CLIENT, access: 'permit', policy: 'Policy7', schedule: ''}];
    const scheduled = [{mac: CLIENT, access: 'permit', policy: '', schedule: 'schedule7'}];
    const settings = (rows: unknown[], replies: readonly unknown[]): ReturnType<typeof settingsOf> =>
      settingsOf(parseSettingsState(CLIENT, replies, null, 5, null, [], {host: rows}));
    const named = [{Laptop: {mac: CLIENT}}, ...core.slice(1)];

    expect(settings(unlisted, named).policyIds).toEqual(['Policy0', 'Policy1', 'Policy7']);
    expect(settings(scheduled, named).schedules).toEqual([
      {id: 'schedule0', label: 'Night'},
      {id: 'schedule1', label: null},
      {id: 'schedule7', label: null},
    ]);
    expect(settings(scheduled, [...named.slice(0, 4), refused, refused, []]).schedules).toEqual([
      {id: 'schedule7', label: null},
    ]);
    expect(settings(scheduled, named).access).toEqual({kind: 'schedule', id: 'schedule7'});
  });

  it('shows a schedule of the limit that is not in the list as it is, and does not offer it', () => {
    const replies = [{Laptop: {mac: CLIENT}}, {}, {Bridge0: bridge0}, [], schedules, policies];
    const shape = {host: [{mac: CLIENT, rate: 8000, schedule: 'schedule9'}]};
    const read = settingsOf(parseSettingsState(CLIENT, [...replies, shape], null, 5, null, [], {host: []}));

    expect(read.speedLimit).toEqual({kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: 'schedule9'});
    expect(read.schedules.map(({id}) => id)).toEqual(['schedule0', 'schedule1']);
  });

  it('reads the access as unknown when the client list was refused, unusable or has no row', () => {
    expect(stateOf('01', core, refused).access).toBeNull();
    expect(stateOf('01', core, {host: 'text'}).access).toBeNull();
    expect(stateOf('ff').access).toBeNull();
  });

  it('keeps the settings when the schedules or the policies cannot be read', () => {
    const state = stateOf('01', [...core.slice(0, 4), refused, refused, []]);

    expect(settingsOf(state)).toMatchObject({name: 'Default', schedules: [], policyIds: [], access: {kind: 'permit'}});
  });

  it.each([{why: 'refused', reply: refused}, {why: 'unusable', reply: 'text'}])(
    'keeps the name, the fixed address and the settings when show sc ip hotspot host is $why',
    ({reply}) => {
      const replies = withReply(3, reply);

      expect(settingsOf(stateOf('01', replies))).toMatchObject({name: 'Default', access: null});
      expect(settingsOf(stateOf('02', replies)).access).toEqual({kind: 'deny'});
      expect(settingsOf(stateOf('04', replies)).access).toEqual({kind: 'policy', id: 'Policy0'});
      expect(settingsOf(stateOf('0c', replies)).access).toBeNull();
    },
  );

  it('keeps the stored schedule for "as the segment" and clears it for every other choice', () => {
    const stored = stateOf('03');
    const after = (access: ClientAccess): unknown => {
      const state = stateAfter(stored, [{kind: 'access', access}]);

      return [state.access, state.storedSchedule, state.saved?.conform];
    };

    expect(stored.access).toEqual({kind: 'conform'});
    expect(after({kind: 'conform'})).toEqual([{kind: 'conform'}, 'schedule0', true]);
    expect(after({kind: 'permit'})).toEqual([{kind: 'permit'}, null, false]);
    expect(after({kind: 'deny'})).toEqual([{kind: 'deny'}, null, false]);
    expect(after({kind: 'policy', id: 'Policy1'})).toEqual([{kind: 'policy', id: 'Policy1'}, null, false]);
    expect(after({kind: 'schedule', id: 'schedule1'})).toEqual([{kind: 'schedule', id: 'schedule1'}, null, false]);
  });

  it('keeps the schedule of the client for "as the segment" after "by schedule"', () => {
    const scheduled = stateAfter(stateOf('01'), [{kind: 'access', access: {kind: 'schedule', id: 'schedule1'}}]);

    expect(stateAfter(scheduled, [{kind: 'access', access: {kind: 'conform'}}]).storedSchedule).toBe('schedule1');
  });
});

describe('the speed limit in the settings', () => {
  const refused = {status: [{status: 'error', code: '1', message: 'no'}]};
  const list = {
    host: [{
      'mac': CLIENT,
      'registered': true,
      'priority': 6,
      'traffic-shape': {rx: 5000, tx: 10000, mode: 'mac', schedule: ''},
    }],
  };
  const limitOf = (shape: unknown): unknown => {
    const core = [{Laptop: {mac: CLIENT}}, {}, {Bridge0: bridge0}, [], schedules, policies, shape];

    return settingsOf(parseSettingsState(CLIENT, core, null, 5, null, [], list)).speedLimit;
  };

  it.each(
    [
      {
        why: 'show rc, though the list still shows the old rates',
        shape: {host: [{mac: CLIENT, rate: 8000, schedule: 'schedule0'}]},
        limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: 'schedule0'},
      },
      {
        why: 'show rc: no row is no limit',
        shape: {host: [{mac: '02:7d:4a:91:c3:99', rate: 64}]},
        limit: {kind: 'none'},
      },
      {
        why: 'show rc: a row it cannot read is not the list',
        shape: {host: [{mac: CLIENT, rate: 'fast'}]},
        limit: null,
      },
      {
        why: 'show rc: a section with no host is no limit, though the list still shows the old rates',
        shape: {},
        limit: {kind: 'none'},
      },
      {
        why: 'show rc: a host that is one row',
        shape: {host: {mac: CLIENT, rate: 8000}},
        limit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: null},
      },
      {
        why: 'show rc: an empty host is no limit',
        shape: {host: []},
        limit: {kind: 'none'},
      },
      {
        why: 'the list, when show rc has no section',
        shape: undefined,
        limit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null},
      },
      {
        why: 'the list, when show rc is refused',
        shape: refused,
        limit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null},
      },
      {
        why: 'the list, when show rc is unusable',
        shape: 'text',
        limit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 5000, schedule: null},
      },
    ] as const,
  )('reads the limit from $why', ({shape, limit}) => {
    expect(limitOf(shape)).toEqual(limit);
  });
});

describe('stateAfter', () => {
  const state = parseSettingsState(
    CLIENT,
    [{Laptop: {mac: CLIENT}}, {host: [{mac: CLIENT, ip: '192.168.1.50'}]}, {Bridge0: bridge0}, [], {}, {}, []],
    [zone, macBands, identification, wlan],
    5,
    null,
    [
      {cid: '1a2c405a-fabb-11ee-911a-2559b061cca4', mac: '02:7d:4a:91:c3:21'},
      {cid: 'b89c0078-ad47-11f0-9396-67006fcfba96', mac: '02:7d:4a:91:c3:32'},
    ],
  );

  it('shows every node as an empty list once all nodes are chosen', () => {
    const cids = state.wifi?.availableNodes.map((node) => node.cid) ?? [];

    expect(stateAfter(state, [{kind: 'wifi-nodes', nodes: cids}]).wifi?.nodes).toEqual([]);
    expect(stateAfter(state, [{kind: 'wifi-nodes', nodes: 'all'}]).wifi?.nodes).toEqual([]);
    expect(stateAfter(state, [{kind: 'wifi-nodes', nodes: [cids[1] ?? '']}]).wifi?.nodes).toEqual([cids[1]]);
  });

  it('takes the access, the priority and the limit away with the name, and leaves the fixed address', () => {
    const named = {
      ...state,
      name: 'Laptop',
      access: {kind: 'deny'},
      storedSchedule: 'schedule0',
      priority: 2,
      speedLimit: {kind: 'limited', downloadKbps: 8000, uploadKbps: 8000, schedule: null},
    } as const;
    const next = stateAfter(named, [{kind: 'name', name: null}]);

    expect(next).toMatchObject({
      name: null,
      access: {kind: 'conform'},
      storedSchedule: null,
      priority: 6,
      speedLimit: {kind: 'none'},
      fixedIp: '192.168.1.50',
    });
  });

  it('gives a first name the default access, the default priority and no limit, and lets a later change win', () => {
    const unnamed = {...state, name: null, priority: null, speedLimit: null} as const;

    expect(stateAfter(unnamed, [{kind: 'name', name: 'Desk'}])).toMatchObject({
      name: 'Desk',
      access: {kind: 'permit'},
      priority: 6,
      speedLimit: {kind: 'none'},
    });
    expect(stateAfter(unnamed, [{kind: 'access', access: {kind: 'deny'}}, {kind: 'name', name: 'Desk'}]))
      .toMatchObject({access: {kind: 'deny'}});
    expect(stateAfter(unnamed, [{kind: 'priority', priority: 2}, {kind: 'name', name: 'Desk'}]))
      .toMatchObject({priority: 2});
  });

  it('applies a name, a fixed address and a band, and forgets with null', () => {
    const next = stateAfter(
      state,
      [
        {kind: 'name', name: ' Desk '},
        {kind: 'fixed-ip', ip: '192.168.1.60'},
        {kind: 'wifi-band', segment: 'Bridge2', band: '5'},
      ],
    );

    expect(next).toMatchObject({name: 'Desk', fixedIp: '192.168.1.60'});
    expect(next.wifi?.bands).toEqual([{segment: 'Bridge0', choice: '2.4'}, {segment: 'Bridge2', choice: '5'}]);
    expect(stateAfter(next, [{kind: 'name', name: null}, {kind: 'fixed-ip', ip: null}])).toMatchObject({
      name: null,
      fixedIp: null,
    });
  });
});
