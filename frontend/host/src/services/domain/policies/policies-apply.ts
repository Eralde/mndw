import {type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {
  type ConnectionPolicy,
  type PolicyApplyResult,
  type PolicyChange,
  type PolicyChoice,
  type PolicyIssue,
  type PolicySnapshot,
  type PolicyUnconfirmed,
  PolicyWriteError,
} from '@mndw/sdk';
import {validate} from '@mndw/sdk/internal/policy-rules';
import {SAVE_CONFIGURATION_QUERY} from '../../interfaces/interfaces-queries.js';
import {buildPolicyChange} from './policies-queries.js';
import {abortError, isRecord, withSignal} from './policies-utils.js';

const noop = (): void => undefined;

const UNKNOWN_INPUT_SNAPSHOT: PolicySnapshot = {
  policies: null,
  connections: null,
  hosts: null,
  segments: null,
  defaultPolicy: null,
  issues: [],
  writable: false,
  readAt: 0,
  configChecksum: null,
};

function hasDeviceError(reply: unknown): boolean {
  if (Array.isArray(reply)) {
    return reply.some((item) => hasDeviceError(item));
  }

  return isRecord(reply) && Object.keys(RciResponseHelper.getErrors(reply)).length > 0;
}

function issueError(issues: readonly PolicyIssue[], snapshot: PolicySnapshot): PolicyWriteError {
  return new PolicyWriteError('INVALID', 'Policy changes are invalid.', {issues, snapshot});
}

function unsupportedError(snapshot: PolicySnapshot | null): PolicyWriteError {
  return new PolicyWriteError('UNSUPPORTED', 'Policy settings cannot be written from this device reply.', {snapshot});
}

function includedMembers(members: ConnectionPolicy['members']): readonly string[] {
  return members.filter((member) => member.included).map((member) => member.interface);
}

function sameChoice(left: PolicyChoice, right: PolicyChoice): boolean {
  return left.kind === right.kind && (left.kind !== 'policy' || (right.kind === 'policy' && left.id === right.id));
}

function unconfirmedPolicyFields(
  change: Extract<PolicyChange, {kind: 'create' | 'update'}>,
  policy: ConnectionPolicy | undefined,
): PolicyUnconfirmed['fields'][number][] {
  const fields: PolicyUnconfirmed['fields'][number][] = [];

  if (policy === undefined) {
    return ['exists'];
  }

  if (change.kind === 'create' || change.label !== undefined) {
    const label = change.label;

    if (policy.label !== label) {
      fields.push('label');
    }
  }

  if (change.kind === 'create' || change.multipath !== undefined) {
    if (policy.multipath !== change.multipath) {
      fields.push('multipath');
    }
  }

  if (change.kind === 'create' || change.auto !== undefined) {
    if (policy.auto !== change.auto) {
      fields.push('auto');
    }
  }

  if (change.kind === 'create' || change.members !== undefined) {
    const members = change.members;

    if (
      members !== undefined
      && includedMembers(policy.members).join('\u0000') !== includedMembers(members).join('\u0000')
    ) {
      fields.push('members');
    }
  }

  return fields;
}

function unconfirmedForChange(
  change: PolicyChange,
  index: number,
  snapshot: PolicySnapshot,
  createdId: string | undefined,
): PolicyUnconfirmed | null {
  if (change.kind === 'create') {
    const policy = snapshot.policies?.find((candidate) => candidate.id === createdId);
    const fields = unconfirmedPolicyFields(change, policy);

    return fields.length === 0 ? null : {change: index, fields};
  }

  if (change.kind === 'update' || change.kind === 'delete') {
    const policy = snapshot.policies?.find((candidate) => candidate.id === change.id);

    if (change.kind === 'delete') {
      return snapshot.policies === null || policy !== undefined ? {change: index, fields: ['exists']} : null;
    }

    const fields = unconfirmedPolicyFields(change, policy);

    return fields.length === 0 ? null : {change: index, fields};
  }

  if (change.kind === 'bind-host') {
    if (snapshot.hosts === null) {
      return {change: index, fields: ['choice']};
    }

    const mac = change.mac.toLowerCase();
    const actual: PolicyChoice = snapshot.hosts.find((binding) => binding.mac.toLowerCase() === mac)?.choice
      ?? {kind: 'permit'};

    return sameChoice(actual, change.choice) ? null : {change: index, fields: ['choice']};
  }

  if (snapshot.segments === null) {
    return {change: index, fields: ['choice']};
  }

  const actual: PolicyChoice = snapshot.segments.find((binding) => binding.segment === change.segment)?.choice
    ?? {kind: 'permit'};

  return sameChoice(actual, change.choice) ? null : {change: index, fields: ['choice']};
}

function reconcile(
  changes: readonly PolicyChange[],
  created: Readonly<Record<number, string>>,
  snapshot: PolicySnapshot,
): readonly PolicyUnconfirmed[] {
  const unconfirmed: PolicyUnconfirmed[] = [];

  changes.forEach((change, index) => {
    const result = unconfirmedForChange(change, index, snapshot, created[index]);

    if (result !== null) {
      unconfirmed.push(result);
    }
  });

  return unconfirmed;
}

interface IndexedQuery {
  readonly query: RciQuery;
  readonly change: number;
  readonly createdId?: string;
}

function queryKey(query: RciQuery): string {
  return `${query.path}\u0000${JSON.stringify(query.data)}`;
}

function compactIndexedQueries(queries: readonly IndexedQuery[]): IndexedQuery[] {
  const lastIndexes = new Map<string, number>();

  queries.forEach(({query}, index) => lastIndexes.set(queryKey(query), index));

  return queries.filter(({query}, index) => lastIndexes.get(queryKey(query)) === index);
}

interface BuiltRequests {
  readonly compacted: readonly IndexedQuery[];
  readonly created: Readonly<Record<number, string>>;
}

function buildRequests(changes: readonly PolicyChange[], snapshot: PolicySnapshot): BuiltRequests {
  const indexed: IndexedQuery[] = [];
  const created: Record<number, string> = {};
  let working = snapshot;

  changes.forEach((change, index) => {
    const built = buildPolicyChange(change, working);
    const createdId = built.createdId;

    if (createdId !== undefined) {
      created[index] = createdId;
    }

    built.queries.forEach((query, queryIndex) => {
      indexed.push({
        query,
        change: index,
        ...(queryIndex === 0 && createdId !== undefined ? {createdId} : {}),
      });
    });

    working = built.snapshot;
  });

  return {compacted: compactIndexedQueries(indexed), created};
}

/** The `bind-host` changes whose row was sent, in the order sent (an exact duplicate was sent once). */
function sentHostBindings(
  changes: readonly PolicyChange[],
  sent: readonly IndexedQuery[],
): {readonly index: number; readonly mac: string; readonly choice: PolicyChoice}[] {
  return sent.flatMap(({change: index}) => {
    const change = changes[index];

    return change?.kind === 'bind-host' ? [{index, mac: change.mac, choice: change.choice}] : [];
  });
}

interface ClassifiedReplies {
  readonly failedWrites: ReadonlyMap<number, {readonly change: number; readonly message: string}>;
  readonly createdAccepted: Readonly<Record<number, string>>;
  readonly saveFailed: boolean;
}

function classifyReplies(compacted: readonly IndexedQuery[], replies: readonly unknown[]): ClassifiedReplies {
  const failedWrites = new Map<number, {readonly change: number; readonly message: string}>();
  const createdAccepted: Record<number, string> = {};

  compacted.forEach(({change, createdId}, index) => {
    if (hasDeviceError(replies[index])) {
      failedWrites.set(change, {change, message: 'The device refused this policy change.'});
    } else if (createdId !== undefined) {
      createdAccepted[change] = createdId;
    }
  });

  return {
    failedWrites,
    createdAccepted,
    saveFailed: hasDeviceError(replies[compacted.length]),
  };
}

export interface PoliciesApplyDeps {
  readonly getSnapshot: () => PolicySnapshot | null;
  readonly refresh: (session: AbortSignal, afterWrite: boolean) => Promise<PolicySnapshot>;
  readonly execute: (queries: readonly RciQuery[], session: AbortSignal) => Promise<readonly unknown[]>;
  /**
   * Called for each client whose access row this write sent: with the choice when the device accepted it, with `null`
   * when the write got no answer. The clients service remembers it, as the saved configuration can lag.
   */
  readonly onHostBound?: (mac: string, choice: PolicyChoice | null) => void;
}

/** Serializes policy writes shared by every plugin context. */
export class PoliciesApply {
  private readonly deps: PoliciesApplyDeps;
  private tail: Promise<void> = Promise.resolve();
  private stale = false;

  constructor(deps: PoliciesApplyDeps) {
    this.deps = deps;
  }

  public snapshotRefreshed(): void {
    this.stale = false;
  }

  public apply(
    changes: readonly PolicyChange[],
    session: AbortSignal,
    signal?: AbortSignal,
  ): Promise<PolicyApplyResult> {
    if (signal?.aborted === true || session.aborted) {
      return Promise.reject(abortError());
    }

    if (changes.length === 0) {
      return Promise.resolve({kind: 'unchanged', snapshot: this.deps.getSnapshot()});
    }

    return this.enqueue(() => this.applyAtTurn(changes, session, signal), signal);
  }

  public save(session: AbortSignal, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true || session.aborted) {
      return Promise.reject(abortError());
    }

    return this.enqueue(() => this.saveAtTurn(session, signal), signal);
  }

  private enqueue<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const result = this.tail.then(() => {
      if (signal?.aborted === true) {
        throw abortError();
      }

      return work();
    });

    this.tail = result.then(noop, noop);

    result.catch(noop);

    return withSignal(result, signal);
  }

  private async applyAtTurn(
    changes: readonly PolicyChange[],
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<PolicyApplyResult> {
    this.assertAlive(session, signal);

    const unknownChanges = validate(changes, UNKNOWN_INPUT_SNAPSHOT).filter((issue) => issue.code === 'UNKNOWN_CHANGE');

    if (unknownChanges.length > 0) {
      throw new PolicyWriteError(
        'INVALID',
        'Policy changes contain unsupported input.',
        {
          issues: unknownChanges,
          snapshot: this.deps.getSnapshot(),
        },
      );
    }

    let snapshot = this.deps.getSnapshot();

    if (snapshot === null || this.stale) {
      try {
        snapshot = await this.deps.refresh(session, false);
        this.stale = false;
      } catch (error) {
        this.markStale();

        throw error;
      }
    }

    this.assertAlive(session, signal);

    if (!snapshot.writable || snapshot.policies === null) {
      throw unsupportedError(snapshot);
    }

    const issues = validate(changes, snapshot);

    if (issues.length > 0) {
      throw issueError(issues, snapshot);
    }

    const {compacted, created} = buildRequests(changes, snapshot);

    if (compacted.length === 0) {
      return {kind: 'unchanged', snapshot};
    }

    return this.executeRequests(changes, created, compacted, session, signal);
  }

  private async executeRequests(
    changes: readonly PolicyChange[],
    created: Readonly<Record<number, string>>,
    compacted: readonly IndexedQuery[],
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<PolicyApplyResult> {
    this.assertAlive(session, signal);

    const requests = [...compacted.map(({query}) => query), SAVE_CONFIGURATION_QUERY];
    let replies: readonly unknown[];

    try {
      replies = await this.deps.execute(requests, session);
    } catch (error) {
      if (session.aborted) {
        throw abortError();
      }

      for (const {mac} of sentHostBindings(changes, compacted)) {
        this.deps.onHostBound?.(mac, null);
      }

      const reread = await this.readAfterWrite(session);

      throw new PolicyWriteError(
        'NO_ANSWER',
        'The device did not answer the policy write.',
        {
          snapshot: reread.snapshot ?? this.deps.getSnapshot(),
          unconfirmed: reread.snapshot === null ? [] : reconcile(changes, created, reread.snapshot),
        },
        {cause: error},
      );
    }

    const {failedWrites, createdAccepted, saveFailed} = classifyReplies(compacted, replies);

    for (const {index, mac, choice} of sentHostBindings(changes, compacted)) {
      if (!failedWrites.has(index)) {
        this.deps.onHostBound?.(mac, choice);
      }
    }

    const reread = await this.readAfterWrite(session);
    const finalSnapshot = reread.snapshot ?? this.deps.getSnapshot();
    const unconfirmed = reread.snapshot === null ? [] : reconcile(changes, created, reread.snapshot);

    if (failedWrites.size > 0) {
      throw new PolicyWriteError(
        'REFUSED',
        'The device refused one or more policy changes.',
        {
          failures: [
            ...failedWrites.values(),
            ...(saveFailed ? [{change: 'save' as const, message: 'The device refused the configuration save.'}] : []),
          ],
          created: createdAccepted,
          snapshot: finalSnapshot,
          unconfirmed,
        },
      );
    }

    if (saveFailed) {
      throw new PolicyWriteError(
        'NOT_SAVED',
        'The device did not save the policy changes.',
        {
          failures: [{change: 'save', message: 'The device refused the configuration save.'}],
          created,
          snapshot: finalSnapshot,
          unconfirmed,
        },
      );
    }

    if (reread.snapshot === null) {
      return {kind: 'written-not-reread', snapshot: this.deps.getSnapshot(), error: reread.error};
    }

    return {kind: 'written', snapshot: reread.snapshot, created: Object.freeze({...created}), unconfirmed};
  }

  private async saveAtTurn(session: AbortSignal, signal: AbortSignal | undefined): Promise<void> {
    this.assertAlive(session, signal);

    let replies: readonly unknown[];

    try {
      replies = await this.deps.execute([SAVE_CONFIGURATION_QUERY], session);
    } catch (error) {
      if (session.aborted) {
        throw abortError();
      }

      throw new PolicyWriteError(
        'NO_ANSWER',
        'The device did not answer the configuration save.',
        {
          snapshot: this.deps.getSnapshot(),
        },
        {cause: error},
      );
    }

    if (hasDeviceError(replies[0])) {
      throw new PolicyWriteError(
        'NOT_SAVED',
        'The device did not save the policy changes.',
        {
          failures: [{change: 'save', message: 'The device refused the configuration save.'}],
          snapshot: this.deps.getSnapshot(),
        },
      );
    }
  }

  private async readAfterWrite(
    session: AbortSignal,
  ): Promise<{readonly snapshot: PolicySnapshot | null; readonly error: unknown}> {
    if (session.aborted) {
      this.markStale();

      return {snapshot: null, error: abortError()};
    }

    try {
      const snapshot = await this.deps.refresh(session, true);

      this.stale = false;

      return {snapshot, error: null};
    } catch (error) {
      this.markStale();

      return {snapshot: null, error};
    }
  }

  private markStale(): void {
    this.stale = true;
  }

  private assertAlive(session: AbortSignal, signal: AbortSignal | undefined): void {
    if (session.aborted || signal?.aborted === true) {
      throw abortError();
    }
  }
}

export function createPoliciesApply(deps: PoliciesApplyDeps): PoliciesApply {
  return new PoliciesApply(deps);
}
