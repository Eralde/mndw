import type {Client, ClientsSnapshot} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import {clientHosts} from './client-hosts';

function testClient(overrides: Partial<Client> & Pick<Client, 'mac' | 'link'>): Client {
  return {
    mac: overrides.mac,
    macKind: 'global',
    name: null,
    hostname: null,
    displayName: overrides.mac,
    registered: false,
    ipv4: null,
    ipv6: [],
    segment: null,
    online: true,
    uptime: null,
    firstSeen: null,
    lastSeen: null,
    traffic: null,
    lastLink: null,
    ...overrides,
  };
}

function snapshot(clients: readonly Client[]): ClientsSnapshot {
  return {clients, extenders: [], source: 'device-list', issues: [], memory: 'unavailable', readAt: 0};
}

const CONTROLLER = {kind: 'controller'} as const;
const EXTENDER = {kind: 'extender', cid: '1a2c4e6a-0000-4000-8000-0000000000a1'} as const;

describe('clientHosts', () => {
  it('keeps the extender cid and port of a wired client', () => {
    const host = testClient({
      mac: '02:7d:4a:91:d0:02',
      displayName: 'Hero 4G+',
      registered: true,
      ipv4: '192.168.1.52',
      uptime: 4981,
      lastSeen: 0,
      link: {kind: 'wired', node: EXTENDER, port: '0', speed: 1000},
    });

    expect(clientHosts(snapshot([host]))).toEqual([
      {
        mac: '02:7d:4a:91:d0:02',
        name: 'Hero 4G+',
        registered: true,
        ip: '192.168.1.52',
        uptime: 4981,
        lastSeen: 0,
        connection: 'wired',
        port: '0',
        speed: 1000,
        active: true,
        mwsCid: EXTENDER.cid,
      },
    ]);
  });

  it('maps Wi-Fi on an extender to that extender', () => {
    const hosts = clientHosts(snapshot([
      testClient({
        mac: '02:7d:4a:91:d0:04',
        displayName: 'Tablet',
        link: {
          kind: 'wifi',
          node: EXTENDER,
          accessPoint: 'WifiMaster1/AccessPoint0',
          band: '5',
          mlo: false,
          rssi: null,
          txRate: null,
          spatialStreams: null,
        },
      }),
    ]));

    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({
      name: 'Tablet',
      connection: 'wifi',
      port: null,
      speed: null,
      mwsCid: EXTENDER.cid,
    });
  });

  it('keeps an unknown connection without a port, speed or cid', () => {
    const hosts = clientHosts(snapshot([
      testClient({
        mac: '02:7d:4a:91:d0:06',
        displayName: 'Smart TV',
        link: {kind: 'unknown', node: CONTROLLER},
      }),
    ]));

    expect(hosts).toEqual([
      {
        mac: '02:7d:4a:91:d0:06',
        name: 'Smart TV',
        registered: false,
        ip: null,
        uptime: null,
        lastSeen: null,
        connection: 'unknown',
        port: null,
        speed: null,
        active: true,
        mwsCid: null,
      },
    ]);
  });

  it('drops offline clients as the map has always done', () => {
    const hosts = clientHosts(snapshot([
      testClient({
        mac: '02:7d:4a:91:d0:01',
        displayName: 'Desktop PC',
        link: {kind: 'wired', node: CONTROLLER, port: '2', speed: 1000},
      }),
      testClient({
        mac: '02:7d:4a:91:d0:02',
        displayName: 'Former Client',
        online: false,
        link: {kind: 'unknown', node: null},
      }),
    ]));

    expect(hosts.map((host) => host.name)).toEqual(['Desktop PC']);
  });
});
