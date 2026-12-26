import type {PluginPolicies, PolicyApplyOptions, PolicyApplyResult, PolicySnapshot} from '@mndw/sdk';
import {POLICY_LIMITS, effectiveFor, usersOf, validate} from '@mndw/sdk/internal/policy-rules';
import {takeUntil} from 'rxjs';
import type {PluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {abortError, combineSignals} from './policies-utils.js';
import type {PoliciesService} from './policies.service.js';

function withContextSignal<T>(
  contextSignal: AbortSignal,
  optionsSignal: AbortSignal | undefined,
  operation: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  const combined = combineSignals(contextSignal, optionsSignal);

  try {
    return operation(combined.signal).finally(() => combined.dispose());
  } catch (error) {
    combined.dispose();

    return Promise.reject(error instanceof Error ? error : new Error('Policy operation failed.', {cause: error}));
  }
}

/** `device.domain.policies` of one plugin context, forwarding to the shared host cache while that context lives. */
export function createPoliciesFacade(
  service: PoliciesService,
  lifetime: PluginLifetime,
  signal: AbortSignal,
): PluginPolicies {
  const isEnded = (): boolean => lifetime.ended || signal.aborted;
  let lastSnapshot: PolicySnapshot | null = null;

  lifetime.ended$.subscribe(() => {
    lastSnapshot = service.snapshot;
  });

  const facade = Object.create(null) as PluginPolicies;

  Object.defineProperties(
    facade,
    {
      snapshot: {
        enumerable: true,
        get: (): PolicySnapshot | null => lifetime.ended ? lastSnapshot : service.snapshot,
      },
      snapshot$: {
        enumerable: true,
        value: service.snapshot$.pipe(takeUntil(lifetime.ended$)),
      },
      refresh: {
        enumerable: true,
        value: (options?: Parameters<PluginPolicies['refresh']>[0]): Promise<PolicySnapshot> => {
          return isEnded()
            ? Promise.reject(abortError())
            : withContextSignal(signal, options?.signal, (combinedSignal) => service.refresh({signal: combinedSignal}));
        },
      },
      apply: {
        enumerable: true,
        value: (
          changes: Parameters<PluginPolicies['apply']>[0],
          options?: PolicyApplyOptions,
        ): Promise<PolicyApplyResult> => {
          return isEnded()
            ? Promise.reject(abortError())
            : withContextSignal(
              signal,
              options?.signal,
              (combinedSignal) =>
                service.apply(
                  changes,
                  {
                    ...options,
                    signal: combinedSignal,
                  },
                ),
            );
        },
      },
      save: {
        enumerable: true,
        value: (options?: PolicyApplyOptions): Promise<void> => {
          return isEnded()
            ? Promise.reject(abortError())
            : withContextSignal(
              signal,
              options?.signal,
              (combinedSignal) =>
                service.save({
                  ...options,
                  signal: combinedSignal,
                }),
            );
        },
      },
      validate: {enumerable: true, value: validate},
      usersOf: {enumerable: true, value: usersOf},
      effectiveFor: {enumerable: true, value: effectiveFor},
      limits: {enumerable: true, value: POLICY_LIMITS},
    },
  );

  return Object.freeze(facade);
}
