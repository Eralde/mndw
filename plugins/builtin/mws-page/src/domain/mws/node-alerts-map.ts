import type {MwsNode} from './mws.types';
import {type NodeAlert, type WlanSecurity, computeNodeAlerts} from './node-alerts';

/** Alerts by node id. A node that is not in the map has none. */
export type NodeAlertsById = ReadonlyMap<string, readonly NodeAlert[]>;

/** The alerts of every node of the forest that has any. */
export const alertsByNode = (roots: readonly MwsNode[], security: WlanSecurity | null): NodeAlertsById => {
  const result = new Map<string, readonly NodeAlert[]>();
  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined) {
      continue;
    }

    const alerts = computeNodeAlerts(node, security);

    if (alerts.length > 0) {
      result.set(node.id, alerts);
    }

    for (const link of node.children) {
      stack.push(link.node);
    }
  }

  return result;
};
