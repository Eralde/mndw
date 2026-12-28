import {type RciManager, type RciQuery} from '@rci-tools/core';
import {
  type InterfaceReplies,
  type PolicyApplyOptions,
  type PolicyApplyResult,
  type PolicyChange,
  type PolicyChoice,
  type PolicySnapshot,
} from '@mndw/sdk';
import {Observable, Subject, Subscription} from 'rxjs';
import {getAuthRunSignal} from '../../../state/app.svelte.js';
import {deepFreeze} from '../../../runtime/device-info-context.js';
import type {InterfaceConfigKey, InterfacesService} from '../../interfaces/interfaces.service.js';
import {createPoliciesApply} from './policies-apply.js';
import {POLICY_READ_QUERIES, PolicyReadError, connectionsFrom, parsePolicySnapshot} from './policies-read.js';
import {abortError, withSignal} from './policies-utils.js';

const noop = (): void => undefined;

function sameKey(left: InterfaceConfigKey | null, right: InterfaceConfigKey | null): boolean {
  return left === null || right === null
    ? left === right
    : left.checksum === right.checksum && left.date === right.date;
}

export interface PoliciesServiceDeps {
  readonly rci: RciManager;
  readonly interfaces: InterfacesService;
  readonly getSessionSignal?: () => AbortSignal;
  readonly now?: () => number;
  /** Told about each client access row a policy write sent; see `PoliciesApplyDeps.onHostBound`. */
  readonly onHostBound?: (mac: string, choice: PolicyChoice | null) => void;
}

/** Shared host reads for `ctx.device.domain.policies`. */
export class PoliciesService {
  private readonly rci: RciManager;
  private readonly interfaces: InterfacesService;
  private readonly getSessionSignal: () => AbortSignal;
  private readonly now: () => number;
  private readonly applyCoordinator: ReturnType<typeof createPoliciesApply>;
  private readonly changes = new Subject<PolicySnapshot>();

  private current: PolicySnapshot | null = null;
  private currentSession: AbortSignal | null = null;
  private inFlight: Promise<PolicySnapshot> | null = null;
  private readConfigKey: InterfaceConfigKey | null = null;
  private lastObservedConfigKey: InterfaceConfigKey | null = null;
  private hasObservedConfigKey = false;
  private rereadAfterInFlight = false;
  private subscribers = 0;
  private configKeySubscription: Subscription | null = null;
  private interfaceRepliesSubscription: Subscription | null = null;

  public readonly snapshot$: Observable<PolicySnapshot>;

  constructor(deps: PoliciesServiceDeps) {
    this.rci = deps.rci;
    this.interfaces = deps.interfaces;
    this.getSessionSignal = deps.getSessionSignal ?? getAuthRunSignal;
    this.now = deps.now ?? Date.now;
    this.applyCoordinator = createPoliciesApply({
      getSnapshot: () => this.current,
      refresh: (session, afterWrite) => this.refreshForWrite(session, afterWrite),
      execute: (queries, session) => this.executeWrites(session, queries),
      ...(deps.onHostBound === undefined ? {} : {onHostBound: deps.onHostBound}),
    });
    this.snapshot$ = new Observable<PolicySnapshot>((subscriber) => {
      this.bindSession();

      this.subscribers += 1;

      const inner = this.changes.subscribe(subscriber);

      if (this.current !== null) {
        subscriber.next(this.current);
      }

      this.syncInterfaceSubscriptions();

      if (this.current === null) {
        this.refresh().catch(noop);
      }

      if (this.interfaces.replies === null) {
        this.interfaces.refresh({maxAgeMs: 1_000}).catch(noop);
      }

      return () => {
        inner.unsubscribe();

        this.subscribers -= 1;

        this.syncInterfaceSubscriptions();
      };
    });
  }

  public get snapshot(): PolicySnapshot | null {
    return this.current;
  }

  public refresh(options: {readonly signal?: AbortSignal} = {}): Promise<PolicySnapshot> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    const session = this.bindSession();
    const read = this.inFlight ?? this.startRead(session);

