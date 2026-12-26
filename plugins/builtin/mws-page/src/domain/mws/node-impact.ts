import {findNodeById} from './map-builder';
import type {MwsNode} from './mws.types';

export interface ImpactedClient {
  readonly mac: string;
  readonly name: string;
}

export interface ImpactedExtender {
  readonly id: string;
  readonly name: string;
  readonly clientCount: number;
}

/** Who loses connection when a node is rebooted or removed. */
export interface NodeImpact {
  /** The node's own active clients. */
  readonly clients: readonly ImpactedClient[];
  /** Every online node below it, wired or wireless, nested ones included, parents before their children. */
  readonly extenders: readonly ImpactedExtender[];
}

const NO_IMPACT: NodeImpact = {clients: [], extenders: []};

function activeClients(node: MwsNode): MwsNode['clients'] {
  return node.clients.filter((client) => client.active);
}

/**
 * An offline node has no live clients and nothing connects through it, so it costs no one a connection. A node that
 * is not in the tree has no impact either. An offline node below the target is left out of `extenders`: it has no
 * connection to lose.
 */
export function computeNodeImpact(roots: MwsNode[], nodeId: string): NodeImpact {
  const node = findNodeById(roots, nodeId);

  if (node?.isOnline !== true) {
    return NO_IMPACT;
  }

  const extenders: ImpactedExtender[] = [];
  const seen = new Set<MwsNode>([node]);
  const visit = (parent: MwsNode): void => {
    for (const {node: child} of parent.children) {
      if (seen.has(child)) {
        continue;
      }

      seen.add(child);

      if (child.isOnline) {
        extenders.push({id: child.id, name: child.name, clientCount: activeClients(child).length});
      }

      visit(child);
    }
  };

  visit(node);

  return {
    clients: activeClients(node).map(({mac, name}) => ({mac, name})),
    extenders,
  };
}
