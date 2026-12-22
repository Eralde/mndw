import {hostT} from '../../../services/host-i18n.svelte.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';

export type RuntimeState = NonNullable<PluginListEntry['runtime']>['state'];
export type RuntimeReason = NonNullable<PluginListEntry['runtime']>['reason'];

type DisplayRuntimeState = 'stopped' | 'capacity_blocked' | 'starting' | 'ready' | 'backoff' | 'failed';

function unavailableDisplayState(reason: RuntimeReason | undefined): DisplayRuntimeState {
  switch (reason) {
    case 'capacity':
      return 'capacity_blocked';
    case 'backoff':
      return 'backoff';
    case 'failed':
      return 'failed';
    default:
      return 'stopped';
  }
}

export function runtimeStateLabel(state: RuntimeState, reason?: RuntimeReason): string {
  const displayState = state === 'unavailable' ? unavailableDisplayState(reason) : state;

  switch (displayState) {
    case 'stopped':
      return hostT('settings.plugin-manager.runtime-state-stopped');
    case 'capacity_blocked':
      return hostT('settings.plugin-manager.runtime-state-capacity-blocked');
    case 'starting':
      return hostT('settings.plugin-manager.runtime-state-starting');
    case 'ready':
      return hostT('settings.plugin-manager.runtime-state-ready');
    case 'backoff':
      return hostT('settings.plugin-manager.runtime-state-backoff');
    case 'failed':
      return hostT('settings.plugin-manager.runtime-state-failed');
    case 'maintenance':
      return hostT('settings.plugin-manager.runtime-state-maintenance');
    case 'disabled':
      return hostT('settings.plugin-manager.runtime-state-disabled');
    case 'not-approved':
      return hostT('settings.plugin-manager.runtime-state-not-approved');
    case 'blocked':
      return hostT('settings.plugin-manager.runtime-state-blocked');
    case 'incompatible':
      return hostT('settings.plugin-manager.runtime-state-incompatible');
  }
}

/** The state as it reads right after a plugin name in the backend status block (lower case, masculine in Russian). */
export function backendStatusStateLabel(state: RuntimeState, reason?: RuntimeReason): string {
  const displayState = state === 'unavailable' ? unavailableDisplayState(reason) : state;

  switch (displayState) {
    case 'stopped':
      return hostT('settings.plugin-manager.backend-status-state-stopped');
    case 'capacity_blocked':
      return hostT('settings.plugin-manager.backend-status-state-capacity-blocked');
    case 'starting':
      return hostT('settings.plugin-manager.backend-status-state-starting');
    case 'ready':
      return hostT('settings.plugin-manager.backend-status-state-ready');
    case 'backoff':
      return hostT('settings.plugin-manager.backend-status-state-backoff');
    case 'failed':
      return hostT('settings.plugin-manager.backend-status-state-failed');
    case 'maintenance':
      return hostT('settings.plugin-manager.backend-status-state-maintenance');
    case 'disabled':
      return hostT('settings.plugin-manager.backend-status-state-disabled');
    case 'not-approved':
      return hostT('settings.plugin-manager.backend-status-state-not-approved');
    case 'blocked':
      return hostT('settings.plugin-manager.backend-status-state-blocked');
    case 'incompatible':
      return hostT('settings.plugin-manager.backend-status-state-incompatible');
  }
}
