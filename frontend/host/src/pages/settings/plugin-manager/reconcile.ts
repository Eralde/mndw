import type {PluginCapability} from '@mndw/sdk-internal';

import type {PluginListEntry} from '../../../runtime/plugin-types.js';

export type LifecycleOp =
  | {kind: 'delete'}
  | {kind: 'deny'; update?: string; install?: string}
  | {kind: 'enable'}
  | {kind: 'disable'}
  // `installedAt` is the installed record's stamp when the update was decided: apply always writes a new one, while a
  // rollback or startup recovery drops the update and restores the old record unchanged.
  | {kind: 'approve'; update?: string; install?: string; installedAt?: string}
  | {kind: 'restart'}
  | {kind: 'capability'; capability: PluginCapability; enabled: boolean};

export type RowState =
  | 'working'
  | 'reconciling'
  | 'notice-finishing'
  | 'notice-rejected'
  | 'outcome-unknown'
  | 'error';

export interface PluginRowState {
  state: RowState;
  message: string;
  operation?: LifecycleOp;
}

export type ReconcileOutcome = 'ok' | 'notice-finishing' | 'outcome-unknown';

export function expectedStateReached(op: LifecycleOp, name: string, list: PluginListEntry[]): boolean {
  const entry = list.find((item) => item.name === name);

  switch (op.kind) {
    case 'delete':
      return entry === undefined;
    case 'deny':
      // Declining an update leaves the plugin in the list; the staged archive is what goes away.
      return op.update === undefined
        ? entry === undefined
        : entry !== undefined && entry.pendingUpdate?.digest !== op.update;
    case 'enable':
      return entry?.enabled === true;
    case 'disable':
      return entry?.enabled === false;
    case 'approve':
      return op.update === undefined
        ? entry?.approval === 'approved'
        : entry?.approval === 'approved'
          && entry.pendingUpdate?.digest !== op.update
          // A discarded update clears the digest too, so the digest alone cannot tell applied from dropped.
          && entry.installedAt !== op.installedAt;
    case 'restart':
      return false;
    case 'capability':
      return entry?.capabilityGrants?.[op.capability] === op.enabled;
  }
}

async function pollUntil(
  reached: () => Promise<boolean>,
  options: {polls: number; intervalMs: number},
): Promise<ReconcileOutcome> {
  for (let attempt = 0; attempt < options.polls; attempt += 1) {
    if (await reached()) {
      return 'ok';
    }

    if (attempt + 1 < options.polls && options.intervalMs > 0) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, options.intervalMs));
    }
  }

  return 'notice-finishing';
}

export async function reconcile(
  op: LifecycleOp,
  name: string,
  listPlugins: () => Promise<PluginListEntry[]>,
  options: {polls: number; intervalMs: number},
): Promise<ReconcileOutcome> {
  if (op.kind === 'restart') {
    return 'outcome-unknown';
  }

  return await pollUntil(async () => expectedStateReached(op, name, await listPlugins()), options);
}

/**
 * A refused plugin has no list entry, so `reconcile` would call its delete done before it ran. Its delete is settled
 * when the refused list no longer names it.
 */
export async function reconcileRefusedDelete(
  name: string,
  listRefused: () => Promise<readonly {name: string}[]>,
  options: {polls: number; intervalMs: number},
): Promise<ReconcileOutcome> {
  return await pollUntil(async () => !(await listRefused()).some((item) => item.name === name), options);
}
