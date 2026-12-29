import {describe, expect, it} from 'vitest';
import {parseMwsSnapshot} from '../../../../../frontend/host/src/services/domain/mws/mws-read';
import {edgeType, linkQuality} from '../components/mws-graph/link-quality';
import {buildMap} from '../domain/mws/map-builder';
import {settingsBands} from '../components/node-settings/settings-networks';
import type {ControllerInfo} from '../domain/mws/mws.types';
import {fixtureMwsNodes} from '../test-support/mws-data-test-support';
import {mwsNodes} from './mws-nodes';

const CONTROLLER: ControllerInfo = {
  mac: '02:aa:00:00:00:10',
  ip: '192.0.2.1',
  name: 'Router',
  model: 'Hopper',
  firmware: '5.1.1',
  interfaceUptime: null,
  isOnline: true,
};

function parse(reply: unknown) {
  return parseMwsSnapshot(reply, 0).snapshot;
}

function member(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    cid: 'node-one',
    mac: '02:aa:00:00:00:11',
    model: 'Test extender',
    ...overrides,
  };
}

describe('mwsNodes', () => {
  it('keeps every field the page reads from the captured members', () => {
    expect(fixtureMwsNodes()).toEqual([
      {
        cid: '1a2c405a-fabb-11ee-911a-2559b061cca4',
        mac: '02:7d:4a:91:c3:21',
        model: 'Buddy 6 (KN-3411)',
        knownHost: 'Mesh Extender A',
        ip: '192.168.1.138',
        fw: '5.1.1',
        fwAvailable: '5.1.1',
        system: {
          cpuload: 1,
          memoryUsed: 171412,
          memoryTotal: 262144,
          uptime: 759,
        },
        backhaul: {
          parentMac: '02:7d:4a:91:c3:10',
          ap: 'WifiMaster1/Backhaul0',
          rssi: -35,
          txrate: 1201,
          mode: '11ax',
          security: 'wpa3-psk',
          speed: null,
          duplex: null,
          portLabel: null,
        },
        dualBand: true,
        hwId: 'KN-3411',
        ports: [
          {
            index: 0,
            label: '0',
            appearance: null,
            link: 'up',
            speed: '1000',
            duplex: 'full',
          },
        ],
        fwUpdateAvailable: true,
        fwUpdateSandboxes: [
          {
            version: '4.3.1',
            name: 'lts-4.3',
          },
          {
            version: '5.2.0',
            name: 'stable',
          },
          {
            version: '5.3.0-beta1',
            name: 'preview',
          },
          {
            version: '5.3.0-dev42',
            name: 'draft',
          },
        ],
        wirelessBands: ['0', '1'],
        deviceErrors: [],
        deleted: false,
        capabilities: {
          'dual-band': true,
        },
        hasModem: false,
      },
      {
        cid: 'b89c0078-ad47-11f0-9396-67006fcfba96',
        mac: '02:7d:4a:91:c3:32',
        model: 'Atlas SE (KN-4310)',
        knownHost: 'Mesh Extender B',
        ip: '192.168.1.36',
        fw: '5.1.1',
        fwAvailable: '5.1.1',
        system: {
          cpuload: 0,
          memoryUsed: 315624,
          memoryTotal: 524288,
          uptime: 210,
        },
        backhaul: {
          parentMac: '02:7d:4a:91:c3:21',
          ap: null,
          rssi: null,
          txrate: null,
          mode: null,
          security: null,
          speed: '1000',
          duplex: 'full',
          portLabel: '0',
        },
        dualBand: false,
        hwId: null,
        ports: [],
        fwUpdateAvailable: false,
        fwUpdateSandboxes: [],
        wirelessBands: [],
        deviceErrors: [],
        deleted: false,
        capabilities: {
          'dual-band': false,
        },
        hasModem: false,
      },
    ]);
  });

  it('maps snapshot bands back to indexes used by settingsBands', () => {
    const records = mwsNodes(parse([member({wireless: {band: [{index: 0}, {index: 1}, {index: 2}]}})]));

    expect(records[0]?.wirelessBands).toEqual(['0', '1', '2']);
    expect(settingsBands(records[0]?.wirelessBands ?? [])).toEqual(['0', '1']);
  });

  it('restores text link speed for linkQuality', () => {
    const records = mwsNodes(parse([member({
      backhaul: {uplink: 'GigabitEthernet1', bridge: 'e000.02:aa:00:00:00:10', speed: '1000'},
    })]));
    const roots = buildMap(records, [], CONTROLLER);
    const node = roots[0]?.children[0]?.node;

    expect(node?.backhaul?.speed).toBe('1000');
    expect(node === undefined ? null : linkQuality(node)).toBe('good');
  });

  it('adds the existing port label fallback when the snapshot has none', () => {
    const records = mwsNodes(parse([member({port: [{appearance: 'gray-rj45', speed: '1000'}]})]));

    expect(records[0]?.ports).toEqual([{
      index: 0,
      label: 'Port 0',
      appearance: 'gray-rj45',
      link: null,
      speed: '1000',
      duplex: null,
    }]);
  });

  it('draws an unknown backhaul as cable', () => {
    const records = mwsNodes(parse([member({backhaul: {uplink: 'Other', bridge: 'e000.02:aa:00:00:00:10'}})]));
    const roots = buildMap(records, [], CONTROLLER);

    expect(roots[0]?.children[0]?.type).toBe('wired');
  });

  it('keeps a no-AP Wi-Fi backhaul wireless when all quality fields are null', () => {
    const records = mwsNodes(parse([
      member({backhaul: {ap: 'WifiMaster0/AccessPoint0', bridge: '8000.02:aa:00:00:00:10'}}),
      member({
        cid: 'node-two',
        mac: '02:aa:00:00:00:12',
        backhaul: {uplink: 'WifiMaster1/WifiStation0', bridge: '8000.02:aa:00:00:00:11'},
      }),
    ]));
    const roots = buildMap(records, [], CONTROLLER);
    const second = roots[0]?.children[0]?.node.children[0];

    expect(records[1]?.backhaul).toMatchObject({ap: '', rssi: null, txrate: null, mode: null, security: null});
    expect(second?.type).toBe('wireless');
    expect(second === undefined ? null : edgeType(second.node)).toBe('wireless');
  });

  it.each([
    {capabilities: {'dual-band': true, 'embedded-modem': true}, dualBand: true, hasModem: true},
    {capabilities: {'dual-band': false, 'embedded-modem': false}, dualBand: false, hasModem: false},
    {capabilities: {'dual-band': 'true', 'embedded-modem': 1}, dualBand: false, hasModem: false},
    {capabilities: null, dualBand: false, hasModem: false},
  ])('reads the dual-band and modem flags from boolean capabilities only: $capabilities', (row) => {
    const [record] = mwsNodes(parse([member({capabilities: row.capabilities})]));

    expect(record?.dualBand).toBe(row.dualBand);
    expect(record?.hasModem).toBe(row.hasModem);
  });

  it('marks a node being removed as deleted', () => {
    const records = mwsNodes(parse([member({deleted: true}), member({cid: 'node-two', mac: '02:aa:00:00:00:12'})]));

    expect(records.map((record) => record.deleted)).toEqual([true, false]);
  });

  it('gives a node without a link no backhaul and no load, as the page draws a restarting node', () => {
    const [record] = mwsNodes(parse([member()]));

    expect(record).toMatchObject({backhaul: null, system: null});
  });
});
