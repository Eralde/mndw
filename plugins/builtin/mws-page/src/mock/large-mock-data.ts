import type {
  BridgeInterfaceRecord,
  DeviceHostRecord,
  MwsMemberPort,
  MwsMemberRecord,
  ShowVersionRecord,
} from '../api/rci.types';

export interface LargeMockSnapshot {
  members: MwsMemberRecord[];
  hosts: DeviceHostRecord[];
  bridge: BridgeInterfaceRecord;
  version: ShowVersionRecord;
}

const CONTROLLER_MAC = '02:7d:4a:91:c3:10';
const MODELS = ['Buddy 6 (KN-3411)', 'Atlas SE (KN-4310)', 'Hopper (KN-3811)'];
const OFFLINE_EVERY = 6;

const port = (
  index: number,
  label: string,
  appearance: string,
  link: 'up' | 'down' | null,
  speed: string | null = null,
  duplex: string | null = speed === null ? null : 'full',
): MwsMemberPort => ({
  index,
  label,
  appearance,
  link,
  speed,
  duplex,
});

/** Appearance values as the device sends them: combo ports, an SFP cage, a color the picture lacks and `default`. */
const COMBO_PORTS: readonly MwsMemberPort[] = [
  port(0, '0', 'blue-rj45', 'up', '1000'),
  port(1, '1', 'gray-rj45', 'up', '100', 'half'),
  port(2, '2', 'gray-rj45', 'down'),
  port(3, '4', 'yellow-rj45', 'up', '1000'),
  port(4, '5', 'orange-rj45', 'up', '2500'),
  port(5, '6', 'blue-rj45/sfp', 'up', '1000'),
  port(6, '7', 'orange-rj45/sfp', 'down'),
  port(7, 'SFP', 'sfp', 'up', '10000'),
  port(8, '8', 'default', 'up', '10'),
];

const PLAIN_PORTS: readonly MwsMemberPort[] = [
  port(0, '0', 'blue-rj45', null),
  port(1, '1', 'gray-rj45', null),
  port(2, '2', 'gray-rj45', null),
];

/** Extenders that carry ports, so the drawer's port list can be seen with and without a combo port. */
export const MOCK_COMBO_PORTS_INDEX = 1;
export const MOCK_PLAIN_PORTS_INDEX = 2;

function portsFor(index: number): MwsMemberPort[] {
  const ports = index === MOCK_COMBO_PORTS_INDEX ? COMBO_PORTS : index === MOCK_PLAIN_PORTS_INDEX ? PLAIN_PORTS : [];

  return ports.map((entry) => ({...entry}));
}

export function extenderMac(index: number): string {
  return `02:7d:4a:91:c4:${(0x20 + index).toString(16).padStart(2, '0')}`;
}

export function clientMac(index: number): string {
  const suffix = (0x1000 + index).toString(16).padStart(4, '0');

  return `02:7d:4a:92:${suffix.slice(0, 2)}:${suffix.slice(2)}`;
}

export function cid(index: number): string {
  return `00000000-0000-4000-8000-${(index + 1).toString().padStart(12, '0')}`;
}

function isOffline(index: number): boolean {
  return (index + 1) % OFFLINE_EVERY === 0;
}

function parentIndexFor(index: number): number | null {
  if (index === 0 || index % 7 === 0) {
    return null;
  }

  const candidate = index % 7 === 1
    ? index - 1
    : index % 7 === 2
    ? Math.max(0, index - 2)
    : index % 7 === 3
    ? Math.floor(index / 2)
    : index % 7 === 4
    ? index - 1
    : index % 7 === 5
    ? Math.max(0, index - 3)
    : index - 2;
  let parent = candidate;

  while (parent >= 0 && isOffline(parent)) {
    parent -= 1;
  }

  return parent < 0 ? null : parent;
}

function parentFor(index: number): {mac: string; type: 'wired' | 'wireless'} | null {
  const parentIndex = parentIndexFor(index);

  if (parentIndex === null) {
    return {mac: CONTROLLER_MAC, type: index % 3 === 0 ? 'wired' : 'wireless'};
  }

  return {
    mac: extenderMac(parentIndex),
    type: index % 4 === 3 ? 'wired' : 'wireless',
  };
}

function createMember(index: number): MwsMemberRecord {
  const parent = parentFor(index);
  const offline = isOffline(index);
  const mac = extenderMac(index);
  const isWireless = parent?.type === 'wireless';

  return {
    cid: cid(index),
    mac,
    model: MODELS[index % MODELS.length],
    knownHost: `Mock Extender ${String.fromCharCode(65 + (index % 26))}`,
    ip: offline ? null : `192.168.1.${100 + index}`,
    fw: offline ? null : '5.1.1',
    fwAvailable: offline ? null : index % 4 === 0 ? '5.2.0' : '5.1.1',
    system: offline
      ? null
      : {
        cpuload: index % 5,
        memoryUsed: 120000 + index * 4096,
        memoryTotal: 262144,
        uptime: 900 + index * 37,
      },
    backhaul: offline || parent === null
      ? null
      : {
        uplink: isWireless ? `WifiMaster1/WifiStation${index % 2}` : `GigabitEthernet${(index % 4) + 1}`,
        bridge: `${isWireless ? '8000' : 'e000'}.${parent.mac}`,
        parentMac: parent.mac,
        ap: isWireless ? `WifiMaster1/Backhaul${index % 2}` : null,
        rssi: isWireless ? -35 - index : null,
        txrate: isWireless ? 800 + index * 40 : null,
        mode: isWireless ? '11ax' : null,
        security: isWireless ? 'wpa3-psk' : null,
        cost: 50 + index,
        speed: isWireless ? null : index % 5 === 0 ? '100' : '1000',
        duplex: isWireless ? null : 'full',
        portLabel: isWireless ? null : String(index % 4),
      },
    dualBand: isWireless,
    hwId: MODELS[index % MODELS.length],
    mode: 'extender',
    region: 'EU',
    ports: portsFor(index),
    fwUpdateAvailable: !offline && index % 4 === 0,
    fwUpdateSandboxes: [],
    wirelessBands: isWireless ? ['0', '1'] : ['0'],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
  };
}

function createHost(index: number, extenderCount: number, members: MwsMemberRecord[]): DeviceHostRecord {
  const target = extenderCount === 0 ? 0 : index % (extenderCount + 1);
  const member = target === 0 ? undefined : members[target - 1];
  const wired = index % 3 === 0 || (member !== undefined && index % 4 === 0);

  return {
    mac: clientMac(index),
    name: `Mock Client ${String(index + 1).padStart(2, '0')}`,
    registered: true,
    ip: `192.168.1.${20 + index}`,
    uptime: 60 + index * 11,
    lastSeen: index % 3,
    connection: wired ? 'wired' : 'wifi',
    port: wired ? String(index % 4 + 1) : null,
    speed: wired ? 1000 : null,
    active: index % 5 !== 0,
    mwsCid: member?.cid ?? null,
  };
}

export function createLargeMockSnapshot(extenderCount: number, clientCount: number): LargeMockSnapshot {
  const members = Array.from({length: Math.max(0, extenderCount)}, (_, index) => createMember(index));
  const hosts = Array.from(
    {length: Math.max(0, clientCount)},
    (_, index) => createHost(index, members.length, members),
  );

  return {
    members,
    hosts,
    bridge: {mac: CONTROLLER_MAC, address: '192.168.1.1', uptime: 7200, isOnline: true},
    version: {model: 'Hopper (KN-3811)', firmware: '5.2 Alpha 1'},
  };
}
