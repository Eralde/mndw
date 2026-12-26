import {describe, expect, it} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {MwsApiParseError} from './normalize';
import {MwsWlanParseError, parseMwsWlanNetworks, parseRadiusSegments} from './mws-wlan-config';

const FAKE_VALUES = [
  'fake-psk-value-0001',
  'fake-ft-value-0002',
  'fake-psk-value-0003',
  'fake-ft-value-0004',
  'fake-secret-value-0005',
  'fake-secret-value-0012',
  '192.0.2.55',
];
const KEY_FIELD_NAMES = ['psk', 'iapp', 'secret', 'radius', 'server', 'address', 'ft', 'key'];

describe('parseMwsWlanNetworks', () => {
  const raw = loadFixture<unknown>('show-sc-mws-wlan.json');

  it('keeps only the listed fields of each network', () => {
    expect(parseMwsWlanNetworks(raw)).toEqual([
      {
        id: 'DEFAULT__',
        ssid: 'Home',
        enabled: true,
        bands: ['0', '1'],
        segment: 'Bridge0',
        encryption: 'wpa2+3',
        hasPsk: true,
        saeExtKey: false,
        gcmp256: false,
      },
      {
        id: 'Guest__',
        ssid: 'Guest',
        enabled: false,
        bands: ['1'],
        segment: 'Bridge1',
        encryption: 'wpa3',
        hasPsk: true,
        saeExtKey: true,
        gcmp256: true,
      },
      {
        id: 'Office__',
        ssid: 'Office',
        enabled: true,
        bands: ['0', '1'],
        segment: 'Bridge2',
        encryption: 'wpa2',
        hasPsk: false,
        saeExtKey: false,
        gcmp256: false,
      },
      {
        id: 'Open__',
        ssid: 'Open',
        enabled: true,
        bands: ['0'],
        segment: 'Bridge3',
        encryption: 'owe',
        hasPsk: false,
        saeExtKey: false,
        gcmp256: false,
      },
    ]);
  });

  it('lets no key value reach the result', () => {
    const text = JSON.stringify(parseMwsWlanNetworks(raw));

    // The fixture really carries the values this test looks for.
    for (const value of FAKE_VALUES) {
      expect(JSON.stringify(raw)).toContain(value);
      expect(text).not.toContain(value);
    }
  });

  it('lets no key field name reach the result', () => {
    const networks = parseMwsWlanNetworks(raw);
    const text = JSON.stringify(networks);

    for (const name of KEY_FIELD_NAMES) {
      expect(JSON.stringify(raw)).toContain(name);
      expect(text).not.toContain(name);
    }

    for (const network of networks) {
      expect(Object.keys(network).sort()).toEqual([
        'bands',
        'enabled',
        'encryption',
        'gcmp256',
        'hasPsk',
        'id',
        'saeExtKey',
        'segment',
        'ssid',
      ]);
    }
  });

  it('reduces the password to a boolean: empty or missing is not a password', () => {
    const networks = parseMwsWlanNetworks({
      A: {wpa: {psk: ''}},
      B: {wpa: {psk: '   '}},
      C: {wpa: {psk: 12345}},
      D: {},
      E: {wpa: {psk: 'fake-psk-value-0007'}},
    });

    expect(networks.map((network) => network.hasPsk)).toEqual([false, false, false, false, true]);
    expect(JSON.stringify(networks)).not.toContain('fake-psk-value-0007');
  });

  it('takes band indexes as strings, numbers or objects', () => {
    const [network] = parseMwsWlanNetworks({A: {band: ['0', 1, {index: '2'}, {band: '3'}, {}, null, '']}});

    expect(network.bands).toEqual(['0', '1', '2', '3']);
  });

  it('treats a missing or non-true enable as off and fills the other defaults', () => {
    const networks = parseMwsWlanNetworks({A: {}, B: {enable: 'true'}, C: {enable: false}});

    expect(networks.map((network) => network.enabled)).toEqual([false, false, false]);
    expect(networks[0]).toEqual({
      id: 'A',
      ssid: null,
      enabled: false,
      bands: [],
      segment: null,
      encryption: '',
      hasPsk: false,
      saeExtKey: false,
      gcmp256: false,
    });
  });

  it('reads the SAE extended key and GCMP-256 flags only when true', () => {
    const [on, off] = parseMwsWlanNetworks({
      A: {wpa: {sae: {'ext-key': {enable: true}}, gcmp256: true}},
      B: {wpa: {sae: {'ext-key': {enable: 'yes'}}, gcmp256: 'on'}},
    });

    expect([on.saeExtKey, on.gcmp256]).toEqual([true, true]);
    expect([off.saeExtKey, off.gcmp256]).toEqual([false, false]);
  });

  it('answers an empty list for an empty object, null and undefined', () => {
    expect(parseMwsWlanNetworks({})).toEqual([]);
    expect(parseMwsWlanNetworks(null)).toEqual([]);
    expect(parseMwsWlanNetworks(undefined)).toEqual([]);
  });

  it.each([
    ['an array', ['fake-psk-value-0008']],
    ['a string', 'fake-psk-value-0008'],
    ['a number', 8],
  ])('rejects %s as the whole answer without echoing it', (_label, malformed) => {
    expect(() => parseMwsWlanNetworks(malformed)).toThrow(MwsWlanParseError);

    try {
      parseMwsWlanNetworks(malformed);
    } catch (error) {
      expect((error as Error).message).not.toContain('fake-psk-value-0008');
    }
  });

  it('rejects a network that is not an object, and its error message holds no field value or id', () => {
    const malformed = {
      'Secret-Net-Id': {wpa: {psk: 'fake-psk-value-0009'}},
      'Broken-Net-Id': 'fake-psk-value-0010',
    };
    let message = '';

    try {
      parseMwsWlanNetworks(malformed);
    } catch (error) {
      expect(error).toBeInstanceOf(MwsWlanParseError);
      expect(error).toBeInstanceOf(MwsApiParseError);

      message = (error as Error).message;
    }

    expect(message).not.toBe('');
    expect(message).not.toContain('fake-psk-value');
    expect(message).not.toContain('Net-Id');
    expect(message).toContain('#1');
  });
});

describe('parseRadiusSegments', () => {
  it('keeps the names of the segments that have RADIUS settings, and no value', () => {
    const raw = loadFixture<unknown>('show-sc-interface-radius.json');
    const segments = parseRadiusSegments(raw);

    expect([...segments]).toEqual(['Bridge2']);
    expect(JSON.stringify([...segments])).not.toContain('fake-secret-value-0006');
  });

  it('answers an empty set for an empty object and null', () => {
    expect(parseRadiusSegments({}).size).toBe(0);
    expect(parseRadiusSegments(null).size).toBe(0);
  });

  it('rejects a non-object answer without echoing it', () => {
    expect(() => parseRadiusSegments(['fake-secret-value-0011'])).toThrow(MwsWlanParseError);

    try {
      parseRadiusSegments(['fake-secret-value-0011']);
    } catch (error) {
      expect((error as Error).message).not.toContain('fake-secret-value-0011');
    }
  });
});
