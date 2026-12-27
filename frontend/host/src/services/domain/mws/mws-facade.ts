import type {MwsSnapshot, MwsState, MwsSupport, PluginMws} from '@mndw/sdk';
import {Observable, takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {abortError, withContextSignal} from '../policies/policies-utils.js';
import type {MwsService} from './mws.service.js';

/** `device.domain.mws` of one plugin context, forwarding to the shared host read while that context lives. */
export function createMwsFacade(
  service: MwsService,
  lifetime: PluginLifetime,
  signal: AbortSignal,
): PluginMws {
  const isEnded = (): boolean => lifetime.ended || signal.aborted;
  let lastSnapshot: MwsSnapshot | null = null;
  let lastSupport: MwsSupport = {kind: 'unknown'};

  lifetime.ended$.subscribe(() => {
    lastSnapshot = service.snapshot;
    lastSupport = service.support;
  });

  const facade = Object.create(null) as PluginMws;

  Object.defineProperties(
    facade,
    {
      support: {
        enumerable: true,
        get: (): MwsSupport => lifetime.ended ? lastSupport : service.support,
      },
      snapshot: {
        enumerable: true,
        get: (): MwsSnapshot | null => lifetime.ended ? lastSnapshot : service.snapshot,
      },
      snapshot$: {
        enumerable: true,
        value: service.snapshot$.pipe(takeUntil(lifetime.ended$)),
      },
      watch: {
        enumerable: true,
        value: (options?: Parameters<PluginMws['watch']>[0]): Observable<MwsState> => {
          return service.watch(options).pipe(takeUntil(lifetime.ended$));
        },
      },
      refresh: {
        enumerable: true,
        value: (options?: Parameters<PluginMws['refresh']>[0]): Promise<MwsSnapshot | null> => {
          return isEnded()
            ? Promise.reject(abortError())
            : withContextSignal(
              signal,
              options?.signal,
              (combinedSignal) => service.refresh({signal: combinedSignal}),
            );
        },
      },
    },
  );

  return Object.freeze(facade);
}
