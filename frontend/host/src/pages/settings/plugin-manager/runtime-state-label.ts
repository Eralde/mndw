import {hostT} from '../../../services/host-i18n.svelte.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';

export type RuntimeState = NonNullable<PluginListEntry['runtime']>['state'];

export function runtimeStateLabel(state: RuntimeState): string {
  switch (state) {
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
  }
}
