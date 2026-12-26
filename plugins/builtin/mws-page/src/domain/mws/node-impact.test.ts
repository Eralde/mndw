import {describe, expect, it} from 'vitest';
import {computeNodeImpact} from './node-impact';
import type {MwsClient, MwsNode} from './mws.types';

const client = (name: string, overrides: Partial<MwsClient> = {}): MwsClient => {
  return {
    mac: `aa:00:00:00:00:${name.length.toString(16).padStart(2, '0')}`,
    name,
    registered: true,
    ip: null,
    uptime: null,
    lastSeen: null,
    connection: 'wifi',
    port: null,
    speed: null,
    active: true,
    ...overrides,
  };
};

const node = (id: string, overrides: Partial<MwsNode> = {}): MwsNode => {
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
    children: [],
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
};

const attach = (parent: MwsNode, child: MwsNode, type: 'wired' | 'wireless'): void => {
  child.parent = {type, node: parent};

  parent.children.push({type, node: child});
};

describe('computeNodeImpact', () => {
  it('lists the node own active clients and no one else', () => {
    const controller = node('ctl', {isController: true, clients: [client('Laptop')]});
    const extender = node('ext', {clients: [client('Phone'), client('Old tablet', {active: false})]});

    attach(controller, extender, 'wireless');

    expect(computeNodeImpact([controller], 'ext')).toEqual({
      clients: [{mac: 'aa:00:00:00:00:05', name: 'Phone'}],
      extenders: [],
    });
  });

  it('lists nested extenders, wired and wireless, with their client counts, parents before children', () => {
    const controller = node('ctl', {isController: true});
    const first = node('first');
    const wired = node('wired', {clients: [client('A'), client('B')]});
    const nested = node('nested', {clients: [client('C')]});
    const sibling = node('sibling');

    attach(controller, first, 'wireless');
    attach(first, wired, 'wired');
    attach(wired, nested, 'wireless');
    attach(controller, sibling, 'wired');

    expect(computeNodeImpact([controller], 'first').extenders).toEqual([
      {id: 'wired', name: 'wired', clientCount: 2},
      {id: 'nested', name: 'nested', clientCount: 1},
    ]);
  });

  it('counts only active clients of a node below', () => {
    const first = node('first');
    const child = node('child', {clients: [client('A'), client('B', {active: false})]});

    attach(first, child, 'wired');

    expect(computeNodeImpact([first], 'first').extenders).toEqual([{id: 'child', name: 'child', clientCount: 1}]);
  });

  it('is empty for an offline node, for an offline node below, and for an unknown id', () => {
    const controller = node('ctl', {isController: true});
    const offline = node('offline', {isOnline: false, clients: [client('Ghost')]});
    const online = node('online');
    const below = node('below', {isOnline: false});

    attach(controller, offline, 'wireless');
    attach(controller, online, 'wireless');
    attach(online, below, 'wired');

    expect(computeNodeImpact([controller], 'offline')).toEqual({clients: [], extenders: []});
    expect(computeNodeImpact([controller], 'online')).toEqual({clients: [], extenders: []});
    expect(computeNodeImpact([controller], 'missing')).toEqual({clients: [], extenders: []});
  });

  it('terminates on a tree that loops back to the node', () => {
    const first = node('first');
    const second = node('second');

    attach(first, second, 'wired');
    attach(second, first, 'wired');

    expect(computeNodeImpact([first], 'first').extenders).toEqual([{id: 'second', name: 'second', clientCount: 0}]);
  });
});
