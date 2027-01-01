import type {PluginClients} from '@mndw/sdk';
import {takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {contextCalls, hostFacade, valueUntilEnd} from '../host-calls.js';
import {buildAccessOptions} from './clients-access.js';
import {validateClientChanges} from './clients-apply.js';
import {PRIORITIES, SPEED_LIMIT_RANGE} from './clients-limits.js';
import type {ClientsService} from './clients.service.js';

/** `device.domain.clients` of one plugin context, forwarding to the shared host cache while that context lives. */
export function createClientsFacade(
  service: ClientsService,
  lifetime: PluginLifetime,
  contextSignal: AbortSignal,
): PluginClients {
  const call = contextCalls(lifetime, contextSignal);
  const snapshot = valueUntilEnd(lifetime, () => service.snapshot);

  return hostFacade<PluginClients>({
    get snapshot() {
      return snapshot();
    },
    snapshot$: service.snapshot$.pipe(takeUntil(lifetime.ended$)),
    watch: (options) => service.watch(options).pipe(takeUntil(lifetime.ended$)),
    refresh: (options) => call(options, (signal) => service.refresh({signal})),
    wake: (mac, options) => call(options, (signal) => service.wake(mac, {signal})),
    settings: (mac, options) => call(options, (signal) => service.settings(mac, {signal})),
    validate: (_mac, changes, settings) => validateClientChanges(changes, settings),
    accessOptions: buildAccessOptions,
    priorities: PRIORITIES,
    speedLimitRange: SPEED_LIMIT_RANGE,
    apply: (mac, changes, options) => call(options, (signal) => service.apply(mac, changes, {signal})),
    save: (options) => call(options, (signal) => service.save({signal})),
  });
}
