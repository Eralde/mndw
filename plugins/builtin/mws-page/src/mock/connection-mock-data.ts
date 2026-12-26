import type {MwsNode} from '../domain/mws/mws.types';
import {extenderMac} from './large-mock-data';

/** The mock extender that shows the "rebooting" state. */
export const MOCK_REBOOTING_EXTENDER_INDEX = 5;

/** The mock extender that shows the "connecting" state. */
export const MOCK_RECONNECTING_EXTENDER_INDEX = 7;

/**
 * Puts one mock extender into each connection state, so the map shows both. The nodes are the ones the mock service
 * has just built, so they are changed in place. The states do not expire in mock mode.
 */
export function applyConnectionMockNodes(roots: MwsNode[]): MwsNode[] {
  const states = new Map<string, 'rebooting' | 'reconnecting'>([
    [extenderMac(MOCK_REBOOTING_EXTENDER_INDEX), 'rebooting'],
    [extenderMac(MOCK_RECONNECTING_EXTENDER_INDEX), 'reconnecting'],
  ]);
  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined) {
      continue;
    }

    const state = states.get(node.mac);

    if (state !== undefined && !node.isController) {
      node.persistentSession = false;
      node.connectionState = state;
    }

    for (const link of node.children) {
      stack.push(link.node);
    }
  }

  return roots;
}
