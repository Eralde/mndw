import {Observable, Subject} from 'rxjs';
import {abortError, withSignal} from './policies/policies-utils.js';

const MIN_INTERVAL_MS = 3_000;
const MAX_INTERVAL_MS = 5 * 60_000;
const DEFAULT_INTERVAL_MS = 10_000;
const noop = (): void => undefined;

export interface SharedPollingDeps<Value, State> {
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly getSessionSignal: () => AbortSignal;
  readonly now: () => number;
  readonly read: (session: AbortSignal) => Promise<Value>;
  readonly state: () => State;
  readonly onSessionReset: () => void;
  readonly onReadStart: () => void;
  readonly onReadSuccess: (value: Value) => void;
  readonly onReadError: (error: unknown) => Error;
  readonly onReadFinish: () => void;
}

function intervalOf(value: number | undefined): number {
  const interval = value === undefined || !Number.isFinite(value) ? DEFAULT_INTERVAL_MS : value;

  return Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, interval));
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Session-bound polling shared by host domain services. */
export class SharedPollingService<Value, State> {
  private readonly document: SharedPollingDeps<Value, State>['document'];
  private readonly getSessionSignal: SharedPollingDeps<Value, State>['getSessionSignal'];
  private readonly now: SharedPollingDeps<Value, State>['now'];
  private readonly read: SharedPollingDeps<Value, State>['read'];
  private readonly state: SharedPollingDeps<Value, State>['state'];
  private readonly onSessionReset: SharedPollingDeps<Value, State>['onSessionReset'];
  private readonly onReadStart: SharedPollingDeps<Value, State>['onReadStart'];
  private readonly onReadSuccess: SharedPollingDeps<Value, State>['onReadSuccess'];
  private readonly onReadError: SharedPollingDeps<Value, State>['onReadError'];
  private readonly onReadFinish: SharedPollingDeps<Value, State>['onReadFinish'];
  private readonly states = new Subject<State>();
  private readonly watchers = new Map<number, number>();
  private readonly visibilityListener = (): void => this.onVisibilityChange();

  private currentSession: AbortSignal | null = null;
  private inFlight: Promise<Value> | null = null;
  private lastReadAt: number | null = null;
  private nextWatcherId = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private listeningForVisibility = false;

  public readonly states$: Observable<State> = this.states.asObservable();

  constructor(deps: SharedPollingDeps<Value, State>) {
    this.document = deps.document ?? (typeof document === 'undefined' ? undefined : document);
    this.getSessionSignal = deps.getSessionSignal;
    this.now = deps.now;
    this.read = deps.read;
    this.state = deps.state;
    this.onSessionReset = deps.onSessionReset;
    this.onReadStart = deps.onReadStart;
    this.onReadSuccess = deps.onReadSuccess;
    this.onReadError = deps.onReadError;
    this.onReadFinish = deps.onReadFinish;
  }

  public get paceMs(): number {
    return this.watchers.size === 0 ? DEFAULT_INTERVAL_MS : Math.min(...this.watchers.values());
  }

  public get hasWatchers(): boolean {
    return this.watchers.size > 0;
  }

  /** Sends the current state to the watchers, for a change that did not come from a read. */
  public publish(): void {
    this.publishState();
  }

  public bindSession(): AbortSignal {
    const signal = this.getSessionSignal();

    if (this.currentSession === signal) {
      return signal;
    }

    this.currentSession = signal;

    this.resetSession();
    signal.addEventListener('abort', () => this.endSession(signal), {once: true});
    this.publishState();
    this.syncPoller();

    return signal;
  }

  public isCurrentSession(session: AbortSignal): boolean {
    return this.currentSession === session && !session.aborted;
  }

  public refresh(options: {readonly signal?: AbortSignal} = {}): Promise<Value> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    const session = this.bindSession();
    const read = this.inFlight ?? this.startRead(session);

