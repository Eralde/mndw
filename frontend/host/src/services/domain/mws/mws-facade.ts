import type {PluginMws} from '@mndw/sdk';
import {takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {contextCalls, hostFacade, valueUntilEnd} from '../host-calls.js';
import type {MwsService} from './mws.service.js';

/** `device.domain.mws` of one plugin context, forwarding to the shared host read while that context lives. */
export function createMwsFacade(
  service: MwsService,
  lifetime: PluginLifetime,
  contextSignal: AbortSignal,
): PluginMws {
  const call = contextCalls(lifetime, contextSignal);
  const snapshot = valueUntilEnd(lifetime, () => service.snapshot);
  const support = valueUntilEnd(lifetime, () => service.support);

  return hostFacade<PluginMws>({
    get support() {
      return support();
    },
    get snapshot() {
      return snapshot();
    },
    snapshot$: service.snapshot$.pipe(takeUntil(lifetime.ended$)),
    watch: (options) => service.watch(options).pipe(takeUntil(lifetime.ended$)),
    refresh: (options) => call(options, (signal) => service.refresh({signal})),
  });
}
