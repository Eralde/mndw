import type {Client, ClientsSnapshot} from '@mndw/sdk';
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