    return withSignal(read, options.signal);
  }

  public apply(
    changes: readonly PolicyChange[],
    options: PolicyApplyOptions = {},
  ): Promise<PolicyApplyResult> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    return this.applyCoordinator.apply(changes, this.bindSession(), options.signal);
  }

  public save(options: PolicyApplyOptions = {}): Promise<void> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    return this.applyCoordinator.save(this.bindSession(), options.signal);
  }

  private async refreshForWrite(session: AbortSignal, afterWrite: boolean): Promise<PolicySnapshot> {
    if (session.aborted || this.currentSession !== session) {
      throw abortError();
    }

    if (afterWrite) {
      while (this.inFlight !== null) {
        const previous = this.inFlight;

        try {
          await previous;
        } catch {
          // A failed read cannot stand in for the post-write snapshot.
        }
      }
    }

    if (session.aborted || this.currentSession !== session) {
      throw abortError();
    }

    return this.inFlight === null ? this.startRead(session) : this.inFlight;
  }

  private executeWrites(session: AbortSignal, queries: readonly RciQuery[]): Promise<readonly unknown[]> {
    return new Promise((resolve, reject) => {
      if (session.aborted || this.currentSession !== session) {
        reject(abortError());

        return;
      }

      const subscription = new Subscription();
      let answered = false;
      const cancel = (): void => {
        subscription.unsubscribe();
        reject(abortError());
      };

      session.addEventListener('abort', cancel, {once: true});
      subscription.add(() => session.removeEventListener('abort', cancel));
      subscription.add(
        this.rci.execute<Record<string, unknown>, readonly RciQuery[]>(queries).subscribe({
          next: (value) => {
            answered = true;

            resolve(value);
            subscription.unsubscribe();
          },
          error: (error: unknown) => {
            reject(error instanceof Error ? error : new Error('Policy write failed.', {cause: error}));
            subscription.unsubscribe();
          },
          complete: () => {
            if (!answered) {
              reject(new Error('Policy write returned no result.'));
            }
          },
        }),
      );
    });
  }

  private bindSession(): AbortSignal {
    const signal = this.getSessionSignal();

    if (this.currentSession !== signal) {
      this.currentSession = signal;
      this.current = null;
      this.inFlight = null;
      this.readConfigKey = null;
      this.rereadAfterInFlight = false;
    }

    return signal;
  }

  private startRead(session: AbortSignal): Promise<PolicySnapshot> {
    const promise = this.runRead(session).finally(() => {
      if (this.inFlight === promise) {
        this.inFlight = null;
      }

      if (this.rereadAfterInFlight && this.subscribers > 0 && !session.aborted) {
        this.rereadAfterInFlight = false;

        this.refresh().catch(noop);
      }
    });

    promise.catch(noop);

    this.inFlight = promise;

    return promise;
  }

  private async runRead(session: AbortSignal): Promise<PolicySnapshot> {
    const result = await this.send(session);

    if (session.aborted || this.currentSession !== session) {
      throw abortError();
    }

    const configKey = this.lastObservedConfigKey ?? this.interfaces.configKey;
    const snapshot = parsePolicySnapshot(
      result,
      connectionsFrom(this.interfaces.replies),
      this.now(),
      configKey?.checksum ?? null,
    );

    this.readConfigKey = configKey;

    this.applyCoordinator.snapshotRefreshed();
    this.publish(snapshot);

    return snapshot;
  }

  private send(session: AbortSignal): Promise<readonly unknown[]> {
    return new Promise((resolve, reject) => {
      if (session.aborted) {
        reject(abortError());

        return;
      }

      const subscription = new Subscription();
      let answered = false;
      const cancel = (): void => {
        subscription.unsubscribe();
        reject(abortError());
      };

      session.addEventListener('abort', cancel, {once: true});
      subscription.add(() => session.removeEventListener('abort', cancel));
      subscription.add(
        this.rci.queue<Record<string, unknown>, readonly RciQuery[]>(POLICY_READ_QUERIES).subscribe({
          next: (value) => {
            if (!Array.isArray(value)) {
              reject(new PolicyReadError('show sc ip policy', 0));
              subscription.unsubscribe();

              return;
            }

            answered = true;

            resolve(value);
            subscription.unsubscribe();
          },
          error: () => {
            reject(new PolicyReadError('show sc ip policy', 0));
            subscription.unsubscribe();
          },
          complete: () => {
            if (!answered) {
              reject(new PolicyReadError('show sc ip policy', 0));
            }
          },
        }),
      );
    });
  }

  private publish(snapshot: PolicySnapshot): void {
    const frozen = deepFreeze(snapshot);

    this.current = frozen;

    this.changes.next(frozen);
  }

  private syncInterfaceSubscriptions(): void {
    const wanted = this.subscribers > 0;

    if (!wanted) {
      this.configKeySubscription?.unsubscribe();

      this.configKeySubscription = null;

      this.interfaceRepliesSubscription?.unsubscribe();

      this.interfaceRepliesSubscription = null;
      this.hasObservedConfigKey = false;
      this.lastObservedConfigKey = null;

      return;
    }

    this.configKeySubscription ??= this.interfaces.configKey$.subscribe((key) => this.onConfigKey(key));
    this.interfaceRepliesSubscription ??= this.interfaces.replies$.subscribe((replies) => {
      this.onInterfaceReplies(replies);
    });
  }

  private onConfigKey(key: InterfaceConfigKey): void {
    const first = !this.hasObservedConfigKey;
    const changed = !sameKey(this.lastObservedConfigKey, key);

    this.hasObservedConfigKey = true;
    this.lastObservedConfigKey = key;

    if (first) {
      if (this.current !== null && !sameKey(this.readConfigKey, key)) {
        this.requestRefresh();
      }

      return;
    }

    if (changed) {
      this.requestRefresh();
    }
  }

  private onInterfaceReplies(replies: InterfaceReplies): void {
    if (this.current === null) {
      return;
    }

    const connections = connectionsFrom(replies);
    const currentConnections = this.current.connections;
    const sameConnections = currentConnections === null
      ? connections === null
      : connections !== null && currentConnections.length === connections.length
        && currentConnections.every((connection, index) => connection === connections[index]);

    if (sameConnections) {
      return;
    }

    this.publish({
      ...this.current,
      connections,
    });
  }

  private requestRefresh(): void {
    if (this.inFlight !== null) {
      this.rereadAfterInFlight = true;

      return;
    }

    if (this.current === null) {
      return;
    }

    this.refresh().catch(noop);
  }
}

export function createPoliciesService(deps: PoliciesServiceDeps): PoliciesService {
  return new PoliciesService(deps);
}
