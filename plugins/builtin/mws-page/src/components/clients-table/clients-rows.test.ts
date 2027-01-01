import {describe, expect, it} from 'vitest';
import type {MwsClient, MwsNode, MwsOfflineClient} from '../../domain/mws/mws.types';
import {buildClientRows, filterRows, nodeNamesByCid, sortRows, zoneNodeNames} from './clients-rows';

function client(
  mac: string,
  name: string,
  ip: string | null,
  uptime: number | null,
  wired: boolean,
): MwsClient {
  return {
    mac,
    name,
    registered: false,
    ip,
    uptime,
    lastSeen: null,
    connection: wired ? 'wired' : 'wifi',
    port: null,
    speed: null,
    active: true,
  };
}

function node(id: string, name: string, clients: MwsClient[] = [], children: MwsNode[] = []): MwsNode {
  return {
    id,
    cid: null,
    name,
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
    children: children.map((child) => ({type: 'wired', node: child})),
    clients,
  };
}

function fixtureRoots(): MwsNode[] {
  const child = node('child-a', 'Child-A', [client('client-3', 'Gamma', '10.0.0.3', 30, true)]);
  const rootA = node(
    'root-a',
    'Root-A',
    [
      client('client-1', 'Alpha', '10.0.0.2', 20, false),
      client('client-2', 'Beta', '10.0.0.10', null, true),
    ],
    [child],
  );
  const rootB = node('root-b', 'Root-B', [client('client-4', 'Delta', null, 10, false)]);

  return [rootA, rootB];
}

describe('client row construction', () => {
  it('emits clients in recursive pre-order without reversing siblings', () => {
    const rows = buildClientRows(fixtureRoots());

    expect(rows.map((row) => `${row.node?.id}:${row.client.mac}`)).toEqual([
      'root-a:client-1',
      'root-a:client-2',
      'child-a:client-3',
      'root-b:client-4',
    ]);
  });
});

function away(mac: string, name: string, overrides: Partial<MwsOfflineClient> = {}): MwsOfflineClient {
  return {...client(mac, name, null, null, false), connection: 'unknown', active: false, remembered: null,
    ...overrides};
}

describe('clients that are not online', () => {
  const offline = [away('off-2', 'Zulu'), away('off-1', 'Echo'), away('off-3', 'alpha')];
  const all = (): ReturnType<typeof buildClientRows> => buildClientRows(fixtureRoots(), offline);

  it('come after every online client, by name, and belong to no node', () => {
    const rows = all();

    expect(rows.map((row) => row.client.mac)).toEqual([
      'client-1',
      'client-2',
      'client-3',
      'client-4',
      'off-3',
      'off-1',
      'off-2',
    ]);
    expect(rows.slice(4).map((row) => row.node)).toEqual([null, null, null]);
  });

  it.each(['name', 'node', 'link', 'ip', 'mac', 'uptime'] as const)(
    'stay under the online clients when sorting by %s, in both directions',
    (key) => {
      for (const dir of ['asc', 'desc'] as const) {
        const macs = sortRows(all(), key, dir).map((row) => row.client.mac);

        expect(macs.slice(4).sort()).toEqual(['off-1', 'off-2', 'off-3']);
        expect(macs.slice(0, 4).sort()).toEqual(['client-1', 'client-2', 'client-3', 'client-4']);
      }
    },
  );

  it('keep the order by name where the column has nothing to say about them', () => {
    for (const key of ['ip', 'uptime', 'node', 'link'] as const) {
      expect(sortRows(all(), key, 'desc').slice(4).map((row) => row.client.name)).toEqual(['alpha', 'Echo', 'Zulu']);
    }
  });

  it('are searched by the same fields as the others', () => {
    expect(filterRows(all(), 'ALP').map((row) => row.client.mac)).toEqual(['client-1', 'off-3']);
    expect(filterRows(all(), 'off-2').map((row) => row.client.mac)).toEqual(['off-2']);
    expect(filterRows(all(), 'root-b').map((row) => row.client.mac)).toEqual(['client-4']);
  });
});

describe('client row filtering', () => {
  it.each([
    ['name', 'alpha'],
    ['ip', '10.0.0.10'],
    ['mac', 'CLIENT-3'],
    ['node', 'child-a'],
  ])('matches case-insensitively by %s', (_field, query) => {
    const rows = buildClientRows(fixtureRoots());

    expect(filterRows(rows, query)).toHaveLength(1);
  });

  it('returns all rows for an empty or whitespace query', () => {
    const rows = buildClientRows(fixtureRoots());

    expect(filterRows(rows, '')).toEqual(rows);
    expect(filterRows(rows, '   ')).toEqual(rows);
  });
});

