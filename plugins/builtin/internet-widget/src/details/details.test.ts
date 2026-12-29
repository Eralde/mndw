import '@mndw/ui/testing/setup';
import {createTestI18n} from '@mndw/sdk/testing';
import type {DeviceResponses} from '@rci-tools/interfaces';
import {describe, expect, it} from 'vitest';
import en from '../../i18n/en.json';
import ru from '../../i18n/ru.json';
import {DEV3811_RESPONSES, createCollection} from '../fixtures/model-fixture';
import nameServerFixture from '../fixtures/name-server.dev3811.json';
import routeFixture from '../fixtures/route.dev3811.json';
import statFixture from '../fixtures/stat.dev3811.json';
import {type WanConnection, buildConnections} from '../model/connections';
import {createDetailsRead} from '../rci/details';
import type {NameServer} from '../rci/name-servers';
import type {Route} from '../rci/routes';
import {ROWS_BY_KIND, buildDetails} from './index';
import {SIM_STATE_VALUES} from './mobile';

const WIFI = 'WifiMaster0/WifiStation0';
const GIGABIT = 'GigabitEthernet1';
const MOBILE = 'MwsMobile10';

const format = createTestI18n(en);

function read(): {
  stats: ReturnType<ReturnType<typeof createDetailsRead>['parse']>['stats'];
  routes: readonly Route[];
  nameServers: readonly NameServer[];
} {
  const result = createDetailsRead([GIGABIT, WIFI, MOBILE]).parse([
    statFixture[GIGABIT],
    statFixture[WIFI],
    statFixture[MOBILE],
    routeFixture,
    nameServerFixture,
  ]);

  return {stats: result.stats, routes: result.routes ?? [], nameServers: result.nameServers ?? []};
}

function rowsOf(
  connection: WanConnection | undefined,
  options: {routes?: readonly Route[]; nameServers?: readonly NameServer[]} = {},
): Record<string, string> {
  if (connection === undefined) {
    throw new Error('no such connection');
  }

  const {stats, routes, nameServers} = read();

  return Object.fromEntries(
    buildDetails({
      conn: connection,
      stat: stats.get(connection.id) ?? null,
      routes: options.routes ?? routes,
      nameServers: options.nameServers ?? nameServers,
      format,
    }).map(({id, value}) => [id, value]),
  );
}

function orderOf(connection: WanConnection | undefined): string[] {
  if (connection === undefined) {
    throw new Error('no such connection');
  }

  const {stats, routes, nameServers} = read();

  return buildDetails({conn: connection, stat: stats.get(connection.id) ?? null, routes, nameServers, format})
    .map(({id}) => id);
}

const connectionOf = (id: string, responses?: DeviceResponses): WanConnection | undefined => {
  return buildConnections(createCollection(responses)).find((connection) => connection.id === id);
};

