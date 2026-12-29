import {describe, expect, it} from 'vitest';
import {
  buildRemoveExtenderQueries,
  buildSetNameQueries,
  buildSetNetworkBandsQueries,
  buildSetPortRoleQueries,
  buildSetStaticIpQueries,
  buildSetUpdateChannelQueries,
  isWritableWlanId,
} from './mws-rci-write';

describe('mws RCI write builders', () => {
  it('builds name and static-IP writes with save commands', () => {
    expect(buildSetNameQueries('02:7d:4a:91:c3:21', 'Extender')).toEqual([
      {path: 'known.host', data: {mac: '02:7d:4a:91:c3:21', name: 'Extender'}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetNameQueries('02:7d:4a:91:c3:21', '')).toEqual([
      {path: 'known.host', data: {mac: '02:7d:4a:91:c3:21', no: true}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetStaticIpQueries('02:7d:4a:91:c3:21', '192.168.1.100')).toEqual([
      {path: 'ip.dhcp.host', data: {mac: '02:7d:4a:91:c3:21', ip: '192.168.1.100'}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetStaticIpQueries('02:7d:4a:91:c3:21', null)).toEqual([
      {path: 'ip.dhcp.host', data: {mac: '02:7d:4a:91:c3:21', no: true}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('builds update-channel explicit and controller-default writes', () => {
    expect(buildSetUpdateChannelQueries('02:7d:4a:91:c3:21', 'stable')).toEqual([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', update: {channel: 'stable'}}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetUpdateChannelQueries('02:7d:4a:91:c3:21', null)).toEqual([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', update: {channel: {no: true}}}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('builds native port-role command order with string port values', () => {
    expect(buildSetPortRoleQueries('02:7d:4a:91:c3:21', '0', 'primary', 'disabled')).toEqual([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '0', access: {no: true}}}},
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '0', disable: {}}}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetPortRoleQueries('02:7d:4a:91:c3:21', '1', 'disabled', 'primary')).toEqual([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '1', disable: {no: true}}}},
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '1', access: {no: true}}}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetPortRoleQueries('02:7d:4a:91:c3:21', '2', 'primary', {segment: 'Bridge1'})).toEqual([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '2', access: {interface: 'Bridge1'}}}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('clears disabled state before assigning a segment and skips same-role saves', () => {
    expect(buildSetPortRoleQueries('02:7d:4a:91:c3:21', '0', 'disabled', {segment: 'Bridge2'})).toEqual([
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '0', disable: {no: true}}}},
      {path: 'mws.member', data: {member: '02:7d:4a:91:c3:21', port: {port: '0', access: {interface: 'Bridge2'}}}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetPortRoleQueries('02:7d:4a:91:c3:21', '0', 'primary', 'primary')).toEqual([]);
  });

  it('rejects invalid MAC, port, and segment values', () => {
    expect(() => buildSetNameQueries('bad', 'Name')).toThrow('invalid MAC');
    expect(() => buildSetPortRoleQueries('02:7d:4a:91:c3:21', '0', 'invalid')).toThrow('invalid port role');
    expect(() => buildSetPortRoleQueries('02:7d:4a:91:c3:21', 'x', 'primary')).toThrow('invalid port');
    expect(() => buildSetPortRoleQueries('02:7d:4a:91:c3:21', '0', {segment: ''})).toThrow('invalid port role');
  });
});

describe('isWritableWlanId', () => {
  it('accepts the ids the band write accepts', () => {
    expect(isWritableWlanId('DEFAULT__')).toBe(true);
    expect(isWritableWlanId('Guest net')).toBe(false);
    expect(isWritableWlanId('a'.repeat(33))).toBe(false);
    expect(isWritableWlanId('')).toBe(false);
  });
});

describe('buildSetNetworkBandsQueries', () => {
  const mac = '50:FF:20:B5:8E:09';
  const bands = ['0', '1'];

  it('clears the list, disables each band, then saves, in the confirmed body shape', () => {
    expect(buildSetNetworkBandsQueries(mac, 'DEFAULT__', [], ['0'], bands)).toEqual([
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', no: true}},
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', band: '0'}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetNetworkBandsQueries(mac, 'DEFAULT__', [], ['1', '0', '1'], bands)).toEqual([
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', no: true}},
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', band: '0'}},
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', band: '1'}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('turns every band back on with only the clear query and the save', () => {
    expect(buildSetNetworkBandsQueries(mac, 'DEFAULT__', ['0'], [], bands)).toEqual([
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'DEFAULT__', no: true}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('allows switching off all bands of a network', () => {
    const queries = buildSetNetworkBandsQueries(mac, 'Guest', [], ['0', '1'], bands);

    expect(queries.slice(0, -1).map((query) => query.data))
      .toEqual([
        {member: '50:ff:20:b5:8e:09', wlan: 'Guest', no: true},
        {member: '50:ff:20:b5:8e:09', wlan: 'Guest', band: '0'},
        {member: '50:ff:20:b5:8e:09', wlan: 'Guest', band: '1'},
      ]);
  });

  it('returns no queries when the disabled set is unchanged, whatever the order', () => {
    expect(buildSetNetworkBandsQueries(mac, 'Guest', ['1', '0'], ['0', '1'], bands)).toEqual([]);
    expect(buildSetNetworkBandsQueries(mac, 'Guest', [], [], bands)).toEqual([]);
  });

  it('does not validate the previous bands, so a stale band does not block switching a network back on', () => {
    expect(buildSetNetworkBandsQueries(mac, 'Guest', ['3'], [], bands)).toEqual([
      {path: 'mws.member.wlan.disable-band', data: {member: '50:ff:20:b5:8e:09', wlan: 'Guest', no: true}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('rejects a bad MAC, a bad wlan id and a band the member does not have', () => {
    expect(() => buildSetNetworkBandsQueries('bad', 'Guest', [], ['0'], bands)).toThrow('invalid MAC');
    expect(() => buildSetNetworkBandsQueries(mac, '', [], ['0'], bands)).toThrow('invalid wlan');
    expect(() => buildSetNetworkBandsQueries(mac, 'Guest net', [], ['0'], bands)).toThrow('invalid wlan');
    expect(() => buildSetNetworkBandsQueries(mac, 'a'.repeat(33), [], ['0'], bands)).toThrow('invalid wlan');
    expect(() => buildSetNetworkBandsQueries(mac, 'Guest', [], ['2'], bands)).toThrow('invalid band');
    expect(() => buildSetNetworkBandsQueries(mac, 'Guest', [], ['0'], ['1'])).toThrow('invalid band');
  });
});

describe('remove extender writes', () => {
  const mac = '50:FF:20:B5:8E:09';
  const member = {path: 'mws.member', data: {member: '50:ff:20:b5:8e:09', no: true}};
  const forgetName = {path: 'known.host', data: {mac: '50:ff:20:b5:8e:09', no: true}};
  const releaseIp = {path: 'ip.dhcp.host', data: {mac: '50:ff:20:b5:8e:09', no: true}};
  const save = {path: 'system.configuration.save'};

  it('sends only the member removal and the save by default, with no zone deletes', () => {
    expect(buildRemoveExtenderQueries(mac)).toEqual([member, save]);
    expect(buildRemoveExtenderQueries(mac, {forgetName: false, releaseIp: false})).toEqual([member, save]);
  });

  it('adds the IP release, then the save, when only the IP is released', () => {
    expect(buildRemoveExtenderQueries(mac, {releaseIp: true, hasFixedIp: true})).toEqual([member, releaseIp, save]);
  });

  it('forgets the name, then releases the IP, because forgetting the name forces the release', () => {
    expect(buildRemoveExtenderQueries(mac, {forgetName: true, hasFixedIp: true}))
      .toEqual([member, forgetName, releaseIp, save]);
    expect(buildRemoveExtenderQueries(mac, {forgetName: true, releaseIp: true, hasFixedIp: true}))
      .toEqual([member, forgetName, releaseIp, save]);
  });

  it('never deletes an IP entry unless the extender has a fixed IP', () => {
    expect(buildRemoveExtenderQueries(mac, {forgetName: true, hasFixedIp: false})).toEqual([member, forgetName, save]);
    expect(buildRemoveExtenderQueries(mac, {forgetName: true})).toEqual([member, forgetName, save]);
    expect(buildRemoveExtenderQueries(mac, {releaseIp: true, hasFixedIp: false})).toEqual([member, save]);
    expect(buildRemoveExtenderQueries(mac, {releaseIp: true})).toEqual([member, save]);
  });

  it('rejects a bad MAC', () => {
    expect(() => buildRemoveExtenderQueries('not-a-mac')).toThrow();
  });
});
