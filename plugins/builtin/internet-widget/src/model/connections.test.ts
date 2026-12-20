import {type DeviceResponses, ENTITY_STATUS} from '@rci-tools/interfaces';
import {describe, expect, it} from 'vitest';
import {createCollection} from '../fixtures/model-fixture';
import {buildConnections} from './connections';

const syntheticTunnelResponses = (role: 'inet' | 'misc', includeTunnelGlobal: boolean = true): DeviceResponses => {
  return {
    show: {
      PPPoE0: {id: 'PPPoE0', type: 'PPPoE', traits: ['Ip', 'Ip6'], state: 'up'},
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
        role: [{role}],
        ...(includeTunnelGlobal ? {ip: {global: {order: 0, priority: 100}}} : {}),
      },
      'GigabitEthernet1': {up: true, ip: {global: {order: 1, priority: 700}}},
      'GigabitEthernet1/0': {up: true, role: [{role: 'inet', ifor: 'GigabitEthernet1'}]},
    },
    ipoe: {
      GigabitEthernet1: {'inet-port': '0', 'inet-vlan': '', 'iptv-port': '', 'voip-port': ''},
    },
  };
};

describe('buildConnections', () => {
  it('builds the three dev_3811 roots in saved global order', () => {
    const connections = buildConnections(createCollection());

    expect(connections.map(({id, kind, order}) => ({id, kind, order}))).toEqual([
      {id: 'WifiMaster0/WifiStation0', kind: 'wifi', order: 0},
      {id: 'GigabitEthernet1', kind: 'ethernet', order: 1},
      {id: 'MwsMobile10', kind: 'mobile', order: 2},
    ]);
    expect(connections[1]?.port?.name).toBe('GigabitEthernet1/0');
  });

  it('keeps the dev_3811 root statuses from the real show capture', () => {
    const statuses = buildConnections(createCollection()).map(({id, root}) => ({
      id,
      status: root.getStatus(true).status,
    }));

    expect(statuses).toEqual([
      {id: 'WifiMaster0/WifiStation0', status: ENTITY_STATUS.CONNECTED},
      {id: 'GigabitEthernet1', status: ENTITY_STATUS.FAIL_LINK},
      {id: 'MwsMobile10', status: ENTITY_STATUS.SIM_NOT_INSERTED},
    ]);
  });

  it('folds a synthetic PPPoE inet tunnel over its lower WAN root', () => {
    const connections = buildConnections(createCollection(syntheticTunnelResponses('inet')));

    expect(connections.map(({id, kind}) => ({id, kind}))).toEqual([{id: 'PPPoE0', kind: 'ppp'}]);
    expect(connections[0]?.via?.name).toBe('GigabitEthernet1');
    expect(connections[0]?.port?.name).toBe('GigabitEthernet1/0');
  });

  it('keeps a synthetic PPPoE misc tunnel separate from its lower WAN root', () => {
    const connections = buildConnections(createCollection(syntheticTunnelResponses('misc')));

    expect(connections.map(({id, kind}) => ({id, kind}))).toEqual([
      {id: 'PPPoE0', kind: 'ppp'},
      {id: 'GigabitEthernet1', kind: 'ethernet'},
    ]);
    expect(connections[0]?.via?.name).toBe('GigabitEthernet1');
  });

  it('does not create a synthetic PPPoE misc connection without ip global', () => {
    const connections = buildConnections(createCollection(syntheticTunnelResponses('misc', false)));

    expect(connections.map(({id}) => id)).toEqual(['GigabitEthernet1']);
  });

  it('attaches a synthetic DS-Lite child to its parent, even when child has ip global', () => {
    const responses: DeviceResponses = {
      show: {
        'GigabitEthernet1': {
          id: 'GigabitEthernet1',
          type: 'GigabitEthernet',
          traits: ['Ip', 'Ip6', 'EthernetIp', 'GigabitEthernet'],
          global: true,
          state: 'up',
        },
        'GigabitEthernet1/DsLite0': {
          id: 'GigabitEthernet1/DsLite0',
          type: 'DsLite',
          traits: ['Ip46'],
          summary: {
            layer: {conf: 'running', link: 'running', ipv4: 'running', ctrl: 'running'},
          },
          details: {
            'base': {layer: 'conf', status: 'running', age: 174236},
            'tunnel': {layer: 'link', status: 'running', age: 174225},
            'l3-base': {layer: 'ctrl', status: 'running', age: 174436},
            'ip': {layer: 'ipv4', status: 'running', age: 174226},
            'ping-check': {layer: 'ipv4', status: 'running', age: 174176},
          },
        },
      },
      sc: {
        'GigabitEthernet1': {ip: {global: {order: 0, priority: 700}}},
        'GigabitEthernet1/DsLite0': {ip: {global: {order: 1, priority: 701}}},
      },
      ipoe: {GigabitEthernet1: {'inet-port': '', 'inet-vlan': '', 'iptv-port': '', 'voip-port': ''}},
    };
    const connections = buildConnections(createCollection(responses));

    expect(connections).toHaveLength(1);
    expect(connections[0]?.root.name).toBe('GigabitEthernet1');
    expect(connections[0]?.ip46?.name).toBe('GigabitEthernet1/DsLite0');
  });

  it('keeps a synthetic IP46 child as a connection when its parent has no ip global', () => {
    const responses: DeviceResponses = {
      show: {
        'GigabitEthernet1': {
          id: 'GigabitEthernet1',
          type: 'GigabitEthernet',
          traits: ['Ip', 'Ip6', 'EthernetIp', 'GigabitEthernet'],
          state: 'up',
        },
        'GigabitEthernet1/DsLite0': {
          id: 'GigabitEthernet1/DsLite0',
          type: 'DsLite',
          traits: ['Ip46'],
          summary: {layer: {conf: 'running', link: 'running', ipv4: 'running', ctrl: 'running'}},
          details: {
            'base': {layer: 'conf', status: 'running', age: 174236},
            'tunnel': {layer: 'link', status: 'running', age: 174225},
            'l3-base': {layer: 'ctrl', status: 'running', age: 174436},
            'ip': {layer: 'ipv4', status: 'running', age: 174226},
            'ping-check': {layer: 'ipv4', status: 'running', age: 174176},
          },
        },
      },
      sc: {
        'GigabitEthernet1/DsLite0': {ip: {global: {order: 0, priority: 701}}},
      },
    };
    const connections = buildConnections(createCollection(responses));

    expect(connections.map(({id, kind, order}) => ({id, kind, order}))).toEqual([
      {id: 'GigabitEthernet1/DsLite0', kind: 'other', order: 0},
    ]);
  });

  it('classifies synthetic DSL and other interface types', () => {
    const responses: DeviceResponses = {
      show: {
        Pvc0: {id: 'Pvc0', type: 'Pvc', traits: ['Ip'], state: 'up'},
        Wireguard0: {id: 'Wireguard0', type: 'Wireguard', traits: ['Ip', 'Ip6'], state: 'up'},
      },
      sc: {
        Pvc0: {ip: {global: {order: 1, priority: 700}}},
        Wireguard0: {ip: {global: {order: 0, priority: 100}}},
      },
      ipvc: {
        Pvc0: {'role': 'inet', 'port': '0', 'pvc-vlan': false},
      },
    };
    const connections = buildConnections(createCollection(responses));

    expect(connections.map(({id, kind}) => ({id, kind}))).toEqual([
      {id: 'Wireguard0', kind: 'other'},
      {id: 'Pvc0', kind: 'dsl'},
    ]);
  });

  it('uses a stable name tie-breaker after global order', () => {
    const responses: DeviceResponses = {
      show: {
        WireguardB: {id: 'WireguardB', type: 'Wireguard', traits: ['Ip'], state: 'up'},
        WireguardA: {id: 'WireguardA', type: 'Wireguard', traits: ['Ip'], state: 'up'},
      },
      sc: {
        WireguardB: {ip: {global: {order: 0, priority: 100}}},
        WireguardA: {ip: {global: {order: 0, priority: 100}}},
      },
    };

    expect(buildConnections(createCollection(responses)).map(({id}) => id)).toEqual(['WireguardA', 'WireguardB']);
  });
});