describe('details rows from the fixtures', () => {
  it('lists the rows of a Wi-Fi connection in the order of its row list', () => {
    expect(orderOf(connectionOf(WIFI))).toEqual([
      'network',
      'access-point',
      'channel',
      'width',
      'rate',
      'standard',
      'signal',
      'ip',
      'mask',
      'gateway',
      'dns',
      'mac',
      'rx-bytes',
      'tx-bytes',
      'rx-speed',
      'tx-speed',
    ]);
    expect(rowsOf(connectionOf(WIFI))).toEqual({
      'network': 'dev',
      'access-point': 'aa:bb:cc:00:00:02',
      'channel': '3',
      'width': '20 MHz',
      'rate': '200 Mbps',
      'standard': '802.11n',
      'signal': '-14 dBm',
      'ip': '192.168.2.19',
      'mask': '255.255.255.0',
      'gateway': '192.168.2.1',
      'dns': '192.168.2.1',
      'mac': 'aa:bb:cc:00:00:03',
      'rx-bytes': '1.6 MB',
      'tx-bytes': '1.4 MB',
      'rx-speed': '1.3 Kb/s',
      'tx-speed': '1.5 Kb/s',
    });
  });

  it('lists the rows of an Ethernet connection with its cable down: the port, the MAC and the counters', () => {
    expect(rowsOf(connectionOf(GIGABIT))).toEqual({
      'port': '0',
      'mac': 'aa:bb:cc:00:00:01',
      'rx-bytes': '0 B',
      'tx-bytes': '0 B',
      'rx-speed': '0 b/s',
      'tx-speed': '0 b/s',
    });
  });

  it('lists the rows of a modem without a SIM: no IMEI, no empty operator, APN or signal', () => {
    const rows = rowsOf(connectionOf(MOBILE));

    expect(rows).toEqual({
      'modem': 'EG060V-EAAA',
      'sim': 'Not inserted',
      'connection-state': 'Initializing',
      'mac': 'aa:bb:cc:00:00:04',
      'rx-bytes': '4.4 kB',
      'tx-bytes': '488 B',
      'rx-speed': '0 b/s',
      'tx-speed': '0 b/s',
    });
    expect(JSON.stringify(rows)).not.toContain('REDACTED');
  });

  // A USB modem has the `Mobile` capability, so its rows come from the package's getters (`MwsMobile` has none).
  it.each([
    {name: 'no value in the reply', show: {}, rows: {}},
    {name: 'a zero signal and empty texts', show: {'signal-level': 0, 'sim': '', 'operator': ''}, rows: {}},
    {
      name: 'every value',
      show: {
        'operator': 'Operator',
        'mobile': 'LTE',
        'signal-level': 4,
        'apn': 'internet',
        'product': 'EC25',
        'sim': 'READY',
      },
      rows: {
        'operator': 'Operator',
        'network-type': 'LTE',
        'signal-level': '4',
        'apn': 'internet',
        'modem': 'EC25',
        'sim': 'Ready',
      },
    },
  ])('shows the modem rows of a USB modem with $name', ({show, rows}) => {
    const responses: DeviceResponses = {
      show: {UsbLte0: {id: 'UsbLte0', type: 'UsbLte', traits: ['Ip', 'Mobile'], state: 'up', ...show}},
      sc: {UsbLte0: {up: true, ip: {global: {order: 0, priority: 100}}}},
    };
    const modemRows = ['operator', 'network-type', 'signal-level', 'apn', 'modem', 'sim'];
    const shown = rowsOf(connectionOf('UsbLte0', responses));

    expect(Object.fromEntries(Object.entries(shown).filter(([id]) => modemRows.includes(id)))).toEqual(rows);
  });

  it('picks the gateway and the name servers of each connection by its own interface', () => {
    const connections = buildConnections(createCollection());

    expect(rowsOf(connections.find((connection) => connection.id === WIFI)).gateway).toBe('192.168.2.1');
    expect(rowsOf(connections.find((connection) => connection.id === GIGABIT)).gateway).toBeUndefined();
    expect(rowsOf(connections.find((connection) => connection.id === GIGABIT)).dns).toBeUndefined();
    expect(rowsOf(connections.find((connection) => connection.id === MOBILE)).gateway).toBeUndefined();
  });

  it('takes the default route and the servers of the connection even when other interfaces have their own', () => {
    const routes: Route[] = [
      {destination: '0.0.0.0/0', gateway: '10.9.9.1', interface: GIGABIT, metric: 5},
      {destination: '10.0.0.0/8', gateway: '10.8.8.1', interface: WIFI, metric: 1},
      {destination: '0.0.0.0/0', gateway: '192.168.2.254', interface: WIFI, metric: 2000},
      {destination: '0.0.0.0/0', gateway: '192.168.2.1', interface: WIFI, metric: 1000},
    ];
    const nameServers: NameServer[] = [
      {address: '10.9.9.53', interface: GIGABIT},
      {address: '192.168.2.1', interface: WIFI},
      {address: '192.168.2.1', interface: WIFI},
      {address: '8.8.8.8', interface: WIFI},
    ];
    const wifi = rowsOf(connectionOf(WIFI), {routes, nameServers});
    const gigabit = rowsOf(connectionOf(GIGABIT), {routes, nameServers});

    expect(wifi.gateway).toBe('192.168.2.1');
    expect(wifi.dns).toBe('192.168.2.1, 8.8.8.8');
    expect(gigabit.gateway).toBe('10.9.9.1');
    expect(gigabit.dns).toBe('10.9.9.53');
  });

  it('hides the rows that need a read while it has not come back', () => {
    const connection = connectionOf(WIFI);

    if (connection === undefined) {
      throw new Error('no Wi-Fi connection');
    }

    const ids = buildDetails({conn: connection, stat: null, routes: null, nameServers: null, format}).map(({id}) => id);

    expect(ids).not.toContain('gateway');
    expect(ids).not.toContain('dns');
    expect(ids).not.toContain('rx-bytes');
    expect(ids).not.toContain('rx-speed');
    expect(ids).not.toContain('tx-speed');
    expect(ids).toContain('ip');
  });
});

