import {describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlert} from '../../domain/mws/node-alerts';
import type {ParentHint} from '../../domain/mws/parent-hints';
import {buildNodeRows, compareIpStrings, filterNodeRows} from './node-rows';

function node(
  id: string,
  name: string,
  options: {
    clients?: number;
    uptime?: number | null;
    ip?: string | null;
    firmware?: string | null;
    firmwareAvailable?: string | null;
    online?: boolean;
    children?: MwsNode[];
  } = {},
): MwsNode {
  return {
    id,
    cid: null,
    name,
    model: null,
    ip: options.ip ?? null,
    mac: id,
    isController: false,
    isOnline: options.online ?? true,
    fw: options.firmware ?? null,
    fwAvailable: options.firmwareAvailable ?? null,
    system: options.uptime === undefined ? null : {
      cpuload: null,
      memoryUsed: null,
      memoryTotal: null,
      uptime: options.uptime,
    },
    backhaul: null,
    parent: null,
    children: (options.children ?? []).map((child) => ({type: 'wired', node: child})),
    clients: Array.from(
      {length: options.clients ?? 0},
      (_, index) => ({
        mac: `${id}-${index}`,
        name: `Client ${index}`,
        ip: null,
        uptime: null,
        lastSeen: null,
        wired: false,
        active: true,
      }),
    ),
  };
}

describe('node row construction and filtering', () => {
  it('flattens controller and nested extender nodes in source order', () => {
    const nested = node('nested', 'Nested');
    const extender = node('extender', 'Extender', {children: [nested]});
    const controller = node('controller', 'Controller', {children: [extender]});

    expect(buildNodeRows([controller]).map((row) => row.id)).toEqual([
      'controller',
      'extender',
      'nested',
    ]);
  });

  it('gives every row the alerts of its node, and an empty list to a node without any', () => {
    const alert: NodeAlert = {kind: 'no-wpa3', message: null};
    const rows = buildNodeRows([node('a', 'A', {children: [node('b', 'B')]})], new Map([['b', [alert]]]));

    expect(rows.map((row) => row.alerts)).toEqual([[], [alert]]);
    expect(buildNodeRows([node('a', 'A')]).map((row) => row.alerts)).toEqual([[]]);
  });

  it('gives every row the hints of its node by MAC, and an empty list to a node without any', () => {
    const hint: ParentHint = {kind: 'flapping', count: 3};
    const rows = buildNodeRows(
      [node('a', 'A', {children: [node('b', 'B')]})],
      new Map(),
      new Map([['b', [hint]]]),
    );

    expect(rows.map((row) => row.hints)).toEqual([[], [hint]]);
  });

  it('filters by node name only and treats whitespace as no filter', () => {
    const rows = buildNodeRows([
      node('alpha', 'Alpha', {ip: '10.0.0.1'}),
      node('beta', 'Beta', {ip: '10.0.0.2'}),
    ]);

    expect(filterNodeRows(rows, 'ALP').map((row) => row.id)).toEqual(['alpha']);
    expect(filterNodeRows(rows, '10.0.0.2')).toEqual([]);
    expect(filterNodeRows(rows, '   ')).toEqual(rows);
  });
});

describe('comparing IP addresses', () => {
  it('goes by the numbers, and leaves the place of what is not an address', () => {
    expect(['10.0.0.10', '10.0.0.9', '9.0.0.1'].sort(compareIpStrings)).toEqual(['9.0.0.1', '10.0.0.9', '10.0.0.10']);
    expect(compareIpStrings('not an address', '10.0.0.1')).toBe(0);
  });
});
