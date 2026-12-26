import {describe, expect, it} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {normalizeBridgeSegments, parseClientStaticIp, parseNodeEditState} from './node-edit-state';

describe('parseNodeEditState', () => {
  it('reads the current static reservation for a client MAC', () => {
    expect(parseClientStaticIp(
      {host: [{mac: '02:7d:4a:91:c3:43', ip: '192.168.1.100'}]},
      '02:7d:4a:91:c3:43',
    )).toBe('192.168.1.100');
    expect(parseClientStaticIp({}, '02:7d:4a:91:c3:43')).toBeNull();
  });

  it('reads static IP, update channel, and native port roles for a member', () => {
    expect(parseNodeEditState(
      {host: [{mac: '02:7d:4a:91:c3:21', ip: '192.168.1.100'}]},
      {
        '02:7d:4a:91:c3:21': {
          update: {channel: 'stable'},
          port: {
            0: {disable: true},
            1: {access: {interface: 'Bridge1'}},
          },
        },
      },
      '02:7d:4a:91:c3:21',
    )).toEqual({
      staticIpEnabled: true,
      staticIp: '192.168.1.100',
      updateChannel: 'stable',
      portRoles: [
        {port: 0, role: 'disabled'},
        {port: 1, role: {segment: 'Bridge1'}},
      ],
      networkBands: [],
    });
  });

  it('uses native defaults when no overrides exist', () => {
    expect(parseNodeEditState({}, {}, '02:7d:4a:91:c3:21')).toEqual({
      staticIpEnabled: false,
      staticIp: null,
      updateChannel: null,
      portRoles: [],
      networkBands: [],
    });
  });

  it('parses the real member-list array and treats Bridge0 as Primary', () => {
    const state = parseNodeEditState(
      [],
      [{
        member: '50:ff:20:95:26:a6',
        port: [
          {port: '0', access: {interface: 'Bridge0'}, disable: false},
          {port: '1', access: {interface: 'Bridge1'}, disable: false},
          {port: '2', disable: true},
        ],
      }],
      '50:ff:20:95:26:a6',
    );

    expect(state.portRoles).toEqual([
      {port: 0, role: 'primary'},
      {port: 1, role: {segment: 'Bridge1'}},
      {port: 2, role: 'disabled'},
    ]);
  });

  it('accepts direct host and member records with object-shaped disable', () => {
    expect(parseNodeEditState(
      {host: {mac: '02:7d:4a:91:c3:21', ip: '192.168.1.100'}},
      {member: {member: '02:7d:4a:91:c3:21', port: {0: {disable: {}}}}},
      '02:7d:4a:91:c3:21',
    )).toEqual({
      staticIpEnabled: true,
      staticIp: '192.168.1.100',
      updateChannel: null,
      portRoles: [{port: 0, role: 'disabled'}],
      networkBands: [],
    });
  });

  it('merges iseg interface configuration with bridge show metadata', () => {
    expect(normalizeBridgeSegments(
      {
        Bridge0: {iseg: {include: 'WifiMaster0/AccessPoint0'}},
        Guest: {iseg: {include: 'WifiMaster0/AccessPoint1'}},
        IoT: {iseg: {include: 'WifiMaster0/AccessPoint2'}},
        WifiMaster0: {iseg: {}},
        Missing: {iseg: {}},
      },
      {
        Bridge0: {id: 'Bridge0', type: 'Bridge', description: 'Home'},
        Guest: {id: 'Guest', type: 'Bridge', description: 'Guest'},
        IoT: {id: 'IoT', type: 'Bridge'},
        WifiMaster0: {id: 'WifiMaster0', type: 'WifiMaster', description: 'Wi-Fi'},
        Other: {id: 'Other', type: 'Bridge', description: 'Not configured'},
      },
    )).toEqual([
      {id: 'Bridge0', label: 'Home'},
      {id: 'Guest', label: 'Guest'},
      {id: 'IoT', label: 'IoT'},
    ]);
  });
});

describe('parseNodeEditState network bands (native-code shape, not yet confirmed on a device)', () => {
  const members = loadFixture<unknown>('show-sc-mws-member-wlan.json');

  it('reads the disabled bands of each network from wlan[].disable-band[]', () => {
    expect(parseNodeEditState([], members, '50:FF:20:B5:8E:09').networkBands).toEqual([
      {wlan: 'DEFAULT__', disabledBands: ['0']},
      {wlan: 'Guest', disabledBands: ['0', '1']},
    ]);
  });

  it('treats a member with no wlan entry as all bands on', () => {
    expect(parseNodeEditState([], members, '50:ff:20:95:26:a6').networkBands).toEqual([]);
    expect(parseNodeEditState([], [], '50:ff:20:95:26:a6').networkBands).toEqual([]);
  });

  const bandsOf = (wlan: unknown): unknown => {
    return parseNodeEditState([], [{member: '50:ff:20:b5:8e:09', wlan}], '50:ff:20:b5:8e:09').networkBands;
  };

  it('keeps no entry for a network without a disabled band and merges repeated entries', () => {
    expect(bandsOf([{wlan: 'DEFAULT__'}, {'wlan': 'Guest', 'disable-band': []}])).toEqual([]);
    expect(bandsOf([
      {'wlan': 'Guest', 'disable-band': [{band: '1'}]},
      {'wlan': 'Guest', 'disable-band': {band: 0}},
      {'wlan': 'Guest', 'disable-band': [{band: '1'}, {band: 'x'}]},
    ])).toEqual([{wlan: 'Guest', disabledBands: ['0', '1']}]);
  });

  it('reads a wlan map keyed by network id, with an own wlan id winning over the key', () => {
    expect(bandsOf({
      DEFAULT__: {'disable-band': [{band: '0'}]},
      key2: {'wlan': 'Guest', 'disable-band': [{band: '1'}]},
      Open: {},
    })).toEqual([
      {wlan: 'DEFAULT__', disabledBands: ['0']},
      {wlan: 'Guest', disabledBands: ['1']},
    ]);
    expect(bandsOf({'wlan': 'Guest', 'disable-band': [{band: '1'}]})).toEqual([{wlan: 'Guest', disabledBands: ['1']}]);
  });

  it('reads bare band values in disable-band', () => {
    expect(bandsOf([{'wlan': 'Guest', 'disable-band': ['1', 0]}])).toEqual([{wlan: 'Guest',
      disabledBands: ['0', '1']}]);
    expect(bandsOf([{'wlan': 'Guest', 'disable-band': '1'}])).toEqual([{wlan: 'Guest', disabledBands: ['1']}]);
  });

  it('ignores entries without a network id', () => {
    expect(bandsOf([{'disable-band': [{band: '0'}]}, 'x'])).toEqual([]);
  });
});
