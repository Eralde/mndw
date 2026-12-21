import type {RciQuery} from '@mndw/sdk';
import {type InterfaceReadBatch, type InterfaceStat, interfaceStat, readBatch} from '@rci-tools/interfaces';
import {NAME_SERVERS_QUERY, type NameServer, parseNameServers} from './name-servers.js';
import {isErrorReply} from './records.js';
import {ROUTES_QUERY, type Route, parseRoutes} from './routes.js';

export interface DetailsResult {
  /** The counters of every connection whose read gave a usable reply. */
  readonly stats: ReadonlyMap<string, InterfaceStat>;
  /** `null` when the routes did not come back usable: the last known ones stay. */
  readonly routes: readonly Route[] | null;
  readonly nameServers: readonly NameServer[] | null;
}

export interface DetailsRead {
  readonly queries: RciQuery[];
  readonly parse: (replies: readonly unknown[]) => DetailsResult;
}

/**
 * The reads of the shown details blocks: `show.interface.stat` of each connection, then the routes and the name
 * servers once. They go into the tick's request next to the traffic and the snapshot.
 */
export function createDetailsRead(names: readonly string[]): DetailsRead {
  const targets = [...new Set(names)].map((name) => ({name}));
  const statBatch: InterfaceReadBatch<InterfaceStat> = readBatch(interfaceStat, targets);
  const queries: RciQuery[] = [...statBatch.queries, ROUTES_QUERY, NAME_SERVERS_QUERY];

  return {
    queries,
    parse: (replies): DetailsResult => {
      const stats = new Map<string, InterfaceStat>();

      for (const [name, result] of statBatch.parse(replies.slice(0, statBatch.queries.length))) {
        if (result.problem === null) {
          stats.set(name, result.value);
        }
      }

      const routesReply = replies[statBatch.queries.length];
      const serversReply = replies[statBatch.queries.length + 1];

      return {
        stats,
        routes: routesReply === undefined || isErrorReply(routesReply) ? null : parseRoutes(routesReply),
        nameServers: serversReply === undefined || isErrorReply(serversReply)
          ? null
          : parseNameServers(serversReply),
      };
    },
  };
}
