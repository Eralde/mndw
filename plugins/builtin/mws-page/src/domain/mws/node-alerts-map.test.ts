import {describe, expect, it} from 'vitest';
import type {MwsWlanNetwork} from '../../api/rci.types';
import type {MwsNode} from './mws.types';
import {alertsByNode} from './node-alerts-map';
import type {WlanSecurity} from './node-alerts';

function node(id: string, overrides: Partial<MwsNode> = {}, children: MwsNode[] = []): MwsNode {
  return {
    id,
    cid: null,
    name: id,
    model: null,
    ip: null,
    mac: id,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: children.map((child) => ({type: 'wireless', node: child})),
    clients: [],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...overrides,
  };
}

const wpa3Network: MwsWlanNetwork = {
  id: 'DEFAULT__',
  ssid: 'Home',
  enabled: true,
  bands: ['0'],
  segment: 'Bridge0',
  encryption: 'wpa3',
  hasPsk: true,
  saeExtKey: false,
  gcmp256: false,
};
const security: WlanSecurity = {networks: [wpa3Network], radiusSegments: new Set()};

describe('alertsByNode', () => {
  const forest = (): MwsNode[] => [
    node(
      'ctl',
      {isController: true, capabilities: {wpa3: false}, deviceErrors: ['ignored']},
      [
        node('a', {capabilities: {wpa3: false}}, [node('deep', {deleted: true})]),
        node('b', {capabilities: {wpa3: true}}),
      ],
    ),
  ];

  it('lists the nodes that have alerts, at any depth, and leaves out the others', () => {
    const result = alertsByNode(forest(), security);

    expect([...result.keys()].sort()).toEqual(['a', 'deep']);
    expect(result.get('a')?.map((alert) => alert.kind)).toEqual(['no-wpa3']);
    expect(result.get('deep')?.map((alert) => alert.kind)).toEqual(['deleting']);
  });

  it('never lists the controller', () => {
    expect(alertsByNode(forest(), security).has('ctl')).toBe(false);
  });

  it('works out only device errors and removal while the networks are unknown', () => {
    const result = alertsByNode(forest(), null);

    expect([...result.keys()]).toEqual(['deep']);
  });

  it('is empty for no nodes', () => {
    expect(alertsByNode([], security).size).toBe(0);
  });
});
