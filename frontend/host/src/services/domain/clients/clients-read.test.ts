import {ClientsReadError} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import deviceListCapture from './fixtures/show-device-list.sanitized.json';
import mwsPageReply from './fixtures/show-device-list-connections.json';
import hotspotReply from './fixtures/show-ip-hotspot.KN-4310.sanitized.json';
import linkCases from './fixtures/contract/link-cases.json';
import {parseClientsSnapshot} from './clients-read.js';

const deviceList = deviceListCapture[0]?.show['device-list'];

describe('parseClientsSnapshot link rules', () => {
  for (const testCase of linkCases.cases) {
    it(testCase.name, () => {
      const snapshot = parseClientsSnapshot({host: [testCase.host]}, 'device-list', 123);

      expect(snapshot.clients[0]?.link).toEqual(testCase.expected);
    });
  }
});

describe('parseClientsSnapshot rows', () => {
  it.each([
    {label: 'system-mode', host: {'mac': '02:00:00:00:01:01', 'system-mode': 'extender'}},
    {label: 'mws-backhaul', host: {'mac': '02:00:00:00:01:02', 'mws-backhaul': true}},
    {label: 'show mws member', host: {mac: '02:00:00:00:01:03'}},
  ])('moves an extender marked by $label out of clients', ({label: _label, host}) => {
    const memberMacs = host.mac === '02:00:00:00:01:03' ? new Set(['02-00-00-00-01-03']) : new Set<string>();
    const snapshot = parseClientsSnapshot({host: [host]}, 'device-list', 123, memberMacs);

    expect(snapshot.clients).toEqual([]);
    expect(snapshot.extenders).toHaveLength(1);
  });
});

it('skips and reports malformed rows while keeping valid rows', () => {
  const snapshot = parseClientsSnapshot(
    {
      host: [null, {mac: '01:00:00:00:00:01'}, {mac: '02:00:00:00:00:01', active: true}],
    },
    'hotspot',
    456,
  );

  expect(snapshot.clients).toHaveLength(1);
  expect(snapshot.issues).toEqual([
    {index: 0, reason: 'not-an-object'},
    {index: 1, reason: 'invalid-mac'},
  ]);
});

it('marks locally administered unicast addresses random and globally administered addresses global', () => {
  const snapshot = parseClientsSnapshot(
    {
      host: [
        {mac: '02:00:00:00:00:01', active: true},
        {mac: '00:00:00:00:00:01', active: true},
      ],
    },
    'device-list',
    456,
  );

  expect(snapshot.clients.map((client) => client.macKind)).toEqual(['random', 'global']);
});

it('maps every field from the device-list fixture and reads the other source fixtures', () => {
  const deviceSnapshot = parseClientsSnapshot(deviceList, 'device-list', 789);
  const hotspotSnapshot = parseClientsSnapshot(hotspotReply, 'hotspot', 790);
  const mwsPageSnapshot = parseClientsSnapshot(mwsPageReply, 'device-list', 791);

  expect(deviceSnapshot.clients[0]).toEqual({
    mac: '02:00:00:00:00:01',
    macKind: 'random',
    name: 'Device 2',
    hostname: 'host-2',
    displayName: 'Device 2',
    registered: true,
    ipv4: '192.0.2.10',
    ipv6: ['2001:db8::2'],
    segment: {id: 'Bridge0', name: 'Home', description: 'Home network'},
    online: true,
    link: {kind: 'wired', node: {kind: 'controller'}, port: '2', speed: 1000},
    uptime: 3600,
    firstSeen: 3600,
    lastSeen: 10,
    traffic: {rx: 1000, tx: 500},
    lastLink: null,
  });
  expect(deviceSnapshot.extenders).toHaveLength(1);
  expect(deviceSnapshot.clients.find((client) => client.name === 'Device 8')?.ipv4).toBeNull();
  expect(hotspotSnapshot.source).toBe('hotspot');
  expect(mwsPageSnapshot.clients).toHaveLength(7);
});

it('falls back from registered name to hostname and then MAC for display name', () => {
  const snapshot = parseClientsSnapshot(
    {
      host: [
        {mac: '02:00:00:00:02:01', name: '', hostname: 'laptop'},
        {mac: '00:00:00:00:00:02', name: '', hostname: ''},
      ],
    },
    'device-list',
    456,
  );

  expect(snapshot.clients.map((client) => client.displayName)).toEqual([
    'laptop',
    '00:00:00:00:00:02',
  ]);
});

it('rejects replies without a host array as shape errors', () => {
  let caught: unknown = null;

  try {
    parseClientsSnapshot({host: {}}, 'device-list', 456);
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(ClientsReadError);

  if (!(caught instanceof ClientsReadError)) {
    throw new Error('Expected a ClientsReadError.');
  }

  expect(caught.code).toBe('SHAPE');
});
