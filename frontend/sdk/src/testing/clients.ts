import {BehaviorSubject, type Observable, Subject, takeUntil} from 'rxjs';
import type {
  ClientAccessOption,
  ClientAccessOptionsInput,
  ClientApplyResult,
  ClientChange,
  ClientIssue,
  ClientPriorityLevel,
  ClientSettings,
  ClientSpeedLimitRange,
  ClientsReadError,
  ClientsSnapshot,
  ClientsState,
  PluginClients,
} from '../client-source.js';

const PRIORITIES: readonly ClientPriorityLevel[] = Object.freeze(
  [1, 2, 3, 4, 5, 6, 7].map((value) => Object.freeze({value, isDefault: value === 6})),
);
const SPEED_LIMIT_RANGE: ClientSpeedLimitRange = Object.freeze({minKbps: 64, maxKbps: 2500000});

export interface TestClientsOptions {
  /** The snapshot the source starts with. Omitted: nothing has been read yet. */
  readonly snapshot?: ClientsSnapshot;
  /** Answers `refresh()`. Omitted: resolves with the current snapshot, or rejects when none is set. */
  readonly refresh?: () => ClientsSnapshot | Promise<ClientsSnapshot>;
  /** Answers `wake(mac)`. Omitted: resolves. */
  readonly wake?: (mac: string) => void | Promise<void>;
  /** Answers `settings(mac)`. Omitted: it rejects, like the other undescribed test requests. */
  readonly settings?: (mac: string) => ClientSettings | Promise<ClientSettings>;
  /** Answers a non-empty `apply()`. Omitted: it rejects. */
  readonly apply?: (mac: string, changes: readonly ClientChange[]) => ClientApplyResult | Promise<ClientApplyResult>;
  /** Answers `validate()`. Omitted: no issues; the host's rules are not part of the fake. */
  readonly validate?: (
    mac: string,
    changes: readonly ClientChange[],
    settings: ClientSettings,
  ) => readonly ClientIssue[];
  /** Answers `accessOptions()`. Omitted: no choices; the host's choice order is not part of the fake. */
  readonly accessOptions?: (
    settings: ClientSettings,
    input?: ClientAccessOptionsInput,
  ) => readonly ClientAccessOption[];
}

export interface TestClientsState {
  /** New read error; omit to keep the current error. Pass `null` to clear it. */
  readonly error?: ClientsReadError | null;
  /** New refreshing flag; omit to keep the current value. */
  readonly refreshing?: boolean;
}

export interface TestClients {
  readonly source: PluginClients;
  /** The current snapshot. */
  readonly snapshot: ClientsSnapshot | null;
  /** Makes this the current snapshot, clears error and refreshing, and emits it on `snapshot$`; `null` clears it. */
  setSnapshot(snapshot: ClientsSnapshot | null): void;
  /** Changes the error and/or refreshing flag seen by `watch()` and emits the new state. */
  setState(state: TestClientsState): void;
  /** Options passed to every `refresh()` call, in order. */
  readonly refreshCalls: readonly ({readonly signal?: AbortSignal} | undefined)[];
  /** Calls passed to `wake()`, in order. */
  readonly wakeCalls: readonly {
    readonly mac: string;
    readonly options?: {readonly signal?: AbortSignal};
  }[];
  /** MACs passed to `settings()`, in order. */
  readonly settingsCalls: readonly string[];
  /** Calls passed to a non-empty `apply()`, in order. */
  readonly applyCalls: readonly {readonly mac: string; readonly changes: readonly ClientChange[]}[];
  /** Number of `save()` calls. */
  readonly saveCalls: number;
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
    return Promise.reject(
      error instanceof Error ? error : new Error('Client test operation failed.', {cause: error}),
    );
  }
}

