import {describe, expect, it} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {
  MwsApiParseError,
  normalizeBridge,
  normalizeControllerDescription,
  normalizeMac,
  normalizeVersion,
} from './normalize';

const macAddressCases = loadFixture<Array<{input: string; want: string | null}>>('mac-addresses.json');

describe('normalizeMac', () => {
  it.each(macAddressCases)('normalizes $input per the shared MAC table', ({input, want}) => {
    if (want === null) {
      expect(() => normalizeMac(input)).toThrow(MwsApiParseError);

      return;
    }

    expect(normalizeMac(input)).toBe(want);
  });

  it('rejects the whole table being empty', () => {
    expect(macAddressCases.length).toBeGreaterThan(0);
  });

  it('rejects malformed MACs', () => {
    expect(() => normalizeMac('not-a-mac')).toThrow(MwsApiParseError);
  });
});

describe('normalizeBridge', () => {
  it('normalizes the captured Bridge0 response', () => {
    const bridge = normalizeBridge(loadFixture('show-interface-bridge0.json'));

    expect(bridge).toEqual({mac: '02:7d:4a:91:c3:10', address: '192.168.1.1', uptime: 3201, isOnline: true});
  });

  it('is offline when neither state, link, nor connected says up', () => {
    expect(normalizeBridge({mac: 'aa:bb:cc:dd:ee:ff', state: 'down'}).isOnline).toBe(false);
  });

  it('requires mac', () => {
    expect(() => normalizeBridge({address: '10.0.0.1'})).toThrow(MwsApiParseError);
  });
});

describe('normalizeVersion', () => {
  it('prefers model and title', () => {
    expect(normalizeVersion(loadFixture('show-version.json'))).toEqual({
      model: 'Hopper (KN-3811)',
      firmware: '5.2 Alpha 1',
    });
  });

  it('falls back to description and release', () => {
    expect(normalizeVersion({description: 'Some device', release: '4.3'})).toEqual({
      model: 'Some device',
      firmware: '4.3',
    });
  });

  it('yields nulls for an empty object', () => {
    expect(normalizeVersion({})).toEqual({model: null, firmware: null});
  });
});

describe('normalizeControllerDescription', () => {
  it('accepts the direct and data-wrapped response forms', () => {
    expect(normalizeControllerDescription('  Router  ')).toBe('Router');
    expect(normalizeControllerDescription({data: '  Router  '})).toBe('Router');
  });

  it('returns null for an empty or unrelated response', () => {
    expect(normalizeControllerDescription({data: ' '})).toBeNull();
    expect(normalizeControllerDescription({status: [{status: 'ok'}]})).toBeNull();
  });
});
