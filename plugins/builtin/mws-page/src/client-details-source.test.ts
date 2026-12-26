import {Subject} from 'rxjs';
import {describe, expect, it} from 'vitest';
import type {MwsClient, MwsNode} from './domain/mws/mws.types';
import {LiveMapClientDetailsSource} from './client-details-source';

function client(name: string, mac = '02:7D:4A:91:C3:43'): MwsClient {
  return {
    mac,
    name,
    registered: false,
    ip: '192.168.1.23',
    uptime: 192,
    lastSeen: 12,
    connection: 'wifi',
    port: null,
    speed: null,
    active: true,
  };
}

function node(name: string, clients: MwsClient[] = [], children: MwsNode[] = []): MwsNode {
  return {
    id: name,
    cid: null,
    name,
    model: null,
    ip: null,
    mac: `02:7d:4a:91:c3:${name === 'Node A' ? '10' : '11'}`,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: children.map((child) => ({type: 'wireless', node: child})),
    clients,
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
  };
}

describe('LiveMapClientDetailsSource', () => {
  it('follows the client MAC when it roams and retains its last details after leaving the list', () => {
    const snapshots = new Subject<MwsNode[]>();
    const source = new LiveMapClientDetailsSource(snapshots);
    const controller = new AbortController();
    const seen: Array<{client: string; node: string; connected: boolean} | null> = [];

    source.open('02:7d:4a:91:c3:43', controller.signal).subscribe((details) => {
      seen.push(
        details === null
          ? null
          : {client: details.client.name, node: details.node.name, connected: details.connected},
      );
    });

    snapshots.next([node('Node A', [client('Phone')])]);
    snapshots.next([node('Node A', [], [node('Node B', [client('Phone renamed')])])]);
    snapshots.next([node('Node A')]);

    expect(seen).toEqual([
      {client: 'Phone', node: 'Node A', connected: true},
      {client: 'Phone renamed', node: 'Node B', connected: true},
      {client: 'Phone renamed', node: 'Node B', connected: false},
    ]);
  });

  it('advances last-seen age while the client remains disconnected', () => {
    let now = 1_000;
    const snapshots = new Subject<MwsNode[]>();
    const source = new LiveMapClientDetailsSource(snapshots, () => now);
    const controller = new AbortController();
    const seen: Array<number | null> = [];

    source.open('02:7d:4a:91:c3:43', controller.signal).subscribe((details) => {
      seen.push(details?.client.lastSeen ?? null);
    });

    snapshots.next([node('Node A', [client('Phone')])]);
    snapshots.next([node('Node A')]);

    now += 60_000;

    snapshots.next([node('Node A')]);

    expect(seen).toEqual([12, 12, 72]);
  });

  it('completes when the overlay abort signal fires', () => {
    const snapshots = new Subject<MwsNode[]>();
    const source = new LiveMapClientDetailsSource(snapshots);
    const controller = new AbortController();
    let completed = false;

    source.open('02:7d:4a:91:c3:43', controller.signal).subscribe({complete: () => {
      completed = true;
    }});
    controller.abort();

    expect(completed).toBe(true);
  });
});
