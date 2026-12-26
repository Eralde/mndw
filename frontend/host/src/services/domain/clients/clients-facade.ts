import type {ClientsSnapshot, ClientsState, PluginClients} from '@mndw/sdk';
import {Observable, takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {abortError, withContextSignal} from '../policies/policies-utils.js';
import type {ClientsService} from './clients.service.js';

/** `device.domain.clients` of one plugin context, forwarding to the shared host cache while that context lives. */
export function createClientsFacade(
  service: ClientsService,
  lifetime: PluginLifetime,
  signal: AbortSignal,
): PluginClients {
  const isEnded = (): boolean => lifetime.ended || signal.aborted;
  let lastSnapshot: ClientsSnapshot | null = null;

  lifetime.ended$.subscribe(() => {
    lastSnapshot = service.snapshot;
  });

  const facade = Object.create(null) as PluginClients;

  Object.defineProperties(
    facade,
    {
      snapshot: {
        enumerable: true,
        get: (): ClientsSnapshot | null => lifetime.ended ? lastSnapshot : service.snapshot,
      },
      snapshot$: {
        enumerable: true,
        value: service.snapshot$.pipe(takeUntil(lifetime.ended$)),
      },
      watch: {
        enumerable: true,
        value: (options?: Parameters<PluginClients['watch']>[0]): Observable<ClientsState> => {
          return service.watch(options).pipe(takeUntil(lifetime.ended$));
        },
      },
      refresh: {
        enumerable: true,
        value: (options?: Parameters<PluginClients['refresh']>[0]): Promise<ClientsSnapshot> => {
          return isEnded()
            ? Promise.reject(abortError())
            : withContextSignal(
              signal,
              options?.signal,
              (combinedSignal) => service.refresh({signal: combinedSignal}),
            );
        },
      },
      wake: {
        enumerable: true,
        value: (mac: string, options?: Parameters<PluginClients['wake']>[1]): Promise<void> => {
          return isEnded()
            ? Promise.reject(abortError())
            : withContextSignal(
              signal,
              options?.signal,
              (combinedSignal) => service.wake(mac, {signal: combinedSignal}),
            );
        },
      },
    },
  );

  return Object.freeze(facade);
}
