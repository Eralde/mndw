import type {RciQuery} from '@rci-tools/core';
import type {
  InterfaceApplyOptions,
  InterfaceApplyResult,
  InterfaceRefreshOptions,
  InterfaceReplies,
  PluginInterfaceSource,
} from '@mndw/sdk';
import {type Observable, takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../runtime/plugin-lifetime.js';
import type {InterfacesService} from './interfaces.service.js';

const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

/**
 * `device.interfaces` of one plugin context. It forwards to the shared service while the context lives. After the
 * context ends, `replies` keeps the value it had, `replies$` completes (a later subscription completes at once, and
 * neither counts as a subscriber of the service's poller), and new `refresh()`/`apply()` calls reject. A call that
 * already runs is not stopped: the host's read or write belongs to the host.
 */
export function createInterfacesFacade(
  service: InterfacesService,
  lifetime: PluginLifetime,
  signal: AbortSignal,
): PluginInterfaceSource {
  const isEnded = (): boolean => lifetime.ended || signal.aborted;

  let lastReplies: InterfaceReplies | null = null;

  // Subscribed first, so the value is kept before any other listener of the end runs.
  lifetime.ended$.subscribe(() => {
    lastReplies = service.replies;
  });

  const facade = Object.create(null) as {
    readonly replies: InterfaceReplies | null;
    readonly replies$: Observable<InterfaceReplies>;
    refresh: PluginInterfaceSource['refresh'];
    apply: PluginInterfaceSource['apply'];
  };

  Object.defineProperties(
    facade,
    {
      replies: {enumerable: true, get: (): InterfaceReplies | null => lifetime.ended ? lastReplies : service.replies},
      replies$: {enumerable: true, value: service.replies$.pipe(takeUntil(lifetime.ended$))},
      refresh: {
        enumerable: true,
        value: (options?: InterfaceRefreshOptions): Promise<InterfaceReplies> => {
          return isEnded() ? Promise.reject(abortError()) : service.refresh(options);
        },
      },
      apply: {
        enumerable: true,
        value: (queries: readonly RciQuery[], options?: InterfaceApplyOptions): Promise<InterfaceApplyResult> => {
          return isEnded() ? Promise.reject(abortError()) : service.apply(queries, options);
        },
      },
    },
  );

  return Object.freeze(facade);
}