/** @internal Used by `createTestPluginContext`. */
export function createTestClients(
  options: TestClientsOptions | undefined,
  signal: AbortSignal,
  ended: Observable<void>,
): TestClients {
  const snapshotSubject = new Subject<ClientsSnapshot>();
  const refreshCalls: ({readonly signal?: AbortSignal} | undefined)[] = [];
  const wakeCalls: {readonly mac: string; readonly options?: {readonly signal?: AbortSignal}}[] = [];
  const settingsCalls: string[] = [];
  const applyCalls: {readonly mac: string; readonly changes: readonly ClientChange[]}[] = [];
  let saveCalls = 0;
  let snapshot: ClientsSnapshot | null = options?.snapshot ?? null;
  let error: ClientsReadError | null = null;
  let refreshing = false;
  const state = new BehaviorSubject<ClientsState>({
    snapshot,
    error,
    refreshing,
  });
  const publishState = (): void => {
    state.next({snapshot, error, refreshing});
  };
  const source: PluginClients = Object.freeze({
    get snapshot(): ClientsSnapshot | null {
      return snapshot;
    },
    snapshot$: snapshotSubject.asObservable().pipe(takeUntil(ended)),
    watch: (): Observable<ClientsState> => state.asObservable().pipe(takeUntil(ended)),
    refresh: (refreshOptions?: {readonly signal?: AbortSignal}): Promise<ClientsSnapshot> => {
      refreshCalls.push(refreshOptions);

      const aborted = abortReason(signal, refreshOptions?.signal);

      if (aborted !== undefined) {
        return Promise.reject(aborted);
      }

      const answer = options?.refresh;

      if (answer !== undefined) {
        return answerPromise(answer);
      }

      return snapshot === null
        ? Promise.reject(new Error('test device.domain.clients has no snapshot; pass `snapshot` or call setSnapshot()'))
        : Promise.resolve(snapshot);
    },
    wake: (mac: string, wakeOptions?: {readonly signal?: AbortSignal}): Promise<void> => {
      wakeCalls.push({mac, ...(wakeOptions === undefined ? {} : {options: wakeOptions})});

      const aborted = abortReason(signal, wakeOptions?.signal);

      if (aborted !== undefined) {
        return Promise.reject(aborted);
      }

      const answer = options?.wake;

      if (answer !== undefined) {
        return answerPromise(() => answer(mac));
      }

      return Promise.resolve();
    },
    settings: (mac: string, settingsOptions?: {readonly signal?: AbortSignal}): Promise<ClientSettings> => {
      settingsCalls.push(mac);

      const aborted = abortReason(signal, settingsOptions?.signal);

      if (aborted !== undefined) {
        return Promise.reject(aborted);
      }

      const answer = options?.settings;

      return answer === undefined
        ? Promise.reject(new Error('test device.domain.clients.settings not configured'))
        : answerPromise(() => answer(mac));
    },
    validate: (mac: string, changes: readonly ClientChange[], settings: ClientSettings): readonly ClientIssue[] => {
      return options?.validate?.(mac, changes, settings) ?? [];
    },
    apply: (
      mac: string,
      changes: readonly ClientChange[],
      applyOptions?: {readonly signal?: AbortSignal},
    ): Promise<ClientApplyResult> => {
      const aborted = abortReason(signal, applyOptions?.signal);

      if (aborted !== undefined) {
        return Promise.reject(aborted);
      }

      if (changes.length === 0) {
        return Promise.resolve({kind: 'unchanged'});
      }

      applyCalls.push({mac, changes});

      const answer = options?.apply;

      return answer === undefined
        ? Promise.reject(new Error('test device.domain.clients.apply not configured'))
        : answerPromise(() => answer(mac, changes));
    },
    accessOptions: (
      settings: ClientSettings,
      input?: ClientAccessOptionsInput,
    ): readonly ClientAccessOption[] => options?.accessOptions?.(settings, input) ?? [],
    priorities: PRIORITIES,
    speedLimitRange: SPEED_LIMIT_RANGE,
    save: (saveOptions?: {readonly signal?: AbortSignal}): Promise<void> => {
      const aborted = abortReason(signal, saveOptions?.signal);

      if (aborted !== undefined) {
        return Promise.reject(aborted);
      }

      saveCalls += 1;

      return Promise.resolve();
    },
  });
  const fake: TestClients = {
    source,
    get snapshot(): ClientsSnapshot | null {
      return snapshot;
    },
    setSnapshot: (next): void => {
      snapshot = next;
      error = null;
      refreshing = false;

      publishState();

      if (next !== null) {
        snapshotSubject.next(next);
      }
    },
    setState: (next): void => {
      if (next.error !== undefined) {
        error = next.error;
      }

      if (next.refreshing !== undefined) {
        refreshing = next.refreshing;
      }

      publishState();
    },
    refreshCalls,
    wakeCalls,
    settingsCalls,
    applyCalls,
    get saveCalls(): number {
      return saveCalls;
    },
  };

  return fake;
}
