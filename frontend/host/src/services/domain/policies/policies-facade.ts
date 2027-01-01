import type {PluginPolicies} from '@mndw/sdk';
import {POLICY_LIMITS, effectiveFor, usersOf, validate} from '@mndw/sdk/internal/policy-rules';
import {takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {contextCalls, hostFacade, valueUntilEnd} from '../host-calls.js';
import type {PoliciesService} from './policies.service.js';

/** `device.domain.policies` of one plugin context, forwarding to the shared host cache while that context lives. */
export function createPoliciesFacade(
  service: PoliciesService,
  lifetime: PluginLifetime,
  contextSignal: AbortSignal,
): PluginPolicies {
  const call = contextCalls(lifetime, contextSignal);
  const snapshot = valueUntilEnd(lifetime, () => service.snapshot);

  return hostFacade<PluginPolicies>({
    get snapshot() {
      return snapshot();
    },
    snapshot$: service.snapshot$.pipe(takeUntil(lifetime.ended$)),
    refresh: (options) => call(options, (signal) => service.refresh({signal})),
    apply: (changes, options) => call(options, (signal) => service.apply(changes, {...options, signal})),
    save: (options) => call(options, (signal) => service.save({...options, signal})),
    validate,
    usersOf,
    effectiveFor,
    limits: POLICY_LIMITS,
  });
}
