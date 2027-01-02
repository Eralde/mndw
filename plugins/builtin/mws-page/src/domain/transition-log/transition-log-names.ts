import type {MwsClient, MwsNode} from '../mws/mws.types';
import type {TransitionLogEntry} from './transition-log.types';

/** Names by address, the address in lower case. The log writes an address in whatever case the device uses. */
export type TransitionLogNames = ReadonlyMap<string, string>;

function setName(names: Map<string, string>, address: string, name: string): void {
  if (name.trim() !== '') {
    names.set(address.toLowerCase(), name);
  }
}

/**
 * What the log calls each address: every node and every client by its name, and the controller also by the address of
 * each of its own access points (every band and segment has one of its own, the node itself lists only one). A client
 * that is not online keeps its name; when an address is in both lists, the online client wins.
 */
export function transitionLogNames(
  roots: readonly MwsNode[],
  controllerAccessPoints: readonly string[],
  offlineClients: readonly MwsClient[] = [],
): TransitionLogNames {
  const names = new Map<string, string>();
  const controllerName = roots.find((node) => node.isController)?.name.trim() ?? '';

  if (controllerName !== '') {
    for (const address of controllerAccessPoints) {
      names.set(address.toLowerCase(), controllerName);
    }
  }

  for (const client of offlineClients) {
    setName(names, client.mac, client.name);
  }

  const visit = (node: MwsNode): void => {
    setName(names, node.mac, node.name);

    for (const client of node.clients) {
      setName(names, client.mac, client.name);
    }

    for (const child of node.children) {
      visit(child.node);
    }
  };

  for (const root of roots) {
    visit(root);
  }

  return names;
}

export function sameTransitionLogNames(left: TransitionLogNames, right: TransitionLogNames): boolean {
  return left.size === right.size && [...left].every(([address, name]) => right.get(address) === name);
}

/** The entry as the person reads it: the client and both access points by name where a name is known. */
export function nameTransitionLogEntry(entry: TransitionLogEntry, names: TransitionLogNames): TransitionLogEntry {
  if (names.size === 0) {
    return entry;
  }

  const name = (value: string | null): string | null => value === null ? null : names.get(value.toLowerCase()) ?? value;

  return {...entry, client: name(entry.client) ?? entry.client, from: name(entry.from), to: name(entry.to)};
}
