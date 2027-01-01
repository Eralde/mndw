import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import type {BandLoadResult, NodeLoadResult} from '../../domain/mws/airtime-load';
import type {MwsNode} from '../../domain/mws/mws.types';
import {fixtureMwsNodes} from '../../test-support/mws-data-test-support';
import {
  DEFAULT_RSSI_THRESHOLDS,
  backhaulRadio,
  bandLoadLine,
  busierBand,
  edgeLinkValue,
  edgeTooltip,
  edgeType,
  higherLoadLine,
  linkQuality,
  loadLine,
} from './link-quality';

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

const dataBand = (average: number): BandLoadResult => ({kind: 'data', average, secondsAbove: 0, coverage: 1});
const noDataBand: BandLoadResult = {kind: 'no-data'};
const tooLittleBand: BandLoadResult = {kind: 'too-little', coverage: 0.4};

function loadResult(
  wifi24: BandLoadResult,
  wifi5: BandLoadResult,
  worst: BandLoadResult,
): NodeLoadResult {
  return {wifi24, wifi5, worst, highlighted: false};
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

    const unreadable = node(
      {ap: 'ap', rssi: null, txrate: null, mode: null, security: 'wpa3-psk'} as MwsNode['backhaul'],
    );

    expect(edgeTooltip(en, unreadable)).toBe('Wireless');
  });

  it('uses wireless telemetry for a backhaul without an AP interface', () => {
    const backhaul = {ap: null, rssi: -55, txrate: 900, mode: '11ax', speed: '100'} as MwsNode['backhaul'];
    const wirelessNode = node(backhaul);

    expect(edgeLinkValue(en, wirelessNode)).toBe('900 Mb/s');
    expect(edgeType(wirelessNode)).toBe('wireless');
    expect(linkQuality(wirelessNode)).toBe('good');
    expect(edgeTooltip(en, wirelessNode)).toBe('Wireless · −55 dBm · 900 Mb/s · 11ax');
  });

  it('derives the backhaul radio from the interface name', () => {
    expect(backhaulRadio({ap: 'WifiMaster1/Backhaul0'} as MwsNode['backhaul'])).toBe('WifiMaster1');
    expect(backhaulRadio({ap: 'WifiMaster0/Backhaul0'} as MwsNode['backhaul'])).toBe('WifiMaster0');
    expect(backhaulRadio({ap: null, speed: '1000'} as MwsNode['backhaul'])).toBeNull();
    expect(backhaulRadio({ap: ''} as MwsNode['backhaul'])).toBeNull();
    expect(backhaulRadio(null)).toBeNull();
  });

  it('reads the backhaul radio of a real wireless member record', () => {
    const member = fixtureMwsNodes('show-mws-member-wireless.json')[0];

    expect(backhaulRadio(member?.backhaul ?? null)).toBe('WifiMaster1');
  });

  it('writes the higher band line with the value and the busier band', () => {
    expect(higherLoadLine(en, loadResult(dataBand(10), dataBand(72.4), dataBand(72.4))))
      .toBe('72% (5 GHz)');
    expect(higherLoadLine(en, loadResult(dataBand(35), noDataBand, dataBand(35)))).toBe('35% (2.4 GHz)');
    expect(higherLoadLine(en, loadResult(noDataBand, noDataBand, noDataBand))).toBe('—');
    expect(higherLoadLine(en, loadResult(tooLittleBand, noDataBand, tooLittleBand))).toBe('Too little data');
  });

  it('labels each band line with its own value or missing-data text', () => {
    expect(bandLoadLine(en, 'wifi24', dataBand(35))).toBe('2.4 GHz: 35%');
    expect(bandLoadLine(en, 'wifi5', dataBand(82.4))).toBe('5 GHz: 82%');
    expect(bandLoadLine(en, 'wifi24', noDataBand)).toBe('2.4 GHz: —');
    expect(bandLoadLine(en, 'wifi5', tooLittleBand)).toBe('5 GHz: Too little data');
    expect(bandLoadLine(ru, 'wifi24', dataBand(35))).toBe('2,4 ГГц: 35%');
  });

  it('writes the load line of a block with its band in front, and a dash for a value it cannot give', () => {
    expect(loadLine(en, 'wifi5', dataBand(82.4))).toEqual({text: '5 GHz load: 82%', short: '5 GHz: 82%'});
    expect(loadLine(ru, 'wifi24', dataBand(35))).toEqual({text: 'Загрузка 2,4 ГГц: 35%', short: '2,4 ГГц: 35%'});
    expect(loadLine(en, 'wifi24', noDataBand).text).toBe('2.4 GHz load: —');
    expect(loadLine(en, 'wifi24', undefined).text).toBe('2.4 GHz load: —');
    // Too little data is a dash on the map; the words stay in the spoken name.
    expect(loadLine(ru, 'wifi5', tooLittleBand)).toEqual({text: 'Загрузка 5 ГГц: —', short: '5 ГГц: —'});
    expect(loadLine(ru, null, noDataBand)).toEqual({text: 'Загрузка Wi-Fi: —', short: 'Wi-Fi: —'});
    expect(loadLine(en, null, noDataBand)).toEqual({text: 'Wi-Fi load: —', short: 'Wi-Fi: —'});
  });

  it('names the busier band only when there is a value to name it for', () => {
    expect(busierBand(loadResult(dataBand(10), dataBand(72.4), dataBand(72.4)))).toBe('wifi5');
    expect(busierBand(loadResult(dataBand(35), noDataBand, dataBand(35)))).toBe('wifi24');
    expect(busierBand(loadResult(tooLittleBand, noDataBand, tooLittleBand))).toBeNull();
    expect(busierBand(loadResult(noDataBand, noDataBand, noDataBand))).toBeNull();
    // At the same load the lower band is named, and the busier-band line says so.
    expect(busierBand(loadResult(dataBand(40), dataBand(40), dataBand(40)))).toBe('wifi24');
    expect(higherLoadLine(en, loadResult(dataBand(40), dataBand(40), dataBand(40)))).toBe('40% (2.4 GHz)');
  });

  it('writes link rates and tooltip speeds in the host language', () => {
    const wireless = node({ap: 'ap', rssi: -35, txrate: 1201, mode: '11ax'} as MwsNode['backhaul']);
    const wired = node({ap: null, speed: '1000', duplex: 'full'} as MwsNode['backhaul']);

    expect(edgeLinkValue(ru, wireless)).toBe('1,2 Гбит/с');
    expect(edgeTooltip(ru, wireless)).toBe('Беспроводное · −35 дБм · 1,2 Гбит/с · 11ax');
    expect(edgeTooltip(ru, wired)).toBe('Проводное · 1 Гбит/с · full дуплекс');
  });
});
