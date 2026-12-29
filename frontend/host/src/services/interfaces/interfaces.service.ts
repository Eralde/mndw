import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {
  type DeviceInfoData,
  type InterfaceApplyOptions,
  type InterfaceApplyResult,
  type InterfaceRefreshOptions,
  type InterfaceReplies,
  InterfaceWriteError,
  type InterfaceWriteFailure,
} from '@mndw/sdk';
import {EMPTY, Observable, Subject, Subscription, catchError, exhaustMap, map, timer} from 'rxjs';
import {deepFreeze} from '../../runtime/device-info-context.js';
import {appState, getAuthRunSignal} from '../../state/app.svelte.js';
import {
  LAST_CHANGE_QUERY,
  LIVE_SNAPSHOT_QUERIES,
  SAVE_CONFIGURATION_QUERY,
  SYSTEM_MODE_QUERY,
  type SnapshotKey,
  type SnapshotQueryItem,
  configSnapshotQueries,
  configSnapshotQueriesFor,
  isDslDevice,
  isRouterMode,
} from './interfaces-queries.js';

export const LAST_CHANGE_POLL_MS = 5_000;

type Reply = Record<string, unknown>;
type SlotName = SnapshotKey | 'mode' | 'lastChange';
type SlotReplies = Partial<Record<SlotName, Reply | undefined>>;

interface Slot {
  readonly name: SlotName;
  readonly query: RciQuery;
}

/** What `show last-change` says about the saved configuration. */
export interface InterfaceConfigKey {
  readonly checksum: string;
  readonly date: string;
}

interface ParsedLastChange {
  readonly key: InterfaceConfigKey | null;
  /** The reply carried an error status. A read treats it as "no checksum"; the poller treats it as a failed poll. */
  readonly failed: boolean;
}

interface LivePart {
  readonly show: Reply;
  readonly readAt: number;
}

interface ConfigPart {
  readonly sc: Reply;
  readonly ipoe: Reply;
  readonly ipvc: Reply | null;
  readonly mode: string;
  readonly configReadAt: number;
  /** The key read in the same task; null when the device has no checksum. */
  readonly key: InterfaceConfigKey | null;
}

interface Session {
  readonly signal: AbortSignal;
  /** Stop the reads of this session: unsubscribe from the queue and reject the waiting callers. */
  readonly cancelers: Set<() => void>;
}

interface InFlight {
  full: Promise<InterfaceReplies> | null;
  live: Promise<InterfaceReplies> | null;
  config: Promise<ConfigPart> | null;
}

export interface InterfacesServiceDeps {
  readonly rci: RciManager;
  readonly getDeviceInfo?: () => Pick<DeviceInfoData, 'components'> | null | undefined;
  readonly getSessionSignal?: () => AbortSignal;
  readonly now?: () => number;
  readonly lastChangePollMs?: number;
}

/** A read the device answered with an error, or without a reply the replies need. */
export class InterfaceReadError extends Error {
  public readonly path: string;

  constructor(path: string, detail: string) {
    super(`Interface read failed: ${path}: ${detail}`);

    this.name = 'InterfaceReadError';
    this.path = path;
  }
}

const noop = (): void => undefined;

function abortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

