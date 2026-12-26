import {describe, expect, it} from 'vitest';
import {buildMap} from '../domain/mws/map-builder';
import type {MwsNode} from '../domain/mws/mws.types';
import {applyConnectionMockNodes} from './connection-mock-data';
import {createLargeMockSnapshot, extenderMac} from './large-mock-data';

function collect(roots: MwsNode[]): MwsNode[] {
  return roots.flatMap((root) => [root, ...collect(root.children.map((link) => link.node))]);
}

describe('connection mock data', () => {
  it('puts one extender into each state and leaves the others and the controller alone', () => {
    const snapshot = createLargeMockSnapshot(8, 0);
    const forest = buildMap(
      snapshot.members,
      snapshot.hosts,
      {mac: '02:00:00:00:00:00', ip: null, name: 'Mock', model: null, firmware: null, interfaceUptime: null,
        isOnline: true},
    );
    const states = new Map(collect(applyConnectionMockNodes(forest)).map((node) => [node.mac, node.connectionState]));

    expect(states.get(extenderMac(5))).toBe('rebooting');
    expect(states.get(extenderMac(7))).toBe('reconnecting');
    expect([...states.values()].filter((state) => state !== undefined)).toHaveLength(2);
    expect(states.get('02:00:00:00:00:00')).toBeUndefined();
  });
});
