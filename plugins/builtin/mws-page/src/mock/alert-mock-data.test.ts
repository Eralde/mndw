import {describe, expect, it} from 'vitest';
import {dualBandSegments} from '../api/client-wifi-limits';
import {alertsByNode} from '../domain/mws/node-alerts-map';
import {createLargeMockSnapshot, extenderMac} from './large-mock-data';
import {applyAlertMockNodes, createMockWlanSecurity} from './alert-mock-data';
import {applyLoadMockNodes} from './load-mock-data';
import {buildMap} from '../domain/mws/map-builder';

const roots = (extenders: number) => {
  const snapshot = createLargeMockSnapshot(extenders, 0);
  const forest = buildMap(
    snapshot.members,
    snapshot.hosts,
    {mac: '02:00:00:00:00:00', ip: null, name: 'Mock', model: null, firmware: null, interfaceUptime: null,
      isOnline: true},
  );

  return applyAlertMockNodes(applyLoadMockNodes(forest));
};

describe('alert mock data', () => {
  it('gives the first mock extenders one alert case each, and the controller nothing', () => {
    const forest = roots(8);
    const alerts = alertsByNode(forest, createMockWlanSecurity());
    const kinds = (index: number): string[] => (alerts.get(extenderMac(index)) ?? []).map((alert) => alert.kind);

    expect(kinds(0)).toEqual(['no-wpa3']);
    expect(kinds(1)).toEqual(['device-error', 'device-error']);
    expect(kinds(2)).toEqual(['no-wpa3', 'no-sae-ext-key', 'no-gcmp256']);
    expect(kinds(3)).toEqual(['deleting']);
    expect(kinds(4)).toEqual([]);
    expect(kinds(6)).toEqual(['device-error']);
    expect(alerts.has('02:00:00:00:00:00')).toBe(false);
  });

  it('gives one mock extender a modem', () => {
    const modems: string[] = [];
    const stack = [...roots(8)];

    while (stack.length > 0) {
      const node = stack.pop();

      if (node === undefined) {
        continue;
      }

      if (node.hasModem) {
        modems.push(node.mac);
      }

      stack.push(...node.children.map((link) => link.node));
    }

    expect(modems).toEqual([extenderMac(4)]);
  });

  it('makes the mock networks need WPA3, SAE-EXT and GCMP-256 but not OWE or EAP', () => {
    const security = createMockWlanSecurity();

    expect(security.networks.some((network) => network.enabled && network.encryption === 'wpa3')).toBe(true);
    expect(security.networks.some((network) => network.encryption === 'owe')).toBe(false);
    expect(security.radiusSegments.size).toBe(0);
    expect(dualBandSegments(security.networks)).toEqual(['Bridge0', 'Bridge1']);
  });
});
