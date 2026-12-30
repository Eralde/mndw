import type {PluginActivationBlocker} from '../../../runtime/mgmt-list-schema.js';
import {isDeviceConditionBlocker} from '../../../runtime/device-condition.js';
import {isPersistentRciCapability} from '@mndw/sdk-internal';
import type {PluginVersionMismatch} from '../../../runtime/plugin-lock.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import type {PersistentSupport} from '../../../services/persistent-rci-session.service.js';
import type {PluginRowState} from './reconcile.js';

export type PluginRowStatus = 'running' | 'warning' | 'failed' | 'disabled';

/** What the backend actually does, as opposed to the enable switch, which is the operator's intent. */
export type PluginStatusKind =
  | 'disabled'
  | 'unavailable'
  | 'running'
  | 'enabled'
  | 'starting'
  | 'waiting'
  | 'maintenance'
  | 'blocked'
  | 'not-approved'
  | 'capacity'
  | 'restarting'
  | 'incompatible'
  | 'error'
  | 'stopped';

export interface PluginStatus {
  kind: PluginStatusKind;
  /** The dot colour, and the colour of the status line under the name. */
  tone: PluginRowStatus;
  /** The cause shown after "Error:"; absent when the daemon gave none. */
  reason?: string;
}

/**
 * The states that need no words under the name: the switch already says "on" or "off", and a plugin that is on works
 * until a line says otherwise. Every other state is told in the closed row.
 */
export function isQuietStatus(kind: PluginStatusKind): boolean {
  return kind === 'running' || kind === 'enabled' || kind === 'disabled';
}

/**
 * A plugin that does not work and will not mend itself, or that a security withdrawal condemns: it goes with the rows
 * that wait for a decision. A plugin that is only starting, in maintenance or waiting for the device does not count.
 */
export function isFailedRow(model: Pick<PluginRowModel, 'status' | 'statusKind' | 'withdrawn'>): boolean {
  return model.status === 'failed'
    || model.statusKind === 'stopped'
    || model.statusKind === 'restarting'
    || model.statusKind === 'incompatible'
    || model.withdrawn?.security === true;
}

type BackendRuntime = NonNullable<PluginListEntry['runtime']>;

function unavailableStatus(
  item: PluginListEntry,
  reason: BackendRuntime['reason'],
  restarting: boolean,
): PluginStatus {
  if (reason === 'capacity') {
    return {kind: 'capacity', tone: 'warning'};
  }

  if (reason === 'backoff') {
    return {kind: 'restarting', tone: 'warning'};
  }

  if (item.review?.kind === 'service') {
    return restarting ? {kind: 'starting', tone: 'warning'} : {kind: 'stopped', tone: 'warning'};
  }

  return {kind: 'enabled', tone: 'running'};
}

/**
 * Whether a service plugin has no running backend to hear the delete. Off, crashed/stopped, back-off, blocked,
 * waiting for a slot and incompatible have no backend process for `remove`. `starting` is counted as running because
 * the process may exist and a delete interrupts the start with the delete's reason, `remove`; `maintenance` may also
 * leave the process running and is not claimed stopped. An `exec` backend runs per request and a plugin without a
 * backend has no process, so neither gets the warning.
 */
export function serviceBackendNotRunning(item: PluginListEntry): boolean {
  if (item.review?.kind !== 'service') {
    return false;
  }

  if (!item.enabled) {
    return true;
  }

  const state = item.runtime?.state;

  return state !== undefined && state !== 'ready' && state !== 'starting' && state !== 'maintenance';
}

/** Whether the manifest declares a removal script; the daemon runs it when the plugin is deleted with its data. */
export function declaresRemoveScript(item: PluginListEntry): boolean {
  return (item.review?.removeCommand ?? '') !== '';
}

