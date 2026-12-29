import type {PluginHistory} from '@mndw/sdk';
import type {PluginLifetime} from '../runtime/plugin-lifetime.js';
import type {HistoryService} from './history.service.js';
import {abortError, withContextSignal} from './domain/policies/policies-utils.js';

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
  const guarded = <T>(
    optionsSignal: AbortSignal | undefined,
    operation: (combined: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> => {
    return lifetime.ended || signal.aborted
      ? Promise.reject(abortError())
      : withContextSignal(signal, optionsSignal, operation);
  };
  const facade: PluginHistory = {
    // `async`: a call with no options at all rejects, as a call with bad options does.
    query: async (series, options) => {
      return await guarded(
        options.signal,
        (combined) => service.query(pluginId, series, {...options, signal: combined}),
      );
    },
    events: async (series, options) => {
      return await guarded(
        options.signal,
        (combined) => service.events(pluginId, series, {...options, signal: combined}),
      );
    },
    status: async (options) => {
      return await guarded(options?.signal, (combined) => service.status(pluginId, {signal: combined}));
    },
  };

  return Object.freeze(facade);
}
