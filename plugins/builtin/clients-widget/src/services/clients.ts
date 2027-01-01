import type {Client, ClientLink, ClientNode} from '@mndw/sdk';

export interface WiredConnectionInfo {
  speed: number | null;
  port: string | null;
}

export type HostConnectionType = 'wired' | 'wireless' | 'unknown';

export interface WirelessConnectionInfo {
  accessPointId: string;
  txrate: number;
  rssi: number | null;
  txss: number;
}

/** How a client that is not online was last connected, as `mndwd` remembers it. */
export interface RememberedConnection {
  kind: 'wired' | 'wifi';
  node: ClientNode;
  /** Whole seconds between that moment and the client list read that shows it. */
  ageSeconds: number;
}

export interface ClientRecord {
  mac: string;
  displayName: string;
  hostname: string | null;
  ip: string | null;
  link: 'up' | 'down' | null;
  active: boolean;
  connectionType: HostConnectionType;
  connection: WiredConnectionInfo | WirelessConnectionInfo | null;
  uptime: number | null;
  lastSeen: number | null;
  traffic: {rx: number; tx: number} | null;
  /** Null for a client that is online and for one the device has no memory of. */
  remembered: RememberedConnection | null;
}

function wiredConnection(link: Extract<ClientLink, {kind: 'wired'}>): WiredConnectionInfo {
  return {speed: link.speed, port: link.port};
}

function wirelessConnection(link: Extract<ClientLink, {kind: 'wifi'}>): WirelessConnectionInfo {
  return {
    accessPointId: link.accessPoint ?? '',
    txss: link.spatialStreams ?? 0,
    txrate: link.txRate ?? 0,
    rssi: link.rssi,
  };
}

function rememberedOf(client: Client, readAt: number): RememberedConnection | null {
  const last = client.lastLink;

  if (client.online || last === null) {
    return null;
  }

  return {kind: last.kind, node: last.node, ageSeconds: Math.max(0, Math.floor((readAt - last.seenAt) / 1000))};
}

/** `readAt` is when the client list was read; the age of a remembered connection counts up to it. */
export function toClientRecord(client: Client, readAt: number): ClientRecord {
  const {link} = client;
  let connectionType: HostConnectionType = 'unknown';
  let connection: ClientRecord['connection'] = null;

  if (link.kind === 'wired') {
    connectionType = 'wired';
    connection = wiredConnection(link);
  } else if (link.kind === 'wifi') {
    connectionType = 'wireless';
    connection = wirelessConnection(link);
  }

  return {
    mac: client.mac,
    displayName: client.displayName,
    hostname: client.hostname,
    ip: client.ipv4,
    link: client.online ? 'up' : 'down',
    active: client.online,
    connectionType,
    connection,
    uptime: client.uptime,
    lastSeen: client.lastSeen,
    traffic: client.traffic === null ? null : {rx: client.traffic.rx, tx: client.traffic.tx},
    remembered: rememberedOf(client, readAt),
  };
}

export function filterVisibleClients(clients: ClientRecord[], showOffline: boolean): ClientRecord[] {
  return showOffline ? clients : clients.filter((client) => client.active);
}
