import type {Translator} from '@mndw/sdk/svelte';
import type {InterfaceStat} from '@rci-tools/interfaces';
import type {WanConnection, WanConnectionKind} from '../model/connections.js';
import {type NameServer, nameServersOf} from '../rci/name-servers.js';
import {type Route, defaultGatewayOf} from '../rci/routes.js';
import {DSL_ROWS} from './dsl.js';
import {ETHERNET_ROWS} from './ethernet.js';
import {MOBILE_ROWS} from './mobile.js';
import {OTHER_ROWS} from './other.js';
import {PPP_ROWS} from './ppp.js';
import type {DetailInput, DetailRow, DetailValue} from './types.js';
import {WIFI_ROWS} from './wifi.js';

export type {DetailInput, DetailRow, DetailValue} from './types.js';

/** The rows of each kind of connection, in the order they are shown. To change a card, change its list. */
export const ROWS_BY_KIND: Readonly<Record<WanConnectionKind, readonly DetailRow[]>> = {
  ethernet: ETHERNET_ROWS,
  ppp: PPP_ROWS,
  wifi: WIFI_ROWS,
  mobile: MOBILE_ROWS,
  dsl: DSL_ROWS,
  other: OTHER_ROWS,
};

export interface DetailsSource {
  readonly conn: WanConnection;
  readonly stat: InterfaceStat | null;
  /** `null`: not read yet. */
  readonly routes: readonly Route[] | null;
  readonly nameServers: readonly NameServer[] | null;
  readonly format: Translator;
}

/**
 * The shown rows of one connection. The gateway and the name servers are picked for the connection's own interface
 * and, for the IPv4-over-IPv6 child, its interface after it.
 */
export function buildDetails(source: DetailsSource): DetailValue[] {
  const names = source.conn.ip46 === null ? [source.conn.root.name] : [source.conn.root.name, source.conn.ip46.name];
  const input: DetailInput = {
    conn: source.conn,
    stat: source.stat,
    gateway: source.routes === null ? null : defaultGatewayOf(source.routes, names),
    dns: source.nameServers === null ? [] : nameServersOf(source.nameServers, names),
    format: source.format,
  };
  const values: DetailValue[] = [];

  for (const row of ROWS_BY_KIND[source.conn.kind]) {
    const value = row.value(input);

    if (value !== null) {
      values.push({id: row.id, value});
    }
  }

  return values;
}
