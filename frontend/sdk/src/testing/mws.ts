import {BehaviorSubject, type Observable, Subject, takeUntil} from 'rxjs';
import {MwsReadError, type MwsSnapshot, type MwsState, type MwsSupport, type PluginMws} from '../mws-source.js';

export interface TestMwsOptions {
  /** The support state the source starts with. Defaults to `controller` with a non-null snapshot, otherwise `unknown`. */
  readonly support?: MwsSupport;
  /** The snapshot the source starts with. Omitted: nothing has been read yet. */
  readonly snapshot?: MwsSnapshot | null;
  /** Answers `refresh()`. `not-controller` support resolves `null` regardless; otherwise omitted uses current snapshot or rejects when none is set. */
  readonly refresh?: () => MwsSnapshot | null | Promise<MwsSnapshot | null>;
}

export interface TestMwsState {
  /** New support answer; omit to keep the current value. */
  readonly support?: MwsSupport;
  /** New read error; omit to keep the current error. Pass `null` to clear it. */
  readonly error?: MwsReadError | null;
  /** New refreshing flag; omit to keep the current value. */
  readonly refreshing?: boolean;
}

export interface TestMws {
  readonly source: PluginMws;
  readonly support: MwsSupport;
  readonly snapshot: MwsSnapshot | null;
  /** Changes supplied state fields and publishes to `watch()`; does not change `snapshot` or emit on `snapshot$`. */
  setState(state: TestMwsState): void;
  /** Makes this the current snapshot, clears the error and refreshing flag, and emits it when non-null. */
  setSnapshot(snapshot: MwsSnapshot | null): void;
  /** Options passed to every `refresh()` call, in order. */
  readonly refreshCalls: readonly ({readonly signal?: AbortSignal} | undefined)[];
  /** Options passed to every `watch()` call, in order. */
  readonly watchCalls: readonly ({readonly intervalMs?: number} | undefined)[];
}

function abortReason(...signals: readonly (AbortSignal | undefined)[]): Error | undefined {
  const aborted = signals.find((signal) => signal?.aborted === true);

  if (aborted === undefined) {
    return undefined;
  }

  return aborted.reason instanceof Error
    ? aborted.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

function answerPromise<T>(answer: () => T | Promise<T>): Promise<T> {
  try {
    return Promise.resolve(answer());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error('MWS test operation failed.', {cause: error}));
  }
}

function createMwsSource(
  options: TestMwsOptions | undefined,
  signal: AbortSignal,
  ended: Observable<void>,
  state: BehaviorSubject<MwsState>,
  snapshots: Subject<MwsSnapshot>,
  refreshCalls: ({readonly signal?: AbortSignal} | undefined)[],
  watchCalls: ({readonly intervalMs?: number} | undefined)[],
  getSupport: () => MwsSupport,
  getSnapshot: () => MwsSnapshot | null,
  setSnapshot: (snapshot: MwsSnapshot | null) => void,
): PluginMws {
  return Object.freeze({
    get support(): MwsSupport {
      return getSupport();
    },
    get snapshot(): MwsSnapshot | null {
      return getSnapshot();
    },
    snapshot$: snapshots.asObservable().pipe(takeUntil(ended)),
    watch: (watchOptions?: {readonly intervalMs?: number}): Observable<MwsState> => {
      watchCalls.push(watchOptions);

      return state.asObservable().pipe(takeUntil(ended));
    },
    refresh: (refreshOptions?: {readonly signal?: AbortSignal}): Promise<MwsSnapshot | null> => {
      refreshCalls.push(refreshOptions);

      const aborted = abortReason(signal, refreshOptions?.signal);

      if (aborted !== undefined) {
        return Promise.reject(aborted);
      }

      if (getSupport().kind === 'not-controller') {
        return Promise.resolve(null);
      }

      const answer = options?.refresh;

      if (answer !== undefined) {
        return answerPromise(answer).then((next) => {
          setSnapshot(next);

          return next;
        });
      }

      const current = getSnapshot();

      return current === null
        ? Promise.reject(new Error('test device.domain.mws has no snapshot; pass `snapshot` or call setSnapshot()'))
        : Promise.resolve(current);
    },
  });
}

/** @internal Used by `createTestPluginContext`. */
export function createTestMws(
  options: TestMwsOptions | undefined,
  signal: AbortSignal,
  ended: Observable<void>,
): TestMws {
  const snapshotSubject = new Subject<MwsSnapshot>();
  const refreshCalls: ({readonly signal?: AbortSignal} | undefined)[] = [];
  let snapshot = options?.snapshot ?? null;
  let support: MwsSupport = options?.support ?? (snapshot === null ? {kind: 'unknown'} : {kind: 'controller'});
  let error: MwsReadError | null = null;
  let refreshing = false;
  const state = new BehaviorSubject<MwsState>({support, snapshot, error, refreshing});
  const watchCalls: ({readonly intervalMs?: number} | undefined)[] = [];
  const publishState = (): void => {
    state.next({support, snapshot, error, refreshing});
  };
  const setSnapshot = (next: MwsSnapshot | null): void => {
    snapshot = next;
    error = null;
    refreshing = false;

    publishState();

    if (next !== null) {
      snapshotSubject.next(next);
    }
  };
  const source = createMwsSource(
    options,
    signal,
    ended,
    state,
    snapshotSubject,
    refreshCalls,
    watchCalls,
    () => support,
    () => snapshot,
    setSnapshot,
  );
  const fake: TestMws = {
    source,
    get support(): MwsSupport {
      return support;
    },
    get snapshot(): MwsSnapshot | null {
      return snapshot;
    },
    setState: (next): void => {
      if (next.error !== undefined) {
        error = next.error;
      }

      if (next.support !== undefined) {
        support = next.support;
      }

      if (next.refreshing !== undefined) {
        refreshing = next.refreshing;
      }

      publishState();
    },
    setSnapshot,
    refreshCalls,
    watchCalls,
  };

  return fake;
}