    return withSignal(read, options.signal);
  }

  /** Waits for the read in flight at call time, then starts or joins a later read. */
  public async refreshAnew(signal: AbortSignal): Promise<Value> {
    const inFlight = this.inFlight;

    if (inFlight !== null) {
      await withSignal(inFlight, signal).catch(noop);
    }

    if (signal.aborted) {
      throw abortError();
    }

    return this.refresh({signal});
  }

  public watch(options: {readonly intervalMs?: number} = {}): Observable<State> {
    const intervalMs = intervalOf(options.intervalMs);

    return new Observable<State>((subscriber) => {
      this.bindSession();

      const first = this.watchers.size === 0;
      const id = this.nextWatcherId;

      this.nextWatcherId += 1;

      this.watchers.set(id, intervalMs);

      const inner = this.states.subscribe(subscriber);

      subscriber.next(this.state());

      if (first && this.isVisible()) {
        this.refresh().catch(noop);
      }

      this.syncPoller();

      return () => {
        inner.unsubscribe();

        this.watchers.delete(id);
        this.syncPoller();
      };
    });
  }

  private resetSession(): void {
    this.onSessionReset();

    this.inFlight = null;
    this.lastReadAt = this.now();
  }

  private endSession(session: AbortSignal): void {
    if (this.currentSession !== session) {
      return;
    }

    this.currentSession = null;

    this.resetSession();
    this.publishState();
    this.syncPoller();
  }

  private startRead(session: AbortSignal): Promise<Value> {
    this.lastReadAt = this.now();

    this.onReadStart();

    const read = Promise.resolve().then(() => this.read(session));
    const pending = read.then(
      (value) => {
        if (this.isCurrentSession(session)) {
          this.onReadSuccess(value);
        }

        return value;
      },
      (error: unknown) => {
        if (this.isCurrentSession(session) && !isAbortError(error)) {
          throw this.onReadError(error);
        }

        throw error;
      },
    ).finally(() => {
      if (this.inFlight === pending) {
        this.inFlight = null;

        this.onReadFinish();
        this.publishState();
        this.syncPoller();
      }
    });

    pending.catch(noop);

    this.inFlight = pending;

    this.publishState();
    this.syncPoller();

    return pending;
  }

  private publishState(): void {
    if (this.watchers.size > 0) {
      this.states.next(this.state());
    }
  }

  private isVisible(): boolean {
    return this.document?.visibilityState !== 'hidden';
  }

  private onVisibilityChange(): void {
    if (!this.isVisible()) {
      this.clearPollTimer();

      return;
    }

    if (this.watchers.size > 0) {
      this.refresh().catch(noop);
      this.syncPoller();
    }
  }

  private syncPoller(): void {
    if (this.watchers.size === 0) {
      this.clearPollTimer();

      if (this.listeningForVisibility) {
        this.document?.removeEventListener('visibilitychange', this.visibilityListener);

        this.listeningForVisibility = false;
      }

      return;
    }

    if (!this.listeningForVisibility) {
      this.document?.addEventListener('visibilitychange', this.visibilityListener);

      this.listeningForVisibility = true;
    }

    if (!this.isVisible()) {
      this.clearPollTimer();

      return;
    }

    this.schedulePoll();
  }

  private schedulePoll(): void {
    this.clearPollTimer();

    if (this.inFlight !== null) {
      return;
    }

    const fastest = this.paceMs;
    const now = this.now();
    const due = this.lastReadAt === null ? now : this.lastReadAt + fastest;

    if (due <= now) {
      this.poll();

      return;
    }

    this.pollTimer = setTimeout(() => this.poll(), Math.min(due - now, fastest));
  }

  private poll(): void {
    this.pollTimer = null;

    if (this.watchers.size === 0 || !this.isVisible()) {
      return;
    }

    this.refresh().catch(noop);
    this.syncPoller();
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);

      this.pollTimer = null;
    }
  }
}
