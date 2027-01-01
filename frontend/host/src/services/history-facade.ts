import type {PluginHistory} from '@mndw/sdk';
import type {PluginLifetime} from '../runtime/plugin-lifetime.js';
import type {HistoryService} from './history.service.js';
import {contextCalls} from './domain/host-calls.js';

/**
 * `history` of one plugin context. It reads the history of `pluginId` only: the id is fixed here and no argument can
 * change it. Calls end with the context, and each one asks the daemon again.
 */
export function createHistoryFacade(
  service: HistoryService,
  pluginId: string,
  lifetime: PluginLifetime,
  signal: AbortSignal,
): PluginHistory {
  const call = contextCalls(lifetime, signal);
  const facade: PluginHistory = {
    // Read required `options.signal` before `contextCalls` so calls without options still reject.
    query: async (series, options) => {
      return await call(
        {signal: options.signal},
        (combined) => service.query(pluginId, series, {...options, signal: combined}),
      );
    },
    events: async (series, options) => {
      return await call(
        {signal: options.signal},
        (combined) => service.events(pluginId, series, {...options, signal: combined}),
      );
    },
    status: async (options) => {
      return await call(options, (combined) => service.status(pluginId, {signal: combined}));
    },
  };

  return Object.freeze(facade);
}
