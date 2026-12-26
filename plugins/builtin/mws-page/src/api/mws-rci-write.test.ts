import {describe, expect, it} from 'vitest';
import {
  buildRemoveExtenderQueries,
  buildSetClientBandQueries,
  buildSetClientZoneQueries,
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

describe('client zone writes', () => {
  const client = '02:7D:4A:91:C3:43';
  const other = '02:7d:4a:91:c3:44';
  const A = '11111111-aaaa-4bbb-8ccc-00000000000a';
  const B = '11111111-aaaa-4bbb-8ccc-00000000000b';
  const C = '11111111-aaaa-4bbb-8ccc-00000000000c';
  const STALE = '11111111-aaaa-4bbb-8ccc-0000000000ff';

  interface ZoneWrite {
    cid: string;
    mac: string;
    no?: boolean;
  }

  // Native `configureAllowedMwsNodes`: one entry per node, deleting the ones that are not chosen; every node chosen
  // deletes all of them.
  function nativeWrites(nodes: string[], chosen: string[], mac: string): ZoneWrite[] {
    if (chosen.length === nodes.length) {
      return nodes.map((cid) => ({cid, mac, no: true}));
    }

    return nodes.map((cid) => ({cid, mac, no: !chosen.includes(cid)}));
  }

  // What the device does with a zone write: an add stores the entry once, a delete removes it.
  function applyWrites(stored: ZoneWrite[], writes: ZoneWrite[]): ZoneWrite[] {
    return writes.reduce(
      (entries, write) => {
        const rest = entries.filter((entry) => !(entry.cid === write.cid && entry.mac === write.mac));

        return write.no === true ? rest : [...rest, {cid: write.cid, mac: write.mac}];
      },
      stored,
    );
  }

  // Native `getMwsNodesAllowedForHost`: the cids stored for the MAC, or every node when there are none.
  function nativeAllowed(mac: string, nodes: string[], zone: ZoneWrite[]): string[] {
    const own = zone.filter((entry) => entry.mac === mac).map((entry) => entry.cid);

    return own.length === 0 ? nodes : own;
  }

  function builtWrites(stored: string[], chosen: string[], nodes: string[]): ZoneWrite[] {
    return buildSetClientZoneQueries(client, stored, chosen, nodes)
      .filter((query) => query.path === 'mws.zone')
      .map((query) => query.data as ZoneWrite);
  }

  const lowerClient = client.toLowerCase();
  const cases = [
    {label: 'no entries, one node', stored: [], chosen: [A], nodes: [A, B, C]},
    {label: 'no entries, two nodes', stored: [], chosen: [A, B], nodes: [A, B, C]},
    {label: 'no entries, every node', stored: [], chosen: [A, B, C], nodes: [A, B, C]},
    {label: 'one entry, every node', stored: [A], chosen: [A, B, C], nodes: [A, B, C]},
    {label: 'two entries, one of them', stored: [A, B], chosen: [B], nodes: [A, B, C]},
    {label: 'one entry, two others', stored: [A], chosen: [B, C], nodes: [A, B, C]},
    {label: 'every node stored and chosen', stored: [A, B, C], chosen: [C, B, A], nodes: [A, B, C]},
    {label: 'every node stored, one chosen', stored: [A, B, C], chosen: [C], nodes: [A, B, C]},
    {label: 'same entries', stored: [A, B], chosen: [B, A], nodes: [A, B, C]},
    {label: 'two nodes only', stored: [B], chosen: [A], nodes: [A, B]},
  ];

  it.each(cases)('leaves the client allowed on what the native UI would allow: $label', (row) => {
    const rest: ZoneWrite[] = [{cid: A, mac: other}];
    const stored = [...row.stored.map((cid) => ({cid, mac: lowerClient})), ...rest];
    const ours = applyWrites(stored, builtWrites(row.stored, row.chosen, row.nodes));
    const native = applyWrites(stored, nativeWrites(row.nodes, row.chosen, lowerClient));

    expect(new Set(nativeAllowed(lowerClient, row.nodes, ours))).toEqual(
      new Set(nativeAllowed(lowerClient, row.nodes, native)),
    );
    expect(ours.filter((entry) => entry.mac === other)).toEqual(rest);
  });

  it('never adds a stored entry and never deletes one that is not stored', () => {
    for (const row of cases) {
      const writes = builtWrites(row.stored, row.chosen, row.nodes);

      expect(writes.filter((write) => write.no !== true).every((write) => !row.stored.includes(write.cid))).toBe(true);
      expect(writes.filter((write) => write.no === true).every((write) => row.stored.includes(write.cid))).toBe(true);
    }
  });

  it('sends the confirmed add and delete bodies, adds first, with one save', () => {
    expect(buildSetClientZoneQueries(client, [A], [B, C], [A, B, C])).toEqual([
      {path: 'mws.zone', data: {cid: B, mac: lowerClient}},
      {path: 'mws.zone', data: {cid: C, mac: lowerClient}},
      {path: 'mws.zone', data: {cid: A, mac: lowerClient, no: true}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('deletes every stored entry when every node is chosen, and nothing when none is stored', () => {
    expect(builtWrites([A, B], [A, B, C], [A, B, C])).toEqual([
      {cid: A, mac: lowerClient, no: true},
      {cid: B, mac: lowerClient, no: true},
    ]);
    expect(buildSetClientZoneQueries(client, [], [A, B, C], [A, B, C])).toEqual([]);
  });

  it('clears an entry for a node that is gone, whatever the choice', () => {
    expect(builtWrites([A, STALE], [A], [A, B, C])).toEqual([{cid: STALE, mac: lowerClient, no: true}]);
    expect(builtWrites([STALE], [A, B, C], [A, B, C])).toEqual([{cid: STALE, mac: lowerClient, no: true}]);
    expect(builtWrites([STALE], [B], [A, B, C])).toEqual([
      {cid: B, mac: lowerClient},
      {cid: STALE, mac: lowerClient, no: true},
    ]);
  });

  it('returns no queries when the choice equals the stored entries, whatever the order or case', () => {
    expect(buildSetClientZoneQueries(client, [A, B], [B, A], [A, B, C])).toEqual([]);
    expect(buildSetClientZoneQueries(client, [A.toUpperCase()], [A], [A, B, C])).toEqual([]);
  });

  it('throws on an empty choice, a bad MAC, a bad cid and a chosen cid that is not a node', () => {
    expect(() => buildSetClientZoneQueries(client, [A], [], [A, B])).toThrow('choose at least one node');
    expect(() => buildSetClientZoneQueries('bad', [], [A], [A, B])).toThrow('invalid MAC');
    expect(() => buildSetClientZoneQueries(client, [], ['not-a-cid'], [A, B])).toThrow('invalid cid');
    expect(() => buildSetClientZoneQueries(client, ['x'], [A], [A, B])).toThrow('invalid cid');
    expect(() => buildSetClientZoneQueries(client, [], [A], ['x'])).toThrow('invalid cid');
    expect(() => buildSetClientZoneQueries(client, [], [C], [A, B])).toThrow('unknown node');
  });
});

describe('client band writes', () => {
  const client = '02:7D:4A:91:C3:43';

  it('builds the native makeMacBandChangingQuery bodies', () => {
    expect(buildSetClientBandQueries(client, 'Bridge0', 'both', '0')).toEqual([
      {path: 'interface', data: {name: 'Bridge0', mac: {band: {mac: '02:7d:4a:91:c3:43', band: '0'}}}},
      {path: 'system.configuration.save'},
    ]);
    expect(buildSetClientBandQueries(client, 'Bridge0', 'both', '1')[0]).toEqual({
      path: 'interface',
      data: {name: 'Bridge0', mac: {band: {mac: '02:7d:4a:91:c3:43', band: '1'}}},
    });
    expect(buildSetClientBandQueries(client, 'Bridge0', '0', 'both')[0]).toEqual({
      path: 'interface',
      data: {name: 'Bridge0', mac: {band: {mac: '02:7d:4a:91:c3:43', no: true}}},
    });
  });

  it('switches from one band to the other with one query', () => {
    expect(buildSetClientBandQueries(client, 'Bridge0', '0', '1')).toHaveLength(2);
  });

  it('returns no queries when the choice is unchanged', () => {
    expect(buildSetClientBandQueries(client, 'Bridge0', 'both', 'both')).toEqual([]);
    expect(buildSetClientBandQueries(client, 'Bridge0', '1', '1')).toEqual([]);
  });

  it('rejects a bad MAC, a bad segment, an unknown band and a change of a 6 GHz restriction', () => {
    expect(() => buildSetClientBandQueries('bad', 'Bridge0', 'both', '0')).toThrow('invalid MAC');
    expect(() => buildSetClientBandQueries(client, '', 'both', '0')).toThrow('invalid segment');
    expect(() => buildSetClientBandQueries(client, 'Bridge 0', 'both', '0')).toThrow('invalid segment');
    expect(() => buildSetClientBandQueries(client, 'a'.repeat(33), 'both', '0')).toThrow('invalid segment');
    expect(() => buildSetClientBandQueries(client, 'Bridge0', 'both', '2' as never)).toThrow('invalid band');
    expect(() => buildSetClientBandQueries(client, 'Bridge0', 'both', 'other' as never)).toThrow('invalid band');
    expect(() => buildSetClientBandQueries(client, 'Bridge0', 'other', 'both')).toThrow('band cannot be changed');
    expect(() => buildSetClientBandQueries(client, 'Bridge0', 'other', '0')).toThrow('band cannot be changed');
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
