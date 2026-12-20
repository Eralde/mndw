import type {RciQuery} from '@mndw/sdk';
import {isRecord, listOf, toFiniteNumber, toText} from './records.js';

export const ROUTES_QUERY: RciQuery = {path: 'show.ip.route'};

const DEFAULT_DESTINATION = '0.0.0.0/0';
const EMPTY_GATEWAYS = new Set(['', '0.0.0.0']);

export interface Route {
  readonly destination: string;
  readonly gateway: string;
  readonly interface: string;
  readonly metric: number;
}

/**
 * The routes of a `show ip route` reply. A reply that is not a list, or an entry that is not a route, gives
 * nothing.
 */
export const parseRoutes = (reply: unknown): Route[] => {
  const routes: Route[] = [];

  for (const entry of listOf(reply, 'route')) {
    if (!isRecord(entry)) {
      continue;
    }

    routes.push({
      destination: toText(entry.destination),
      gateway: toText(entry.gateway),
      interface: toText(entry.interface),
      metric: toFiniteNumber(entry.metric) ?? Number.POSITIVE_INFINITY,
    });
  }

  return routes;
};

/**
 * The gateway of the default route that leaves through one of `interfaceNames`. The first name that has such a route
 * wins (the connection's own interface before the IPv4-over-IPv6 child); among its routes the lowest metric does.
 */
export const defaultGatewayOf = (routes: readonly Route[], interfaceNames: readonly string[]): string | null => {
  for (const name of interfaceNames) {
    const candidates = routes
      .filter((route) =>
        route.destination === DEFAULT_DESTINATION
        && route.interface === name
        && !EMPTY_GATEWAYS.has(route.gateway)
      )
      .sort((left, right) => left.metric - right.metric);
    const best = candidates[0];

    if (best !== undefined) {
      return best.gateway;
    }
  }

  return null;
};
