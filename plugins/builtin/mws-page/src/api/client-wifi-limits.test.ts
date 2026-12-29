import {describe, expect, it} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {ClientWifiLimitsParseError, parseControllerCid, parseZoneEntries} from './client-wifi-limits';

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