describe('client row sorting', () => {
  const rows = buildClientRows(fixtureRoots());

  it('sorts names and node names in both directions', () => {
    expect(sortRows(rows, 'name', 'asc').map((row) => row.client.name)).toEqual([
      'Alpha',
      'Beta',
      'Delta',
      'Gamma',
    ]);
    expect(sortRows(rows, 'node', 'desc').map((row) => row.node?.name)).toEqual([
      'Root-B',
      'Root-A',
      'Root-A',
      'Child-A',
    ]);
  });

  it('sorts links with wired first in ascending order and wireless first in descending order', () => {
    expect(sortRows(rows, 'link', 'asc').map((row) => row.client.connection)).toEqual([
      'wired',
      'wired',
      'wifi',
      'wifi',
    ]);
    expect(sortRows(rows, 'link', 'desc').map((row) => row.client.connection)).toEqual([
      'wifi',
      'wifi',
      'wired',
      'wired',
    ]);
  });

  it('puts clients with an unreported connection after Wi-Fi when sorting links ascending', () => {
    const unknown = {...client('client-9', 'Zeta', null, 5, false), connection: 'unknown' as const};
    const mixed = buildClientRows([node('root-c', 'Root-C', [unknown, client('client-8', 'Eta', null, 6, false)])]);

    expect(sortRows(mixed, 'link', 'asc').map((row) => row.client.connection)).toEqual(['wifi', 'unknown']);
  });

  it('sorts IP addresses numerically by octet and keeps null last', () => {
    expect(sortRows(rows, 'ip', 'asc').map((row) => row.client.ip)).toEqual([
      '10.0.0.2',
      '10.0.0.3',
      '10.0.0.10',
      null,
    ]);
    expect(sortRows(rows, 'ip', 'desc').map((row) => row.client.ip)).toEqual([
      '10.0.0.10',
      '10.0.0.3',
      '10.0.0.2',
      null,
    ]);

    const invalidRows = buildClientRows([
      node('invalid', 'Invalid', [client('invalid-client', 'Invalid', 'not-an-ip', 1, false)]),
      node('null', 'Null', [client('null-client', 'Null', null, 2, false)]),
    ]);

    expect(sortRows(invalidRows, 'ip', 'asc').map((row) => row.client.ip)).toEqual(['not-an-ip', null]);
  });

  it('sorts uptime numerically and keeps null last in both directions', () => {
    expect(sortRows(rows, 'uptime', 'asc').map((row) => row.client.uptime)).toEqual([10, 20, 30, null]);
    expect(sortRows(rows, 'uptime', 'desc').map((row) => row.client.uptime)).toEqual([30, 20, 10, null]);
  });

  it('sorts MAC addresses case-insensitively in both directions', () => {
    expect(sortRows(rows, 'mac', 'asc').map((row) => row.client.mac)).toEqual([
      'client-1',
      'client-2',
      'client-3',
      'client-4',
    ]);
    expect(sortRows(rows, 'mac', 'desc').map((row) => row.client.mac)).toEqual([
      'client-4',
      'client-3',
      'client-2',
      'client-1',
    ]);
  });

  it('preserves source order for equal sort keys', () => {
    const equalRows = buildClientRows([
      node(
        'root',
        'Root',
        [
          client('a', 'Same', '192.168.1.1', 1, true),
          client('b', 'Same', '192.168.1.2', 2, false),
        ],
      ),
    ]);

    expect(sortRows(equalRows, 'name', 'asc')).toEqual(equalRows);
  });
});

describe('zone node names', () => {
  const controller = {...node('ctl', 'Controller', [], [{...node('ext', 'Extender'), cid: 'cid-ext'}]),
    isController: true};
  const removed = {...node('gone', 'Gone'), cid: 'cid-gone', deleted: true};

  it('names the controller by the cid it was given, and skips removed nodes', () => {
    const names = nodeNamesByCid([controller, removed], 'cid-ctl');

    expect([...names.entries()]).toEqual([['cid-ctl', 'Controller'], ['cid-ext', 'Extender']]);
  });

  it('lists the names in the stored order, or nothing when one cid has no node', () => {
    const names = nodeNamesByCid([controller], 'cid-ctl');

    expect(zoneNodeNames(['cid-ext', 'cid-ctl'], names)).toEqual(['Extender', 'Controller']);
    expect(zoneNodeNames(['cid-ext', 'cid-gone'], names)).toBeNull();
  });
});
