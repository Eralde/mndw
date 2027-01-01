import type {Client, ClientsSnapshot} from '@mndw/sdk';
import type {MwsOfflineClient} from '../domain/mws/mws.types';
import type {DeviceHostRecord} from './rci.types';

function toDeviceHost(client: Client): DeviceHostRecord {
  const {link} = client;

  return {
    mac: client.mac,
    name: client.displayName,
    registered: client.registered,
    ip: client.ipv4,
    uptime: client.uptime,
    lastSeen: client.lastSeen,
    connection: link.kind,
    port: link.kind === 'wired' ? link.port : null,
    speed: link.kind === 'wired' ? link.speed : null,
    active: client.online,
    mwsCid: link.node?.kind === 'extender' ? link.node.cid : null,
  };
}

/** Maps the host's client snapshot to the host records the map and summary consume. */
export function clientHosts(snapshot: ClientsSnapshot | null): DeviceHostRecord[] {
  if (snapshot === null) {
    return [];
  }

  return snapshot.clients.filter((client) => client.online).map(toDeviceHost);
}

/**
 * The clients the device knows that are not online, as the Clients card of the dashboard lists them with "Show
 * offline" on. Not part of `clientHosts`: the map counts online clients only.
 */
export function offlineClients(snapshot: ClientsSnapshot | null): MwsOfflineClient[] {
  if (snapshot === null) {
    return [];
  }

  return snapshot.clients
    .filter((client) => !client.online)
    .map((client) => ({
      mac: client.mac,
      name: client.displayName,
      registered: client.registered,
      ip: null,
      uptime: null,
      lastSeen: client.lastSeen,
      connection: 'unknown',
      port: null,
      speed: null,
      active: false,
      remembered: client.lastLink === null
        ? null
        : {
          kind: client.lastLink.kind,
          node: client.lastLink.node,
          ageSeconds: Math.max(0, Math.floor((snapshot.readAt - client.lastLink.seenAt) / 1000)),
        },
    }));
}
