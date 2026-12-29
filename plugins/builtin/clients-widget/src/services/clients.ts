import type {Client, ClientLink} from '@mndw/sdk';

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

export function toClientRecord(client: Client): ClientRecord {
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
  };
}

export function filterVisibleClients(clients: ClientRecord[], showOffline: boolean): ClientRecord[] {
  return showOffline ? clients : clients.filter((client) => client.active);
}
