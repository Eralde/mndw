import {type Observable, ReplaySubject, takeUntil} from 'rxjs';
import type {
  PluginPolicies,
  PolicyApplyOptions,
  PolicyApplyResult,
  PolicyChange,
  PolicyIssue,
  PolicySnapshot,
} from '../policy-source.js';
import {POLICY_LIMITS, effectiveFor, usersOf, validate} from '../policy-rules.js';

export interface TestPoliciesOptions {
  /** The snapshot the source starts with. Omitted: nothing has been read yet. */
  readonly snapshot?: PolicySnapshot;
  /** Answers a non-empty `apply()`. Omitted: it rejects, like the other undescribed test requests. */
  readonly apply?: (changes: readonly PolicyChange[]) => PolicyApplyResult | Promise<PolicyApplyResult>;
}

export interface TestPolicies {
  readonly source: PluginPolicies;
  /** The current snapshot. */
  readonly snapshot: PolicySnapshot | null;
  /** Makes this the current snapshot and emits it on `snapshot$`. */
  setSnapshot(snapshot: PolicySnapshot): void;
  /** Options passed to every `refresh()` call, in order. */
  readonly refreshCalls: readonly ({readonly signal?: AbortSignal} | undefined)[];
  /** Changes passed to every non-empty `apply()` call, in order. */
  readonly applyCalls: readonly (readonly PolicyChange[])[];
}

function abortError(...signals: readonly (AbortSignal | undefined)[]): Error | undefined {
  const aborted = signals.find((signal) => signal?.aborted === true);

  if (aborted === undefined) {
    return undefined;
  }

  return aborted.reason instanceof Error
    ? aborted.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

function refreshSnapshot(
  getSnapshot: () => PolicySnapshot | null,
  calls: ({readonly signal?: AbortSignal} | undefined)[],
  contextSignal: AbortSignal,
  options?: {readonly signal?: AbortSignal},
): Promise<PolicySnapshot> {
  calls.push(options);

  const error = abortError(contextSignal, options?.signal);

  if (error !== undefined) {
    return Promise.reject(error);
  }

  const snapshot = getSnapshot();

  return snapshot === null
    ? Promise.reject(new Error('test device.domain.policies has no snapshot; pass `snapshot` or call setSnapshot()'))
    : Promise.resolve(snapshot);
}

async function applyChanges(
  changes: readonly PolicyChange[],
  options: PolicyApplyOptions | undefined,
  getSnapshot: () => PolicySnapshot | null,
  testOptions: TestPoliciesOptions | undefined,
  contextSignal: AbortSignal,
  calls: (readonly PolicyChange[])[],
): Promise<PolicyApplyResult> {
  const error = abortError(contextSignal, options?.signal);

  if (error !== undefined) {
    throw error;
  }

  if (changes.length === 0) {
    return {kind: 'unchanged', snapshot: getSnapshot()};
  }

  const recorded = Object.freeze([...changes]);

  calls.push(recorded);

  if (testOptions?.apply === undefined) {
    throw new Error('test device.domain.policies.apply not configured');
  }

  return testOptions.apply(recorded);
}

function savePolicy(options: PolicyApplyOptions | undefined, contextSignal: AbortSignal): Promise<void> {
  const error = abortError(contextSignal, options?.signal);

  return error === undefined ? Promise.resolve() : Promise.reject(error);
}

/** @internal Used by `createTestPluginContext`. */
export function createTestPolicies(
  options: TestPoliciesOptions | undefined,
  signal: AbortSignal,
  ended: Observable<void>,
): TestPolicies {
  const subject = new ReplaySubject<PolicySnapshot>(1);
  const refreshCalls: ({readonly signal?: AbortSignal} | undefined)[] = [];
  const applyCalls: (readonly PolicyChange[])[] = [];
  let snapshot: PolicySnapshot | null = options?.snapshot ?? null;

  if (snapshot !== null) {
    subject.next(snapshot);
  }

  const source: PluginPolicies = Object.freeze({
    get snapshot(): PolicySnapshot | null {
      return snapshot;
    },
    snapshot$: subject.asObservable().pipe(takeUntil(ended)),
    refresh: (refreshOptions?: {readonly signal?: AbortSignal}): Promise<PolicySnapshot> => {
      return refreshSnapshot(() => snapshot, refreshCalls, signal, refreshOptions);
    },
    apply: (
      changes: readonly PolicyChange[],
      applyOptions?: PolicyApplyOptions,
    ): Promise<PolicyApplyResult> => applyChanges(changes, applyOptions, () => snapshot, options, signal, applyCalls),
    save: (saveOptions?: PolicyApplyOptions): Promise<void> => {
      return savePolicy(saveOptions, signal);
    },
    validate: (changes: readonly PolicyChange[], current: PolicySnapshot): readonly PolicyIssue[] => {
      return validate(changes, current);
    },
    usersOf,
    effectiveFor,
    limits: POLICY_LIMITS,
  });
  const fake: TestPolicies = {
    source,
    get snapshot(): PolicySnapshot | null {
      return snapshot;
    },
    setSnapshot: (next): void => {
      snapshot = next;

      subject.next(next);
    },
    refreshCalls,
    applyCalls,
  };

  return fake;
}
