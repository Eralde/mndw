import {ClientsReadError} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import identification from './fixtures/settings/show-identification.json';
import bridge0 from './fixtures/settings/show-interface-bridge0.json';
import macBands from './fixtures/settings/show-sc-interface-mac-band.json';
import wlan from './fixtures/settings/show-sc-mws-wlan.json';
import zone from './fixtures/settings/show-sc-mws-zone.json';
import members from './fixtures/settings/show-mws-member.json';
import {
  ClientSettingsParseError,
  bandChoiceOf,
  parseDualBandSegments,
  parseFixedIp,
  parseIdentification,
  parseKnownHostName,
  parseLanNetworks,
  parseMacBandRestrictions,
  parseMemberNodes,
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

  it('lists the segments that have both a 2.4 GHz and a 5 GHz network and never reads a key', () => {
    expect(parseDualBandSegments(wlan)).toEqual(['Bridge0', 'Bridge2']);
    expect(parseDualBandSegments({a: {bind: {interface: 'B'}, band: ['0']}, b: {bind: {interface: 'B'}, band: ['1']}}))
      .toEqual(['B']);
    expect(() => parseDualBandSegments({a: 'text'})).toThrow(ClientSettingsParseError);
  });

  it('lists the members that are not being deleted and skips a bad row', () => {
    expect(parseMemberNodes(members).map(({cid}) => cid)).toEqual([
      '1a2c405a-fabb-11ee-911a-2559b061cca4',
      'b89c0078-ad47-11f0-9396-67006fcfba96',
    ]);
    expect(parseMemberNodes([{cid: 'a', mac: 'bad', deleted: true}, {cid: 'b', mac: CLIENT}, {mac: CLIENT}]))
      .toEqual([{cid: 'b', mac: CLIENT}]);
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
  const core = [{Laptop: {mac: CLIENT}}, {host: [{mac: CLIENT, ip: '192.168.1.50'}]}, {Bridge0: bridge0}];
  const wifi = [zone, macBands, identification, wlan, members];

  it('makes the settings of a registered client with its Wi-Fi nodes and bands', () => {
    const settings = settingsOf(parseSettingsState(CLIENT, core, wifi, 5, null));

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
    const unnamed = parseSettingsState(CLIENT, [{}, ...core.slice(1)], wifi, 5, null);

    expect(unnamed.wifi).not.toBeNull();
    expect(settingsOf(unnamed).wifi).toBeNull();
    expect(settingsOf(parseSettingsState(CLIENT, core, null, 5, null)).wifi).toBeNull();
  });

  it('gives no Wi-Fi data when one of its replies is refused or unusable, and keeps the rest', () => {
    const refused = {status: [{status: 'error', code: '1', message: 'no'}]};

    expect(parseSettingsState(CLIENT, core, [refused, ...wifi.slice(1)], 5, null).wifi).toBeNull();
    expect(parseSettingsState(CLIENT, core, [[{mac: 'bad'}], ...wifi.slice(1)], 5, null).wifi).toBeNull();
    expect(parseSettingsState(CLIENT, core, wifi, 5, null).name).toBe('Laptop');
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

    expect(codeOf([refused, core[1], core[2]])).toBe('UNAVAILABLE');
    expect(codeOf([core[0], core[1], 'text'])).toBe('SHAPE');
    expect(() => parseSettingsState(CLIENT, [core[0]], null, 5, null)).toThrow(ClientsReadError);
  });
});

describe('stateAfter', () => {
  const state = parseSettingsState(
    CLIENT,
    [{Laptop: {mac: CLIENT}}, {}, {Bridge0: bridge0}],
    [zone, macBands, identification, wlan, members],
    5,
    null,
  );

  it('shows every node as an empty list once all nodes are chosen', () => {
    const cids = state.wifi?.availableNodes.map((node) => node.cid) ?? [];

    expect(stateAfter(state, [{kind: 'wifi-nodes', nodes: cids}]).wifi?.nodes).toEqual([]);
    expect(stateAfter(state, [{kind: 'wifi-nodes', nodes: 'all'}]).wifi?.nodes).toEqual([]);
    expect(stateAfter(state, [{kind: 'wifi-nodes', nodes: [cids[1] ?? '']}]).wifi?.nodes).toEqual([cids[1]]);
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
