import {describe, expect, it} from 'vitest';
import nameServerFixture from '../fixtures/name-server.dev3811.json';
import routeFixture from '../fixtures/route.dev3811.json';
import statFixture from '../fixtures/stat.dev3811.json';
import {createDetailsRead} from './details';
import {nameServersOf, parseNameServers} from './name-servers';
import {defaultGatewayOf, parseRoutes} from './routes';

const NAMES = ['GigabitEthernet1', 'WifiMaster0/WifiStation0', 'MwsMobile10'];

describe('createDetailsRead', () => {
  it('asks the counters of every name once, then the routes and the name servers once', () => {
    const read = createDetailsRead([...NAMES, NAMES[0] ?? '']);

    expect(read.queries).toEqual([
      {path: 'show.interface.stat', data: {name: 'GigabitEthernet1'}},
      {path: 'show.interface.stat', data: {name: 'WifiMaster0/WifiStation0'}},
      {path: 'show.interface.stat', data: {name: 'MwsMobile10'}},
      {path: 'show.ip.route'},
      {path: 'show.ip.name-server'},
    ]);
  });

  it('parses the replies and keeps a failing counter read to its own connection', () => {
    const read = createDetailsRead(NAMES);
    const result = read.parse([
      {status: [{status: 'error', code: '1', message: 'no such interface'}]},
      statFixture['WifiMaster0/WifiStation0'],
      statFixture.MwsMobile10,
      routeFixture,
      nameServerFixture,
    ]);

    expect([...result.stats.keys()]).toEqual(['WifiMaster0/WifiStation0', 'MwsMobile10']);
    expect(result.stats.get('WifiMaster0/WifiStation0')?.rxBytes).toBe(1_629_805);
    expect(result.routes).toHaveLength(4);
    expect(result.nameServers).toEqual([{address: '192.168.2.1', interface: 'WifiMaster0/WifiStation0'}]);
  });

  it('gives no routes and no servers for an error reply or a missing one, so the last known ones stay', () => {
    const read = createDetailsRead(['GigabitEthernet1']);

    expect(read.parse([null, {status: [{status: 'error', message: 'x'}]}, undefined])).toMatchObject({
      routes: null,
      nameServers: null,
    });
    expect(read.parse([null])).toMatchObject({routes: null, nameServers: null});
  });
});

describe('route and name-server parsers', () => {
  it('read the fixture replies', () => {
    expect(defaultGatewayOf(parseRoutes(routeFixture), ['WifiMaster0/WifiStation0'])).toBe('192.168.2.1');
    expect(defaultGatewayOf(parseRoutes(routeFixture), ['GigabitEthernet1'])).toBeNull();
    expect(nameServersOf(parseNameServers(nameServerFixture), ['WifiMaster0/WifiStation0'])).toEqual(['192.168.2.1']);
  });

  it('never throw on a reply of another shape', () => {
    for (const reply of [null, undefined, 3, 'x', {}, [], [1, null, 'a'], {route: 5}, {server: [null, {address: 5}]}]) {
      expect(parseRoutes(reply)).toEqual([]);
      expect(parseNameServers(reply)).toEqual([]);
    }
  });

  it('accept the list inside a record reply', () => {
    expect(parseNameServers({server: [{address: '1.1.1.1', interface: 'A'}]})).toEqual([
      {address: '1.1.1.1', interface: 'A'},
    ]);
    expect(parseRoutes({route: [{destination: '0.0.0.0/0', gateway: '1.1.1.1', interface: 'A', metric: 3}]}))
      .toEqual([{destination: '0.0.0.0/0', gateway: '1.1.1.1', interface: 'A', metric: 3}]);
  });

  it('skip a default route without a gateway', () => {
    const routes = parseRoutes([
      {destination: '0.0.0.0/0', gateway: '0.0.0.0', interface: 'A', metric: 1},
      {destination: '0.0.0.0/0', gateway: '', interface: 'A', metric: 1},
    ]);

    expect(defaultGatewayOf(routes, ['A'])).toBeNull();
  });
});