function isRecord(value: unknown): value is Reply {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameKey(left: InterfaceConfigKey, right: InterfaceConfigKey | null): boolean {
  return right !== null && left.checksum === right.checksum && left.date === right.date;
}

function parseLastChange(reply: Reply | undefined): ParsedLastChange {
  if (reply === undefined) {
    return {key: null, failed: false};
  }

  if (Object.keys(RciResponseHelper.getErrors(reply)).length > 0) {
    return {key: null, failed: true};
  }

  const {checksum, date} = reply;

  if (typeof checksum !== 'string' || checksum === '') {
    return {key: null, failed: false};
  }

  return {key: Object.freeze({checksum, date: typeof date === 'string' ? date : ''}), failed: false};
}

// Core hands every caller of a merged query the same reply object, and a plugin may have asked for it too: the host
// keeps its own copy, so freezing it never freezes a plugin's reply.
function snapshotOf(path: string, reply: Reply | undefined): Reply {
  if (!isRecord(reply)) {
    throw new InterfaceReadError(path, 'no reply');
  }

  const errors = RciResponseHelper.getErrors(reply);
  const [firstPath] = Object.keys(errors);

  if (firstPath !== undefined) {
    throw new InterfaceReadError(path, errors[firstPath]?.message ?? 'the device reported an error');
  }

  return structuredClone(reply);
}

function modeOf(reply: Reply | undefined): string {
  const snapshot = snapshotOf(SYSTEM_MODE_QUERY.path, reply);
  const {active} = snapshot;

  if (typeof active !== 'string') {
    throw new InterfaceReadError(SYSTEM_MODE_QUERY.path, 'no active mode');
  }

  return active;
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortError());

    if (signal.aborted) {
      onAbort();

      return;
    }

    signal.addEventListener('abort', onAbort, {once: true});
    promise
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function slotsOf(items: readonly SnapshotQueryItem[]): Slot[] {
  return items.map(({key, path, data}) => ({name: key, query: data === undefined ? {path} : {path, data}}));
}

function pathOf(items: readonly SnapshotQueryItem[], key: SnapshotKey): string {
  return items.find((item) => item.key === key)?.path ?? key;
}

function writeFailures(
  requests: readonly RciQuery[],
  results: ReadonlyArray<Reply | undefined>,
): InterfaceWriteFailure[] {
  const failures: InterfaceWriteFailure[] = [];

  requests.forEach((query, index) => {
    const reply = results[index];
    const errors = isRecord(reply) ? RciResponseHelper.getErrors(reply) : {};

    if (Object.keys(errors).length > 0) {
      failures.push({query, errors});
    }
  });

  return failures;
}

export class InterfacesService {
  private readonly rci: RciManager;
  private readonly getDeviceInfo: () => Pick<DeviceInfoData, 'components'> | null | undefined;
  private readonly getSessionSignal: () => AbortSignal;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly changes = new Subject<InterfaceReplies>();
  private readonly configKeys = new Subject<InterfaceConfigKey>();
  private readonly inFlight: InFlight = {full: null, live: null, config: null};

  private session: Session | null = null;
  private current: InterfaceReplies | null = null;
  /** The key read with the cached configuration. Separate from `current`: equal content keeps the visible object. */
  private cacheKey: InterfaceConfigKey | null = null;
  private lastEmittedKey: InterfaceConfigKey | null = null;
  private stale = false;
  private cacheOff = false;
  private lastChangeAt: number | null = null;
  private subscribers = 0;
  private configKeySubscribers = 0;
  private pollSubscription: Subscription | null = null;
  /** The device mode of this session, read once before the first batch that depends on it. */
  private modeRead: Promise<string> | null = null;

  /** Emits the current set to a new subscriber, then every newer one. The poller runs while anyone subscribes. */
  public readonly replies$: Observable<InterfaceReplies>;
  /** Emits the current checksum/date key and each new key without changing the visible interface replies. */
  public readonly configKey$: Observable<InterfaceConfigKey>;

  constructor(deps: InterfacesServiceDeps) {
    this.rci = deps.rci;
    this.getDeviceInfo = deps.getDeviceInfo ?? (() => appState.deviceInfo);
    this.getSessionSignal = deps.getSessionSignal ?? getAuthRunSignal;
    this.now = deps.now ?? Date.now;
    this.pollMs = deps.lastChangePollMs ?? LAST_CHANGE_POLL_MS;
    this.configKey$ = new Observable<InterfaceConfigKey>((subscriber) => {
      this.bindSession();

      this.configKeySubscribers += 1;

      const currentKey = this.lastEmittedKey ?? this.cacheKey;
      const inner = this.configKeys.subscribe(subscriber);

      if (currentKey !== null) {
        subscriber.next(currentKey);
      }

      this.syncPoller();

      return () => {
        inner.unsubscribe();

        this.configKeySubscribers -= 1;

        if (this.subscribers + this.configKeySubscribers === 0) {
          this.stale = true;
        }

        this.syncPoller();
      };
    });
    this.replies$ = new Observable<InterfaceReplies>((subscriber) => {
      this.bindSession();

      this.subscribers += 1;

      if (this.current !== null) {
        subscriber.next(this.current);
      }

      const inner = this.changes.subscribe(subscriber);

      this.syncPoller();

      return () => {
        inner.unsubscribe();

        this.subscribers -= 1;

        if (this.subscribers + this.configKeySubscribers === 0) {
          this.stale = true;
        }

        this.syncPoller();
      };
    });
  }

  /** The object `replies$` emitted last, or null before the first read. */
  public get replies(): InterfaceReplies | null {
    return this.current;
  }

  /** The saved-configuration checksum/date key last read by this cache, or null without a usable checksum. */
  public get configKey(): InterfaceConfigKey | null {
    return this.cacheKey;
  }

  public refresh(options: InterfaceRefreshOptions = {}): Promise<InterfaceReplies> {
    const {maxAgeMs = 0, signal} = options;

    if (signal?.aborted) {
      return Promise.reject(abortError());
    }

    const current = this.current;

    if (current !== null && !this.stale && this.now() - current.readAt < maxAgeMs) {
      return Promise.resolve(current);
    }

    const session = this.bindSession();
    let read: Promise<InterfaceReplies>;

    if (this.inFlight.full !== null) {
      read = this.inFlight.full;
    } else if (current === null || this.stale || this.cacheOff) {
      read = this.fullRead(session);
    } else {
      read = this.inFlight.live ?? this.startLive(session);
    }

    return withSignal(read, signal);
  }

  public apply(queries: readonly RciQuery[], options: InterfaceApplyOptions = {}): Promise<InterfaceApplyResult> {
    const {signal} = options;

    if (signal?.aborted) {
      return Promise.reject(abortError());
    }

    // `execute()` merges identical queries at the first position, so a leading save of the caller would run before the
    // writes; the one save is added last below.
    const writes = queries.filter((query) => query.path !== SAVE_CONFIGURATION_QUERY.path);

    if (writes.length === 0) {
      return Promise.resolve({kind: 'unchanged', replies: this.current});
    }

    const run = this.runApply(this.bindSession(), writes);

    run.catch(noop);

    return withSignal(run, signal);
  }

  // The session is the auth run: logout, a lost session and a login to another device all abort its signal.
  private bindSession(): Session {
    const signal = this.getSessionSignal();

    if (this.session?.signal === signal) {
      return this.session;
    }

    const session: Session = {signal, cancelers: new Set()};

    this.session = session;

    signal.addEventListener('abort', () => this.endSession(session), {once: true});
    this.syncPoller();

    return session;
  }

  private endSession(session: Session): void {
    for (const cancel of [...session.cancelers]) {
      cancel();
    }

    if (this.session !== session) {
      return;
    }

    this.session = null;
    this.current = null;
    this.cacheKey = null;
    this.lastEmittedKey = null;
    this.stale = false;
    this.cacheOff = false;
    this.lastChangeAt = null;
    this.modeRead = null;
    this.inFlight.full = null;
    this.inFlight.live = null;
    this.inFlight.config = null;

    this.syncPoller();
  }

  private assertAlive(session: Session): void {
    if (this.session !== session || session.signal.aborted) {
      throw abortError();
    }
  }

  private markStale(session: Session): void {
    if (this.session === session) {
      this.stale = true;
    }
  }

  private markCacheOff(): void {
    this.cacheOff = true;
    this.cacheKey = null;

    this.syncPoller();
  }

  private isDsl(): boolean {
    return isDslDevice(this.getDeviceInfo()?.components ?? []);
  }

  // The host subscribes itself: a caller that gives up must not make core drop a task still waiting for its batch (or
  // abort a request halfway), and a caller must not stop a re-send after a preemption. Only the end of the session
  // cancels it.
  private run<T>(session: Session, source: Observable<T>): Promise<{value: T; at: number}> {
    return new Promise((resolve, reject) => {
      if (session.signal.aborted) {
        reject(abortError());

        return;
      }

      const subscription = new Subscription();
      const cancel = (): void => {
        subscription.unsubscribe();
        reject(abortError());
      };

      session.cancelers.add(cancel);
      subscription.add(() => session.cancelers.delete(cancel));
      subscription.add(
        source.subscribe({
          next: (value) => {
            resolve({value, at: this.now()});
            subscription.unsubscribe();
          },
          error: (error: unknown) => {
            reject(error instanceof Error ? error : new Error(String(error)));
            subscription.unsubscribe();
          },
        }),
      );
    });
  }

  // One task, so every reply of a read comes from one request.
  private async send(session: Session, slots: readonly Slot[]): Promise<{at: number; replies: SlotReplies}> {
    const {value: results, at} = await this.run(
      session,
      this.rci.queue<Reply, readonly RciQuery[]>(slots.map(({query}) => query)),
    );
    const replies: SlotReplies = {};

    slots.forEach(({name}, index) => {
      replies[name] = results[index];
    });

    return {at, replies};
  }

  // The mode decides which queries a configuration read sends, so it comes first. It is read once per session: a mode
  // switch restarts the device's web session, and the next login is a new session. A failed read is not kept.
  private modeFor(session: Session): Promise<string> {
    if (this.modeRead !== null) {
      return this.modeRead;
    }

    const promise: Promise<string> = this.send(session, [{name: 'mode', query: SYSTEM_MODE_QUERY}])
      .then(({replies}) => {
        this.assertAlive(session);

        return modeOf(replies.mode);
      })
      .catch((error: unknown) => {
        if (this.modeRead === promise) {
          this.modeRead = null;
        }

        throw error;
      });

    promise.catch(noop);

    this.modeRead = promise;

    return promise;
  }

  // A read that fails may fail because the mode changed under the session (the device refuses what the old mode asked
  // for): the next read asks again.
  private forgetMode(session: Session): void {
    if (this.session === session) {
      this.modeRead = null;
    }
  }

  private livePart(replies: SlotReplies, at: number): LivePart {
    return {show: snapshotOf(pathOf(LIVE_SNAPSHOT_QUERIES, 'show'), replies.show), readAt: at};
  }

  // Outside router mode the device has no IPoE or IPVC interfaces and refuses to list them: no request was sent, and
  // the empty sets stand for "none".
  private configPart(replies: SlotReplies, at: number, dsl: boolean, mode: string): ConfigPart {
    const items = configSnapshotQueries(dsl);
    const router = isRouterMode(mode);

    return {
      sc: snapshotOf(pathOf(items, 'sc'), replies.sc),
      ipoe: router ? snapshotOf(pathOf(items, 'ipoe'), replies.ipoe) : {},
      ipvc: !dsl ? null : router ? snapshotOf(pathOf(items, 'ipvc'), replies.ipvc) : {},
      mode,
      configReadAt: at,
      key: parseLastChange(replies.lastChange).key,
    };
  }

  private fullRead(session: Session): Promise<InterfaceReplies> {
    return this.inFlight.full ?? this.startFull(session);
  }

  private startFull(session: Session): Promise<InterfaceReplies> {
    const promise: Promise<InterfaceReplies> = this.runFull(session)
      .catch((error: unknown) => {
        this.forgetMode(session);

        throw error;
      })
      .finally(() => {
        if (this.inFlight.full === promise) {
          this.inFlight.full = null;
        }
      });

    promise.catch(noop);

    this.inFlight.full = promise;

    return promise;
  }

  private async runFull(session: Session): Promise<InterfaceReplies> {
    const dsl = this.isDsl();
    const mode = await this.modeFor(session);
    const slots = [
      ...slotsOf(LIVE_SNAPSHOT_QUERIES),
      ...slotsOf(configSnapshotQueriesFor(dsl, mode)),
      {name: 'lastChange', query: LAST_CHANGE_QUERY},
    ] satisfies Slot[];
    const {at, replies} = await this.send(session, slots);
    const live = this.livePart(replies, at);
    const config = this.configPart(replies, at, dsl, mode);

    this.assertAlive(session);

    this.lastChangeAt = at;

    if (config.key === null) {
      this.markCacheOff();
    } else if (!this.cacheOff) {
      this.cacheKey = config.key;

      this.emitConfigKey(config.key);
    }

    this.stale = false;

    return this.publish({
      show: live.show,
      sc: config.sc,
      ipoe: config.ipoe,
      ipvc: config.ipvc,
      mode: config.mode,
      readAt: live.readAt,
      configReadAt: config.configReadAt,
      configChecksum: config.key?.checksum ?? null,
    });
  }

  // The save is explicit and last, not the queue's `saveConfiguration` option: with that option a failed save would pass
  // as a success. `execute()` sends outside both queues, so nothing preempts the write and sends it twice.
  private async runApply(session: Session, writes: readonly RciQuery[]): Promise<InterfaceApplyResult> {
    const requests = [...writes, SAVE_CONFIGURATION_QUERY];

    let results: Array<Reply | undefined>;

    try {
      ({value: results} = await this.run(session, this.rci.execute<Reply, readonly RciQuery[]>(requests)));
    } catch (error) {
      // The outcome is unknown: the next read must not trust the cache.
      this.markStale(session);

      throw error;
    }

    const failures = writeFailures(requests, results);
    // A new full read that starts now, never one that was already running: that one may carry the old values. The
    // device may have changed even when some replies failed, so it runs in every case.
    const reread = await this.rereadAfterWrite(session);

    if (failures.length > 0) {
      throw new InterfaceWriteError(failures, reread.ok ? reread.replies : this.current);
    }

    // The write went through: rejecting here would make the plugin report "not saved", and a retry of an interlayer
    // creation would make a second interface.
    return reread.ok
      ? {kind: 'written', replies: reread.replies}
      : {kind: 'written-not-reread', replies: this.current, error: reread.error};
  }

  private async rereadAfterWrite(
    session: Session,
  ): Promise<{ok: true; replies: InterfaceReplies} | {ok: false; error: unknown}> {
    try {
      this.assertAlive(session);

      return {ok: true, replies: await this.startFull(session)};
    } catch (error) {
      this.markStale(session);

      return {ok: false, error};
    }
  }

  private startLive(session: Session): Promise<InterfaceReplies> {
    const promise: Promise<InterfaceReplies> = this.runLive(session).finally(() => {
      if (this.inFlight.live === promise) {
        this.inFlight.live = null;
      }
    });

    promise.catch(noop);

    this.inFlight.live = promise;

    return promise;
  }

  private async runLive(session: Session): Promise<InterfaceReplies> {
    const slots = [
      ...slotsOf(LIVE_SNAPSHOT_QUERIES),
      {name: 'lastChange', query: LAST_CHANGE_QUERY},
    ] satisfies Slot[];
    const {at, replies} = await this.send(session, slots);
    const live = this.livePart(replies, at);
    const {key} = parseLastChange(replies.lastChange);

    this.assertAlive(session);

    this.lastChangeAt = at;

    if (key === null) {
      this.markCacheOff();

      return this.fullRead(session);
    }

    if (sameKey(key, this.cacheKey)) {
      return this.commit(session, live, null);
    }

    this.emitConfigKey(key);

    if (this.inFlight.full !== null) {
      return this.inFlight.full;
    }

    // One answer for the caller: the new live part is published together with the new configuration.
    return this.commit(session, live, await this.configRead(session));
  }

  private configRead(session: Session): Promise<ConfigPart> {
    return this.inFlight.config ?? this.startConfig(session);
  }

  private startConfig(session: Session): Promise<ConfigPart> {
    const promise: Promise<ConfigPart> = this.runConfig(session)
      .catch((error: unknown) => {
        this.markStale(session);
        this.forgetMode(session);

        throw error;
      })
      .finally(() => {
        if (this.inFlight.config === promise) {
          this.inFlight.config = null;
        }
      });

    promise.catch(noop);

    this.inFlight.config = promise;

    return promise;
  }

  private async runConfig(session: Session): Promise<ConfigPart> {
    const dsl = this.isDsl();
    const mode = await this.modeFor(session);
    const slots = [
      ...slotsOf(configSnapshotQueriesFor(dsl, mode)),
      {name: 'lastChange', query: LAST_CHANGE_QUERY},
    ] satisfies Slot[];
    const {at, replies} = await this.send(session, slots);
    const config = this.configPart(replies, at, dsl, mode);

    this.assertAlive(session);

    this.lastChangeAt = at;

    return config;
  }

  // Puts a live part, a configuration, or both on top of the visible set. A configuration with the same content as the
  // visible one only moves the internal key: subscribers and `replies` see nothing new.
  private commit(session: Session, live: LivePart | null, config: ConfigPart | null): InterfaceReplies {
    this.assertAlive(session);

    const previous = this.current;

    if (previous === null) {
      throw abortError();
    }

    if (config !== null) {
      if (config.key === null) {
        this.markCacheOff();
      } else if (!this.cacheOff) {
        this.cacheKey = config.key;

        this.emitConfigKey(config.key);
      }
    }

    const configChanged = config !== null && JSON.stringify([config.sc, config.ipoe, config.ipvc, config.mode])
        !== JSON.stringify([previous.sc, previous.ipoe, previous.ipvc, previous.mode]);

    if (live === null && !configChanged) {
      return previous;
    }

    return this.publish({
      ...previous,
      ...(live ?? {}),
      ...(configChanged
        ? {
          sc: config.sc,
          ipoe: config.ipoe,
          ipvc: config.ipvc,
          mode: config.mode,
          configReadAt: config.configReadAt,
          configChecksum: config.key?.checksum ?? null,
        }
        : {}),
    });
  }

  // The visible set only ever changes here, so `replies` is always the object `replies$` emitted last.
  private publish(next: InterfaceReplies): InterfaceReplies {
    const frozen = deepFreeze(next);

    this.current = frozen;

    this.changes.next(frozen);

    return frozen;
  }

  private emitConfigKey(key: InterfaceConfigKey): void {
    if (sameKey(key, this.lastEmittedKey)) {
      return;
    }

    this.lastEmittedKey = key;

    this.configKeys.next(key);
  }

  private syncPoller(): void {
    const wanted = this.subscribers + this.configKeySubscribers > 0 && this.session !== null && !this.cacheOff;

    if (wanted && this.pollSubscription === null) {
      this.pollSubscription = timer(0, this.pollMs)
        .pipe(exhaustMap(() => this.pollOnce()))
        .subscribe();
    } else if (!wanted && this.pollSubscription !== null) {
      this.pollSubscription.unsubscribe();

      this.pollSubscription = null;
    }
  }

  // Only a read that carried the key (not a poll reply) moves `lastChangeAt`: a poll reply lands some time after its
  // tick, so counting it would make the next tick look recent and skip every second poll.
  // `execute()` sends at once and outside the queues: no widget batch makes it wait, and no preemption sends it twice.
  private pollOnce(): Observable<void> {
    const session = this.session;
    const recent = this.lastChangeAt !== null && this.now() - this.lastChangeAt < this.pollMs;

    if (
      session === null || this.current === null || (this.stale && this.configKeySubscribers === 0) || this.cacheOff
      || recent
    ) {
      return EMPTY;
    }

    return this.rci.execute(LAST_CHANGE_QUERY).pipe(
      map((reply) => this.onPollReply(session, reply)),
      catchError(() => {
        this.markStale(session);

        return EMPTY;
      }),
    );
  }

  private onPollReply(session: Session, reply: Reply | undefined): void {
    if (this.session !== session) {
      return;
    }

    const {key, failed} = parseLastChange(reply);

    if (failed) {
      this.stale = true;

      return;
    }

    if (key === null) {
      this.markCacheOff();

      return;
    }

    if (sameKey(key, this.cacheKey) || this.inFlight.full !== null) {
      return;
    }

    this.emitConfigKey(key);

    // A failed config read marks the cache stale itself; the poller has no caller to report it to.
    this.configRead(session)
      .then((config) => this.commit(session, null, config))
      .catch(noop);
  }
}

export function createInterfacesService(deps: InterfacesServiceDeps): InterfacesService {
  return new InterfacesService(deps);
}