/** Whether the manifest declares history series: the delete dialog then offers to delete what the plugin recorded. */
export function declaresHistory(item: PluginListEntry): boolean {
  return (item.review?.historySeries ?? 0) > 0;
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

/** The one place that decides what a row is doing: the dot, the label and the line under the name all follow it. */
export function deriveRowStatus(
  item: PluginListEntry,
  blockers: readonly PluginActivationBlocker[],
  context: {
    showLoadFailure: boolean;
    loadFailureReason: string | undefined;
    /** A restart of this plugin is in flight or has just finished: unavailable is then part of it. */
    restarting?: boolean;
    tokenIssue?: ControllerTokenIssue | undefined;
  },
): PluginStatus {
  const runtime = item.runtime;

  // The device cannot run it (mode, firmware, or not read yet): nothing the operator does in mndw changes that, so it
  // is not a warning, whatever the switch or the runtime says.
  if (blockers.some(isDeviceConditionBlocker)) {
    return {kind: 'unavailable', tone: 'disabled'};
  }

  if (runtime?.state === 'not-approved') {
    return {kind: 'not-approved', tone: 'warning'};
  }

  if (!item.enabled) {
    return {kind: 'disabled', tone: 'disabled'};
  }

  if (
    context.showLoadFailure || (runtime?.state === 'unavailable' && runtime.reason === 'failed')
  ) {
    const reason = (context.showLoadFailure ? context.loadFailureReason : runtime?.lastError)?.trim();

    return reason ? {kind: 'error', tone: 'failed', reason} : {kind: 'error', tone: 'failed'};
  }

  if (blockers.length > 0 || context.tokenIssue !== undefined) {
    return {kind: 'waiting', tone: 'warning'};
  }

  if (runtime === undefined) {
    return {kind: 'running', tone: 'running'};
  }

  switch (runtime.state) {
    case 'ready':
      return item.review?.kind === 'exec'
        ? {kind: 'enabled', tone: 'running'}
        : {kind: 'running', tone: 'running'};
    case 'unavailable':
      return unavailableStatus(item, runtime.reason, context.restarting === true);
    case 'starting':
      return {kind: 'starting', tone: 'warning'};
    case 'maintenance':
      if (context.restarting === true) {
        return {kind: 'starting', tone: 'warning'};
      }

      return {kind: 'maintenance', tone: 'warning'};
    case 'blocked':
      return {kind: 'blocked', tone: 'warning'};
    case 'disabled':
      return {kind: 'disabled', tone: 'disabled'};
    case 'incompatible':
      return {kind: 'incompatible', tone: 'warning'};
    default:
      return {kind: 'running', tone: 'running'};
  }
}

/** What the expanded row says about why a backend stopped; every field is absent when the daemon gave nothing. */
export interface BackendStopDetails {
  exit?: string;
  error?: string;
  /** Only with the `backoff` reason: when the supervisor starts the backend again. */
  nextAttemptAt?: Date;
  /** Already redacted by the daemon. */
  stderr?: string[];
}

/**
 * The facts under the backend line. A running or starting backend has no stop to explain, so it shows none, even
 * when the daemon still carries the previous exit. A disabled plugin shows none either: "Disabled" is its reason, and
 * the stderr ring still holds the last run's lines, which would suggest a failure that did not happen.
 * `shownError` is the error the status label already shows; it is not repeated. Returns `undefined` when there is
 * nothing to show.
 */
export function backendStopDetails(item: PluginListEntry, shownError?: string): BackendStopDetails | undefined {
  const runtime = item.runtime;

  if (!item.enabled || runtime === undefined || runtime.state === 'ready' || runtime.state === 'starting') {
    return undefined;
  }

  const details: BackendStopDetails = {};
  const exit = runtime.lastExit?.trim();

  if (exit) {
    details.exit = exit;
  }

  const error = runtime.lastError?.trim();

  if (error && error !== shownError?.trim()) {
    details.error = error;
  }

  if (runtime.reason === 'backoff' && runtime.nextAttemptAt !== undefined) {
    const next = new Date(runtime.nextAttemptAt);

    if (!Number.isNaN(next.getTime())) {
      details.nextAttemptAt = next;
    }
  }

  if (runtime.recentStderr !== undefined && runtime.recentStderr.length > 0) {
    details.stderr = runtime.recentStderr;
  }

  return Object.keys(details).length > 0 ? details : undefined;
}

/**
 * The yank reason comes from the repository's index, so control and bidi characters could make the line read as
 * something else; they are dropped at display time.
 */
const DISPLAY_CONTROLS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** What the row says when the repository withdrew the installed version. */
export interface WithdrawnView {
  version: string;
  reason: string;
  security: boolean;
  /** The version the repository offers instead; absent when there is none yet. */
  newerVersion: string | undefined;
}

/** `undefined` when the repository did not withdraw the installed version. */
export function withdrawnView(item: PluginListEntry): WithdrawnView | undefined {
  if (item.withdrawn === undefined) {
    return undefined;
  }

  const reason = item.withdrawn.reason.replace(DISPLAY_CONTROLS, '').trim();

  return {
    version: item.version,
    reason: reason === '' ? '—' : reason,
    security: item.withdrawn.security,
    newerVersion: item.repositoryUpdate?.version,
  };
}

/** Everything a plugin row shows, computed once by the list so filtering and sorting use the same facts. */
export interface PluginRowModel {
  item: PluginListEntry;
  label: string;
  description: string | undefined;
  /** Plain text from the plugin shown in the delete dialog; never rendered as HTML. */
  removalNote: string | undefined;
  backendSummary: string[];
  versionWarnings: PluginVersionMismatch[];
  sdkMajorWarning: string | undefined;
  /** The version the repository offers for this plugin; the row's "Update" button installs it. */
  updateVersion: string | undefined;
  withdrawn: WithdrawnView | undefined;
  row: PluginRowState | undefined;
  busy: boolean;
  showLoadFailure: boolean;
  loadRetrying: boolean;
  loadFailureReason: string | undefined;
  /**
   * Unmet activation prerequisites of an approved backend, whatever its runtime state; empty when none. A disabled
   * row carries only the device conditions. A device condition makes the row `unavailable`; any other blocker gets
   * the warning tone.
   */
  blockers: readonly PluginActivationBlocker[];
  /** The controller token cannot serve this persistent-RCI plugin (rejected or missing); undefined when fine. */
  tokenIssue: ControllerTokenIssue | undefined;
  /** The dot colour, from `statusKind`. */
  status: PluginRowStatus;
  statusKind: PluginStatusKind;
  statusReason: string | undefined;
}
