import type {Client} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import {type ClientRecord, filterVisibleClients, toClientRecord} from './clients.js';

function client(overrides: Partial<Client> = {}): Client {
  return {
    mac: '02:7d:4a:91:c3:43',
    macKind: 'random',
    name: 'Client A',
    hostname: 'client-a',
    displayName: 'Client A',
    registered: true,
    ipv4: '192.168.1.46',
    ipv6: [],
    segment: null,
    online: true,
    link: {kind: 'wired', node: {kind: 'controller'}, port: '2', speed: 1000},
    uptime: 1483,
    firstSeen: null,
    lastSeen: 12,
    traffic: {rx: 1000, tx: 500},
    lastLink: null,
    ...overrides,
  };
}

function offline(overrides: Partial<Client> = {}): Client {
  return client({
    mac: '02:7d:4a:91:c3:54',
    name: 'Former Client A',
    hostname: null,
    displayName: 'Former Client A',
    ipv4: null,
    online: false,
    link: {kind: 'unknown', node: null},
    uptime: 0,
    lastSeen: null,
    traffic: null,
    ...overrides,
  });
}

function names(records: ClientRecord[]): string[] {
  return records.map((record) => record.displayName);
}

describe('toClientRecord — wired and Wi-Fi views', () => {
  it('maps a wired client with its port and speed', () => {
    expect(toClientRecord(client())).toEqual({
      mac: '02:7d:4a:91:c3:43',
      displayName: 'Client A',
      hostname: 'client-a',
      ip: '192.168.1.46',
      link: 'up',
      active: true,
      connectionType: 'wired',
      connection: {speed: 1000, port: '2'},
      uptime: 1483,
      lastSeen: 12,
      traffic: {rx: 1000, tx: 500},
    });
  });

  it('keeps missing wired details null', () => {
    const record = toClientRecord(client({
      link: {kind: 'wired', node: {kind: 'controller'}, port: null, speed: null},
    }));

    expect(record.connection).toEqual({speed: null, port: null});
  });

  it('maps a Wi-Fi client with its access point, rate, streams, and RSSI', () => {
    const record = toClientRecord(client({
      link: {
        kind: 'wifi',
        node: {kind: 'extender', cid: 'cid-1'},
        accessPoint: 'WifiMaster1/AccessPoint0',
        band: '5',
        mlo: false,
        rssi: -42,
        txRate: 866,
        spatialStreams: 2,
      },
    }));

    expect(record.connectionType).toBe('wireless');
    expect(record.connection).toEqual({
      accessPointId: 'WifiMaster1/AccessPoint0',
      txss: 2,
      txrate: 866,
      rssi: -42,
    });
  });

  it('keeps zero values reported for a Wi-Fi client, including RSSI 0', () => {
    const record = toClientRecord(client({
      link: {
        kind: 'wifi',
        node: {kind: 'controller'},
        accessPoint: 'ap-1',
        band: '2.4',
        mlo: false,
        rssi: 0,
        txRate: 0,
        spatialStreams: 0,
      },
    }));

    expect(record.connection).toEqual({
      accessPointId: 'ap-1',
      txss: 0,
      txrate: 0,
      rssi: 0,
    });
  });

  it('defaults missing Wi-Fi counters and keeps a missing RSSI null', () => {
    const record = toClientRecord(client({
      link: {
        kind: 'wifi',
        node: {kind: 'controller'},
        accessPoint: null,
        band: null,
        mlo: true,
        rssi: null,
        txRate: null,
        spatialStreams: null,
      },
    }));

    expect(record.connection).toEqual({accessPointId: '', txss: 0, txrate: 0, rssi: null});
  });
});

describe('toClientRecord — unknown and offline views', () => {
  it('shows an online host with neither port nor access point as unknown, not wired', () => {
    const record = toClientRecord(client({link: {kind: 'unknown', node: {kind: 'controller'}}}));

    expect(record.connectionType).toBe('unknown');
    expect(record.connection).toBeNull();
    expect(record.active).toBe(true);
    expect(record.link).toBe('up');
  });

  it('marks an offline client inactive and down', () => {
    const record = toClientRecord(offline());

    expect(record.active).toBe(false);
    expect(record.link).toBe('down');
    expect(record.connectionType).toBe('unknown');
    expect(record.connection).toBeNull();
  });
});

describe('toClientRecord — traffic counters', () => {
  it('keeps rx and tx as the device reports them without swapping them', () => {
    const record = toClientRecord(client({traffic: {rx: 1200, tx: 340}}));

    expect(record.traffic).toEqual({rx: 1200, tx: 340});
  });

  it('keeps missing traffic counters null', () => {
    expect(toClientRecord(client({traffic: null})).traffic).toBeNull();
  });
});

describe('filterVisibleClients', () => {
  const records = [toClientRecord(client()), toClientRecord(offline())];

  it('hides inactive clients when showOffline is false', () => {
    expect(names(filterVisibleClients(records, false))).toEqual(['Client A']);
  });

  it('reveals inactive clients when showOffline is true', () => {
    expect(names(filterVisibleClients(records, true))).toEqual(['Client A', 'Former Client A']);
  });

  it('does not mutate its input', () => {
    filterVisibleClients(records, false);

    expect(records).toHaveLength(2);
  });
});
