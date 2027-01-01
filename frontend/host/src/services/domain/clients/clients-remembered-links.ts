import type {Client, ClientNode, ClientsSnapshot, RememberedLink} from '@mndw/sdk';

function sameNode(left: ClientNode, right: ClientNode): boolean {
  return left.kind === 'controller' ? right.kind === 'controller' : right.kind === 'extender' && left.cid === right.cid;
}

function sameLink(left: RememberedLink | null, right: RememberedLink | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }

  return left.kind === right.kind
    && left.port === right.port
    && left.band === right.band
    && left.seenAt === right.seenAt
    && sameNode(left.node, right.node);
}

/** An online client has a live `link`; a remembered one is only for a client that is not online. */
function clientWithLink(client: Client, entries: ReadonlyMap<string, RememberedLink>): Client {
  const lastLink = client.online ? null : entries.get(client.mac) ?? null;

  return sameLink(client.lastLink, lastLink) ? client : {...client, lastLink};
}

/**
 * The snapshot with the remembered connections of `mndwd` put in and `memory` set. Only `lastLink` and `memory` are
 * touched: `link` stays what the device said. The same snapshot comes back when nothing changes, so that a read of the
 * memory that found the same answer does not wake the watchers.
 */
export function withRememberedLinks(
  snapshot: ClientsSnapshot,
  memory: ClientsSnapshot['memory'],
  entries: ReadonlyMap<string, RememberedLink>,
): ClientsSnapshot {
  const known = memory === 'on' ? entries : new Map<string, RememberedLink>();
  const clients = snapshot.clients.map((client) => clientWithLink(client, known));
  const extenders = snapshot.extenders.map((client) => clientWithLink(client, known));
  const unchanged = snapshot.memory === memory
    && clients.every((client, index) => client === snapshot.clients[index])
    && extenders.every((client, index) => client === snapshot.extenders[index]);

  return unchanged ? snapshot : {...snapshot, clients, extenders, memory};
}
