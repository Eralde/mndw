import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import type {MwsNode} from '../../domain/mws/mws.types';
import {DEFAULT_RSSI_THRESHOLDS, edgeLinkValue, edgeTooltip, edgeType, linkQuality} from './link-quality';

const en = createTestI18n(enCatalog);
const ru = createTestI18n(ruCatalog, 'ru');

function node(backhaul: MwsNode['backhaul']): MwsNode {
  return {
    id: 'node',
    cid: null,
    name: 'Node',
    model: null,
    ip: null,
    mac: 'node',
    isController: false,
    isOnline: backhaul !== null,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul,
    parent: null,
    children: [],
    clients: [],
    dualBand: false,
  };
}

describe('link quality', () => {
  it('classifies wireless RSSI bands and boundaries', () => {
    expect(linkQuality(node({ap: 'ap', rssi: -55} as MwsNode['backhaul']))).toBe('good');
    expect(linkQuality(node({ap: 'ap', rssi: -70} as MwsNode['backhaul']))).toBe('fair');
    expect(linkQuality(node({ap: 'ap', rssi: -71} as MwsNode['backhaul']))).toBe('weak');
  });

  it('classifies wired speed and invalid values', () => {
    expect(linkQuality(node({ap: null, speed: '1000'} as MwsNode['backhaul']))).toBe('good');
    expect(linkQuality(node({ap: null, speed: '100'} as MwsNode['backhaul']))).toBe('fair');
    expect(linkQuality(node({ap: null, speed: '99'} as MwsNode['backhaul']))).toBe('weak');
    expect(linkQuality(node({ap: null, speed: '0'} as MwsNode['backhaul']))).toBe('unknown');
    expect(linkQuality(node(null))).toBe('unknown');
  });

  it('applies the default wireless thresholds and honours custom ones', () => {
    expect(linkQuality(node({ap: 'ap', rssi: -55} as MwsNode['backhaul']), DEFAULT_RSSI_THRESHOLDS)).toBe('good');
    expect(linkQuality(node({ap: 'ap', rssi: -70} as MwsNode['backhaul']), DEFAULT_RSSI_THRESHOLDS)).toBe('fair');
    expect(linkQuality(node({ap: 'ap', rssi: -54} as MwsNode['backhaul']), {good: -60, fair: -80})).toBe('good');
    expect(linkQuality(node({ap: 'ap', rssi: -60} as MwsNode['backhaul']), {good: -60, fair: -80})).toBe('good');
    expect(linkQuality(node({ap: 'ap', rssi: -61} as MwsNode['backhaul']), {good: -60, fair: -80})).toBe('fair');
    expect(linkQuality(node({ap: 'ap', rssi: -80} as MwsNode['backhaul']), {good: -60, fair: -80})).toBe('fair');
    expect(linkQuality(node({ap: 'ap', rssi: -81} as MwsNode['backhaul']), {good: -60, fair: -80})).toBe('weak');
  });

  it('labels a link with the target rate only', () => {
    expect(edgeLinkValue(en, node({ap: 'ap', txrate: 1400, rssi: -40, mode: '11ax'} as MwsNode['backhaul'])))
      .toBe('1.4 Gb/s');
    expect(edgeLinkValue(en, node({ap: null, speed: '1000', duplex: 'full'} as MwsNode['backhaul']))).toBe('1 Gb/s');
    expect(edgeLinkValue(en, node(null))).toBeNull();
    expect(edgeLinkValue(en, node({ap: 'ap', rssi: -40, mode: '11ax'} as MwsNode['backhaul']))).toBeNull();
    expect(edgeLinkValue(en, node({ap: null, speed: '0'} as MwsNode['backhaul']))).toBeNull();
  });

  it('derives edge type and omits unreadable tooltip segments', () => {
    const wireless = node({ap: 'ap', rssi: -35, txrate: 1201, mode: '11ax'} as MwsNode['backhaul']);
    const wired = node({ap: null, speed: '1000', duplex: 'full'} as MwsNode['backhaul']);

    expect(edgeType(wireless)).toBe('wireless');
    expect(edgeType(wired)).toBe('wired');
    expect(edgeTooltip(en, wireless)).toBe('Wireless · −35 dBm · 1.2 Gb/s · 11ax');
    expect(edgeTooltip(en, wired)).toBe('Wired · 1 Gb/s · full duplex');

    const unreadable = node({ap: 'ap', rssi: null, txrate: null, mode: null} as MwsNode['backhaul']);

    expect(edgeTooltip(en, unreadable)).toBe('Wireless');
  });

  it('writes link rates and tooltip speeds in the host language', () => {
    const wireless = node({ap: 'ap', rssi: -35, txrate: 1201, mode: '11ax'} as MwsNode['backhaul']);
    const wired = node({ap: null, speed: '1000', duplex: 'full'} as MwsNode['backhaul']);

    // CLDR spells the Russian "per second" with a Latin or a Cyrillic "c" depending on the ICU release.
    expect(edgeLinkValue(ru, wireless)).toMatch(/^1,2 Гбит\/[cс]$/);
    expect(edgeTooltip(ru, wireless)).toMatch(/^Беспроводное · −35 дБм · 1,2 Гбит\/[cс] · 11ax$/);
    expect(edgeTooltip(ru, wired)).toMatch(/^Проводное · 1 Гбит\/[cс] · full дуплекс$/);
  });
});