describe('details rows of tunnel, IPv4-over-IPv6 and plugged-in connections', () => {
  const tunnel: DeviceResponses = {
    show: {
      PPPoE0: {id: 'PPPoE0', type: 'PPPoE', traits: ['Ip', 'Ip6'], state: 'up', address: '100.64.0.7',
        mask: '255.255.255.255'},
      GigabitEthernet1: {
        id: 'GigabitEthernet1',
        type: 'GigabitEthernet',
        traits: ['Ip', 'Ip6', 'EthernetIp', 'GigabitEthernet'],
        state: 'up',
      },
      0: {id: 'GigabitEthernet1/0', type: 'Port', traits: ['EthernetPort'], label: '0', state: 'up'},
    },
    sc: {
      'PPPoE0': {
        up: true,
        connect: {via: 'GigabitEthernet1'},
        peer: 'pppoe.example.net',
        role: [{role: 'inet'}],
        ip: {global: {order: 0, priority: 100}},
      },
      'GigabitEthernet1': {up: true, description: 'Cable', ip: {global: {order: 1, priority: 700}}},
      'GigabitEthernet1/0': {up: true, role: [{role: 'inet', ifor: 'GigabitEthernet1'}]},
    },
    ipoe: {GigabitEthernet1: {'inet-port': '0', 'inet-vlan': '', 'iptv-port': '', 'voip-port': ''}},
  };
  const dsLite: DeviceResponses = {
    show: {
      'GigabitEthernet1': {
        id: 'GigabitEthernet1',
        type: 'GigabitEthernet',
        traits: ['Ip', 'Ip6', 'EthernetIp', 'GigabitEthernet'],
        global: true,
        state: 'up',
      },
      'GigabitEthernet1/DsLite0': {
        'id': 'GigabitEthernet1/DsLite0',
        'type': 'DsLite',
        'traits': ['Ip46'],
        'tunnel-remote-destination': '2001:db8::1',
        'summary': {layer: {conf: 'running', link: 'running', ipv4: 'running', ctrl: 'running'}},
      },
    },
    sc: {
      'GigabitEthernet1': {ip: {global: {order: 0, priority: 700}}},
      'GigabitEthernet1/DsLite0': {ip: {global: {order: 1, priority: 701}}},
    },
    ipoe: {GigabitEthernet1: {'inet-port': '', 'inet-vlan': '', 'iptv-port': '', 'voip-port': ''}},
  };

  it('lists the protocol, the lower interface and the server of a PPPoE connection', () => {
    const rows = rowsOf(
      connectionOf('PPPoE0', tunnel),
      {
        routes: [{destination: '0.0.0.0/0', gateway: '100.64.0.1', interface: 'PPPoE0', metric: 1}],
      },
    );

    expect(rows).toMatchObject({
      protocol: 'PPPoE',
      over: 'Cable',
      server: 'pppoe.example.net',
      ip: '100.64.0.7',
      gateway: '100.64.0.1',
    });
  });

  it('adds the tunnel rows and takes the gateway of the child when the parent has no default route', () => {
    const rows = rowsOf(
      connectionOf(GIGABIT, dsLite),
      {
        routes: [{destination: '0.0.0.0/0', gateway: '192.0.0.1', interface: 'GigabitEthernet1/DsLite0', metric: 1}],
      },
    );

    expect(rows['ip46-type']).toBe('DS-Lite');
    expect(rows['ip46-remote']).toBe('2001:db8::1');
    expect(rows['ip46-status']).toBeTruthy();
    expect(rows.gateway).toBe('192.0.0.1');
  });

  it('adds the link speed and the VLAN of an Ethernet connection whose cable is plugged in', () => {
    const responses = structuredClone(DEV3811_RESPONSES) as {
      show: Record<string, Record<string, unknown>>;
      ipoe: Record<string, Record<string, unknown>>;
    };

    Object.assign(responses.show['0'] ?? {}, {link: 'up', speed: 1000, duplex: 'full'});
    Object.assign(responses.ipoe[GIGABIT] ?? {}, {'inet-vlan': '100'});

    const rows = rowsOf(connectionOf(GIGABIT, responses as unknown as DeviceResponses));

    expect(rows.link).toBe('1000 Mbps, full duplex');
    expect(rows.vlan).toBe('100');
  });

  it('hides the tunnel rows of a connection without one', () => {
    const ids = Object.keys(rowsOf(connectionOf(GIGABIT)));

    expect(ids.filter((id) => id.startsWith('ip46-'))).toEqual([]);
  });
});

