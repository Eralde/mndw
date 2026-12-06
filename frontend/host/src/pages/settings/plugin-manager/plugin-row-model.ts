import type {PluginActivationBlocker} from '../../../runtime/mgmt-list-schema.js';
import {isPersistentRciCapability} from '@mndw/sdk-internal';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import type {PersistentSupport} from '../../../services/persistent-rci-session.service.js';
import type {PluginRowState} from './reconcile.js';

export type PluginRowStatus = 'running' | 'warning' | 'failed' | 'disabled';

/** What the backend actually does, as opposed to the enable switch, which is the operator's intent. */
export type PluginStatusKind =
  | 'disabled'
  | 'running'
  | 'enabled'
  | 'starting'
  | 'waiting'
  | 'capacity'
  | 'restarting'
  | 'incompatible'
  | 'error'
  | 'stopped';

export interface PluginStatus {
  kind: PluginStatusKind;
  /** The dot colour. Every `warning` and `failed` row also counts as needing attention. */
  tone: PluginRowStatus;
  /** The cause shown after "Error:"; absent when the daemon gave none. */
  reason?: string;
}

/** Why the controller token cannot serve a persistent-RCI plugin right now. */
export type ControllerTokenIssue = 'rejected' | 'missing';

/**
 * The daemon's activation gate still counts a rejected token as present, so the list carries no blocker for it. The
 * host knows the controller support (General settings polls it), so it names the problem on the rows that use it:
 * an enabled, approved service plugin that declares a persistent-RCI capability. `undefined` support means the
 * support is not known yet (auth mode unknown or not loaded) and flags nothing.
 */
export function controllerTokenIssue(
  item: PluginListEntry,
  support: PersistentSupport | undefined,
): ControllerTokenIssue | undefined {
  if (
    support === undefined || !item.enabled || item.approval !== 'approved' || item.review?.kind !== 'service'
    || !(item.capabilities ?? []).some(isPersistentRciCapability)
  ) {
    return undefined;
  }

  if (support === 'invalid') {
    return 'rejected';
  }

  return support === 'needs-token' || support === 'unknown' ? 'missing' : undefined;
}

/** The one place that decides what a row is doing: the dot, the label and the attention flag all follow it. */
export function deriveRowStatus(
  item: PluginListEntry,
  blockers: readonly PluginActivationBlocker[],
  context: {
    showLoadFailure: boolean;
    loadFailureReason: string | undefined;
    /** A restart of this plugin is in flight or has just finished: `stopped` is then part of it. */
    restarting?: boolean;
    tokenIssue?: ControllerTokenIssue | undefined;
  },
): PluginStatus {
  if (!item.enabled) {
    return {kind: 'disabled', tone: 'disabled'};
  }

  const runtime = item.runtime;

  if (context.showLoadFailure || runtime?.state === 'failed') {
    const reason = (context.showLoadFailure ? context.loadFailureReason : runtime?.lastError)?.trim();

    return reason ? {kind: 'error', tone: 'failed', reason} : {kind: 'error', tone: 'failed'};
  }

  if (blockers.length > 0 || context.tokenIssue !== undefined) {
    return {kind: 'waiting', tone: 'warning'};
  }

  if (runtime === undefined) {
    return {kind: 'running', tone: 'running'};
  }

  if (runtime.compatible === false) {
    return {kind: 'incompatible', tone: 'warning'};
  }

  switch (runtime.state) {
    case 'capacity_blocked':
      return {kind: 'capacity', tone: 'warning'};
    case 'backoff':
      return {kind: 'restarting', tone: 'warning'};
    case 'starting':
      return {kind: 'starting', tone: 'warning'};
    case 'stopped':
      // An exec plugin has no long-lived process, so stopped is its normal state. A restart passes through it.
      return item.review?.kind === 'service'
        ? context.restarting === true ? {kind: 'starting', tone: 'warning'} : {kind: 'stopped', tone: 'warning'}
        : {kind: 'enabled', tone: 'running'};
    default:
      return {kind: 'running', tone: 'running'};
  }
}

/** Everything a plugin row shows, computed once by the list so filtering and sorting use the same facts. */
export interface PluginRowModel {
  item: PluginListEntry;
  label: string;
  description: string | undefined;
  backendSummary: string[];
  versionWarnings: string[];
  sdkMajorWarning: string | undefined;
  row: PluginRowState | undefined;
  busy: boolean;
  showLoadFailure: boolean;
  loadRetrying: boolean;
  loadFailureReason: string | undefined;
  /**
   * Unmet activation prerequisites of an enabled, approved backend, whatever its runtime state; empty when none.
   * A blocked row gets the warning tone and counts as needing attention.
   */
  blockers: readonly PluginActivationBlocker[];
  /** The controller token cannot serve this persistent-RCI plugin (rejected or missing); undefined when fine. */
  tokenIssue: ControllerTokenIssue | undefined;
  /** Counts as "Needs attention" in the filter. */
  attention: boolean;
  /** Sorts first. Like `attention` but without the last action's error, so a row never jumps under the pointer. */
  priority: boolean;
  /** The dot colour, from `statusKind`. */
  status: PluginRowStatus;
  statusKind: PluginStatusKind;
  statusReason: string | undefined;
}
