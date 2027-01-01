import type {PluginInterfaceSource} from '@mndw/sdk';
import {takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../runtime/plugin-lifetime.js';
import {hostFacade, valueUntilEnd} from '../domain/host-calls.js';
import {abortError} from '../domain/policies/policies-utils.js';
import type {InterfacesService} from './interfaces.service.js';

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
  const live = <T>(call: () => Promise<T>): Promise<T> =>
    lifetime.ended || signal.aborted ? Promise.reject(abortError()) : call();
  const replies = valueUntilEnd(lifetime, () => service.replies);

  return hostFacade<PluginInterfaceSource>({
    get replies() {
      return replies();
    },
    replies$: service.replies$.pipe(takeUntil(lifetime.ended$)),
    refresh: (options) => live(() => service.refresh(options)),
    apply: (queries, options) => live(() => service.apply(queries, options)),
  });
}