describe('speed rows', () => {
  const withSpeeds = (rxSpeed: number | null, txSpeed: number | null): Record<string, string> => {
    const connection = connectionOf(WIFI);
    const stat = read().stats.get(WIFI);

    if (connection === undefined || stat === undefined) {
      throw new Error('no Wi-Fi connection or counters');
    }

    return Object.fromEntries(
      buildDetails({conn: connection, stat: {...stat, rxSpeed, txSpeed}, routes: [], nameServers: [], format})
        .map(({id, value}) => [id, value]),
    );
  };

  it('formats the current speeds, which the device reports in bits per second', () => {
    expect(withSpeeds(1_500_000, 250)).toMatchObject({'rx-speed': '1.5 Mb/s', 'tx-speed': '250 b/s'});
  });

  it('hides a speed row the device did not report, and only that one', () => {
    const rows = withSpeeds(null, 1500);

    expect(rows['rx-speed']).toBeUndefined();
    expect(rows['tx-speed']).toBe('1.5 Kb/s');
  });
});

describe('details row lists and catalogs', () => {
  it('has a label in both catalogs for every row of every list and every SIM state', () => {
    const enCatalog: Record<string, unknown> = en;
    const ruCatalog: Record<string, unknown> = ru;
    const keys = new Set<string>();

    for (const rows of Object.values(ROWS_BY_KIND)) {
      for (const row of rows) {
        keys.add(`detail.${row.id}`);
      }
    }

    for (const state of SIM_STATE_VALUES) {
      keys.add(`detail.sim.${state}`);
    }

    for (const key of keys) {
      expect(enCatalog[key], `missing English ${key}`).toBeTruthy();
      expect(ruCatalog[key], `missing Russian ${key}`).toBeTruthy();
    }
  });

  it('never lists IMEI or a serial number', () => {
    for (const rows of Object.values(ROWS_BY_KIND)) {
      expect(rows.map(({id}) => id).filter((id) => /imei|serial/i.test(id))).toEqual([]);
    }
  });
});
