import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import type {MwsNode} from './mws.types';
import {nodeNameOrMac, nodeNamesByMac, parentHintText} from './parent-hint-text';
import type {ParentHint} from './parent-hints';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

const node = (mac: string, name: string, children: MwsNode[] = []): MwsNode => ({
  id: mac,
  cid: null,
  name,
  model: null,
  ip: null,
  mac,
  isController: false,
  isOnline: true,
  fw: null,
  fwAvailable: null,
  system: null,
  backhaul: null,
  parent: null,
  children: children.map((child) => ({type: 'wireless' as const, node: child})),
  clients: [],
  dualBand: true,
  hwId: null,
  ports: [],
  fwUpdateAvailable: false,
  fwUpdateSandboxes: [],
  wirelessBands: [],
  deviceErrors: [],
  deleted: false,
  capabilities: {},
  hasModem: false,
});

const names = nodeNamesByMac([node('aa', 'Router', [node('bb', 'Hall', [node('cc', 'Attic')])])]);
const en = createTestI18n(enCatalog);

describe('nodeNamesByMac', () => {
  it('names every node of the forest, nested ones too, and shows an unknown MAC as itself', () => {
    expect([...names]).toEqual([['aa', 'Router'], ['bb', 'Hall'], ['cc', 'Attic']]);
    expect(nodeNameOrMac(names, 'bb')).toBe('Hall');
    expect(nodeNameOrMac(names, 'zz')).toBe('zz');
    expect(nodeNameOrMac(names, null)).toBe('—');
  });
});

describe('parentHintText', () => {
  const rssi: ParentHint = {
    kind: 'weaker-than-before',
    basis: 'rssi',
    before: {mac: 'bb', rssi: -55.4, txrate: 400},
    now: {mac: 'aa', rssi: -78.6, txrate: 300},
  };
  const rate: ParentHint = {
    kind: 'weaker-than-before',
    basis: 'txrate',
    before: {mac: 'bb', rssi: -60, txrate: 400.4},
    now: {mac: 'zz', rssi: -62, txrate: 100},
  };

  it('says "may" and names both parents and both readings, rounded', () => {
    expect(parentHintText(rssi, names, en)).toBe(
      'May have picked a weaker connection: via Hall it had −55 dBm, now −79 dBm via Router.',
    );
    expect(parentHintText(rate, names, en)).toBe(
      'May have picked a slower connection: via Hall it had 400 Mbit/s, now 100 Mbit/s via zz.',
    );
  });

  it('counts the changes of a flapping extender', () => {
    expect(parentHintText({kind: 'flapping', count: 4}, names, en)).toBe(
      'Changed its connection 4 times in the last hour.',
    );
  });

  it('has the same hints in Russian', () => {
    const ru = createTestI18n(ruCatalog, 'ru');

    expect(parentHintText({kind: 'flapping', count: 4}, names, ru)).toBe('Сменил подключение 4 раз за последний час.');
    expect(parentHintText(rate, names, ru)).toContain('Возможно, выбрано более медленное подключение');
  });
});
