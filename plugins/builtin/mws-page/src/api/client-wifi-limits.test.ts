import {describe, expect, it} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {
  ClientWifiLimitsParseError,
  clientBandChoice,
  dualBandSegments,
  parseControllerCid,
  parseMacBandRestrictions,
  parseZoneEntries,
  segmentWlanBands,
  zoneCidsForMac,
} from './client-wifi-limits';
import {parseMwsWlanNetworks} from './mws-wlan-config';

describe('parseZoneEntries', () => {
  const entries = parseZoneEntries(loadFixture<unknown>('show-sc-mws-zone.json'));

  it('reads the array and lowercases the MACs', () => {
    expect(entries).toEqual([
      {mac: '02:7d:4a:91:c3:43', cid: '11111111-aaaa-4bbb-8ccc-000000000001'},
      {mac: '02:7d:4a:91:c3:43', cid: '11111111-aaaa-4bbb-8ccc-000000000002'},
      {mac: '02:7d:4a:91:c3:44', cid: '11111111-aaaa-4bbb-8ccc-000000000001'},
    ]);
  });

  it('reads a single object as one entry', () => {
    expect(parseZoneEntries({mac: '02:7D:4A:91:C3:43', cid: 'c1'})).toEqual([{mac: '02:7d:4a:91:c3:43', cid: 'c1'}]);
  });

  it.each([null, undefined, [], {}])('reads %j as no entries', (raw) => {
    expect(parseZoneEntries(raw)).toEqual([]);
  });

  it('returns only the cids of the asked client, whatever the case of its MAC', () => {
    expect(zoneCidsForMac(entries, '02:7D:4A:91:C3:43')).toEqual([
      '11111111-aaaa-4bbb-8ccc-000000000001',
      '11111111-aaaa-4bbb-8ccc-000000000002',
    ]);
    expect(zoneCidsForMac(entries, '02:7d:4a:91:c3:99')).toEqual([]);
  });

  it.each([
    'text',
    7,
    [{mac: '02:7d:4a:91:c3:43'}],
    [{cid: 'c1'}],
    [{mac: 'bad', cid: 'c1'}],
    ['x'],
  ])('throws on a half-read answer: %j', (raw) => {
    expect(() => parseZoneEntries(raw)).toThrow(ClientWifiLimitsParseError);
  });
});

describe('parseMacBandRestrictions and clientBandChoice', () => {
  const restrictions = parseMacBandRestrictions(loadFixture<unknown>('show-sc-interface-mac-band.json'));

  it('reads list and object forms per segment and nothing else of the interface', () => {
    expect(restrictions).toEqual([
      {segment: 'Bridge0', mac: '02:7d:4a:91:c3:43', band: '0'},
      {segment: 'Bridge0', mac: '02:7d:4a:91:c3:44', band: '1'},
      {segment: 'Bridge0', mac: '02:7d:4a:91:c3:45', band: '2'},
      {segment: 'Bridge1', mac: '02:7d:4a:91:c3:43', band: '1'},
    ]);
    expect(JSON.stringify(restrictions)).not.toContain('fake-secret');
  });

  it('maps an entry to the choice in its own segment, and no entry to both bands', () => {
    expect(clientBandChoice(restrictions, 'Bridge0', '02:7D:4A:91:C3:43')).toBe('0');
    expect(clientBandChoice(restrictions, 'Bridge1', '02:7d:4a:91:c3:43')).toBe('1');
    expect(clientBandChoice(restrictions, 'Bridge0', '02:7d:4a:91:c3:44')).toBe('1');
    expect(clientBandChoice(restrictions, 'Bridge1', '02:7d:4a:91:c3:44')).toBe('both');
    expect(clientBandChoice(restrictions, 'Bridge2', '02:7d:4a:91:c3:43')).toBe('both');
  });

  it('shows a 6 GHz entry as a band the page cannot write', () => {
    expect(clientBandChoice(restrictions, 'Bridge0', '02:7d:4a:91:c3:45')).toBe('other');
  });

  it('lets the last entry for the MAC win', () => {
    const list = parseMacBandRestrictions({
      Bridge0: {mac: {band: [{mac: '02:7d:4a:91:c3:43', band: 0}, {mac: '02:7d:4a:91:c3:43', band: 1}]}},
    });

    expect(clientBandChoice(list, 'Bridge0', '02:7d:4a:91:c3:43')).toBe('1');
  });

  it.each([null, undefined, {}])('reads %j as no restrictions', (raw) => {
    expect(parseMacBandRestrictions(raw)).toEqual([]);
  });

  it.each([
    'text',
    [],
    {Bridge0: {mac: {band: [{mac: '02:7d:4a:91:c3:43'}]}}},
    {Bridge0: {mac: {band: [{band: '0'}]}}},
  ])('throws on a bad answer without quoting it: %j', (raw) => {
    expect(() => parseMacBandRestrictions(raw)).toThrow(ClientWifiLimitsParseError);
  });
});

describe('parseControllerCid', () => {
  it('reads the cid of the controller', () => {
    expect(parseControllerCid(loadFixture<unknown>('show-identification.json')))
      .toBe('11111111-aaaa-4bbb-8ccc-0000000000c0');
  });

  it('gives null when there is no cid, and throws on a non-object', () => {
    expect(parseControllerCid({mac: '02:7d:4a:91:c3:01'})).toBeNull();
    expect(parseControllerCid({cid: ' '})).toBeNull();
    expect(parseControllerCid(null)).toBeNull();
    expect(() => parseControllerCid('x')).toThrow(ClientWifiLimitsParseError);
  });
});

describe('dual-band segments', () => {
  const networks = parseMwsWlanNetworks(loadFixture<unknown>('show-sc-mws-wlan.json'));

  it('collects the bands of every network bound to the segment, in any state', () => {
    expect(segmentWlanBands(networks, 'Bridge0')).toEqual(['0', '1']);
    expect(segmentWlanBands(networks, 'Bridge1')).toEqual(['1']);
    expect(segmentWlanBands(networks, 'Missing')).toEqual([]);
  });

  it('lists the segments that have both 2.4 and 5 GHz, even when the network is switched off', () => {
    expect(dualBandSegments(networks)).toEqual(['Bridge0', 'Bridge2']);
    expect(dualBandSegments(networks.map((network) => ({...network, enabled: false})))).toEqual(['Bridge0', 'Bridge2']);
  });

  it('adds up bands of two networks on one segment, and ignores networks with no segment', () => {
    const [first] = networks;

    if (first === undefined) {
      throw new Error('fixture is empty');
    }

    const split = [
      {...first, id: 'a', segment: 'Bridge5', bands: ['0']},
      {...first, id: 'b', segment: 'Bridge5', bands: ['1']},
      {...first, id: 'c', segment: null, bands: ['0', '1']},
      {...first, id: 'd', segment: 'Bridge6', bands: ['1', '2']},
    ];

    expect(dualBandSegments(split)).toEqual(['Bridge5']);
  });
});
