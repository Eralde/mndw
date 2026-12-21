import type {RciQuery} from '@mndw/sdk';
import {isRecord, listOf, toText} from './records.js';

export const NAME_SERVERS_QUERY: RciQuery = {path: 'show.ip.name-server'};

export interface NameServer {
  readonly address: string;
  readonly interface: string;
}

/**
 * The servers of a `show ip name-server` reply. A reply that is not a list, or an entry that is not one, gives
 * nothing.
 */
export const parseNameServers = (reply: unknown): NameServer[] => {
  const servers: NameServer[] = [];

  for (const entry of listOf(reply, 'server')) {
    if (!isRecord(entry)) {
      continue;
    }

    const address = toText(entry.address);

    if (address !== '') {
      servers.push({address, interface: toText(entry.interface)});
    }
  }

  return servers;
};

/** The distinct addresses learned on one of `interfaceNames`, in the order the device lists them. */
export const nameServersOf = (servers: readonly NameServer[], interfaceNames: readonly string[]): string[] => {
  const names = new Set(interfaceNames);
  const addresses: string[] = [];

  for (const server of servers) {
    if (names.has(server.interface) && !addresses.includes(server.address)) {
      addresses.push(server.address);
    }
  }

  return addresses;
};
