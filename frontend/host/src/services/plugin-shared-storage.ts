import {type PluginStorage, PluginStorageError, type PluginStorageErrorCode, pluginStorageLimits} from '@mndw/sdk';
import {API_TIMEOUT_MS, PLUGIN_STORAGE_PREFIX} from '../constants.js';
import {type RenamedPluginListEntry, migrateRenamedPlugins} from '../dashboard/plugin-rename-migration.js';
import type {MgmtClient} from './mgmt-client.js';
import {hostT} from './host-i18n.svelte.js';
import type {PluginStorageOperation} from './plugin-storage-schema.js';
import {SHARED_STORAGE_PATCH_BODY_BYTES, SHARED_STORAGE_TOTAL_BYTES} from './plugin-storage-limits.js';
import {HostApiError} from './rest.js';
import {getPluginStorageRevision, onPluginStorageInvalidated} from './storage.service.js';
import type {ToastStore} from './toast/toast.svelte.js';

/** A copy of a plugin's data is used for this long; then the next read asks the device again. */
const COPY_MAX_AGE_MS = 2000;
/** After a read or the fill failed, calls fail at once for this long before the next one tries again. */
const FAILURE_PAUSE_MS = API_TIMEOUT_MS;
/** A queued save goes out this long after the last call, and never later than the max wait after the first. */
const FLUSH_DELAY_MS = 300;
const FLUSH_MAX_WAIT_MS = 1000;
/** A save that got no answer is sent again after each of these waits, then it fails. */
const RETRY_DELAYS_MS: readonly number[] = [1000, 3000];
/** Browsers keep requests alive after the page closes only while all their bodies together are small (64 KiB). */
export const SHARED_STORAGE_KEEPALIVE_BODY_BYTES = 60_000;

/** Room in a save request for the id and the braces around the operations. */
const PATCH_ENVELOPE_BYTES = 256;
const LONE_SURROGATE = /\p{Cs}/u;
const TEXT_ENCODER = new TextEncoder();

type Warning = 'save-failed' | 'read-failed' | 'quota' | 'device-full' | 'stale';
type PluginStorageClient = Pick<
  MgmtClient,
  'getPluginStorageStatus' | 'importPluginStorage' | 'listPlugins' | 'patchPluginStorage' | 'readPluginStorage'
>;

interface QueuedOperation {
  wire: PluginStorageOperation;
  waiters: Array<(error?: PluginStorageError) => void>;
}

interface PluginState {
  /** Names the device's file the copy came from; empty before the first read. */
  id: string;
  /** What the device held at the last read, with the saves it answered since. */
  device: Map<string, string>;
  readAt: number;
  readFailedAt: number;
  reading: Promise<void> | undefined;
  /** Operations of the request that is open. */
  sending: Map<string, QueuedOperation>;
  /** Operations nobody sent yet; the newest call of a key replaces the older one. */
  unsent: Map<string, QueuedOperation>;
  firstQueuedAt: number | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Requests of one plugin go one after another, or an old read could replace a newer save in the copy. */
  tail: Promise<void>;
  /** The save of a closing page; it cannot wait for its turn, so the others wait for it. */
  leaving: Promise<unknown>;
  /** Ends the running save, also between two attempts. */
  save: AbortController | undefined;
}

export interface PluginSharedStorageDeps {
  mgmtClient: PluginStorageClient;
  toast: Pick<ToastStore, 'warning'>;
  /** The label of a plugin in the host's language; the name when nothing better is known. */
  labelOf: (pluginName: string) => string;
}

/** The host's text for a failure; an error without one shows no warning. */
const warnings = new WeakMap<PluginStorageError, Warning>();

const failure = (code: PluginStorageErrorCode, message: string, warning?: Warning): PluginStorageError => {
  const error = new PluginStorageError(code, message);

  if (warning !== undefined) {
    warnings.set(error, warning);
  }

  return error;
};

const ended = (): PluginStorageError => failure('UNAVAILABLE', 'The login ended or the plugin was removed.');
const stale = (): PluginStorageError => {
  return failure('UNAVAILABLE', 'The plugin data was changed or removed since it was read.', 'stale');
};
const deviceFull = (): PluginStorageError => {
  return failure('DEVICE_FULL', 'The device has no space left for plugin data.', 'device-full');
};

const utf8Bytes = (text: string): number => TEXT_ENCODER.encode(text).length;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const statusOf = (error: unknown): number | undefined => error instanceof HostApiError ? error.status : undefined;

const isUnanswered = (error: unknown): boolean => {
  return (statusOf(error) ?? 0) >= 500
    || error instanceof TypeError
    || (error instanceof DOMException && error.name === 'TimeoutError');
};

const settleAll = (operations: Iterable<QueuedOperation>, error?: PluginStorageError): void => {
  for (const operation of operations) {
    for (const waiter of operation.waiters) {
      waiter(error);
    }
  }
};

const valueOf = (operation: QueuedOperation): string | null => 'value' in operation.wire ? operation.wire.value : null;

const checkInput = (key: string, value: string): void => {
  if (utf8Bytes(key) > pluginStorageLimits.keyBytes) {
    throw failure('INVALID', 'The key is too long.');
  }

  if (LONE_SURROGATE.test(key) || LONE_SURROGATE.test(value)) {
    throw failure('INVALID', 'The text is not well-formed.');
  }

  if (utf8Bytes(key) + utf8Bytes(value) > pluginStorageLimits.pluginBytes) {
    throw failure('QUOTA', 'The value is larger than the space of one plugin.', 'quota');
  }
};

interface BrowserValues {
  /** Plugins with values to move, in name order. */
  send: Map<string, Map<string, string>>;
  /** Plugins whose values stay in this browser. */
  left: Set<string>;
}

/**
 * Reads this browser's old `shared` values of the installed plugins. A plugin that does not fit the device's limits,
 * and every plugin after the one that goes over the total, stays in the browser; so do keys with broken text.
 */
const collectBrowserValues = (storage: Storage, names: readonly string[]): BrowserValues => {
  const send = new Map<string, Map<string, string>>();
  const left = new Set<string>();
  const storageKeys = Array.from({length: storage.length}, (_item, index) => storage.key(index) ?? '');
  let total = 0;

  for (const name of [...names].sort()) {
    const prefix = `${PLUGIN_STORAGE_PREFIX}:${name}:shared:`;
    const entries = new Map<string, string>();
    let bytes = 0;
    let fits = true;

    for (const storageKey of storageKeys.filter((item) => item.startsWith(prefix))) {
      const key = storageKey.slice(prefix.length);
      const value = storage.getItem(storageKey) ?? '';

      if (LONE_SURROGATE.test(key + value)) {
        left.add(name);

        continue;
      }

      entries.set(key, value);

      bytes += utf8Bytes(key) + utf8Bytes(value);
      fits = fits && utf8Bytes(key) <= pluginStorageLimits.keyBytes;
    }

    total += bytes;

    if (!fits || bytes > pluginStorageLimits.pluginBytes || entries.size > pluginStorageLimits.keys) {
      left.add(name);

      total -= bytes;
    } else if (entries.size > 0 && total > SHARED_STORAGE_TOTAL_BYTES) {
      left.add(name);
    } else if (entries.size > 0) {
      send.set(name, entries);
    }
  }

  return {send, left};
};

/**
 * The shared data of plugins (`ctx.storage.shared`), kept on the device. The host holds a copy per plugin and the
 * saves that have not reached the device yet; many changes go out as one request.
 */
export class PluginSharedStorageService {
  private readonly deps: PluginSharedStorageDeps;
  private readonly plugins = new Map<string, PluginState>();
  private logins = 0;
  private filled = false;
  private fillRun: Promise<void> | undefined;
  private fillFailure: {at: number; loginEnded: boolean} | undefined;
  private knownEntries: readonly RenamedPluginListEntry[] | undefined;
  private readonly warned = new Set<string>();
  private readonly stopInvalidation: () => void;
  private readonly handleLeave = (): void => this.sendOnLeave();

  constructor(deps: PluginSharedStorageDeps) {
    this.deps = deps;
    this.stopInvalidation = onPluginStorageInvalidated((pluginName) => this.forget(pluginName));

    globalThis.window?.addEventListener('pagehide', this.handleLeave);
  }

  /** Changes with every end of a login; a plugin context belongs to one. */
  public get session(): number {
    return this.logins;
  }

  public dispose(): void {
    this.stopInvalidation();

    globalThis.window?.removeEventListener('pagehide', this.handleLeave);
  }

  /**
   * Starts the fill, or joins the one that runs: the first browser to open after an update copies its old values to
   * the device. It never rejects; the shared calls find out how it went. The plugin list of a new login starts it
   * even right after a failure.
   */
  public fill(entries?: readonly RenamedPluginListEntry[]): Promise<void> {
    this.knownEntries = entries ?? this.knownEntries;

    const pausing = entries === undefined
      && this.fillFailure !== undefined
      && performance.now() - this.fillFailure.at < FAILURE_PAUSE_MS;

    if (this.filled || pausing) {
      return Promise.resolve();
    }

    if (this.fillRun === undefined) {
      const run = this.runFill(this.session).finally(() => {
        if (this.fillRun === run) {
          this.fillRun = undefined;
        }
      });

      this.fillRun = run;
    }

    return this.fillRun;
  }

  public async get(pluginName: string, key: string): Promise<string | null> {
    const state = this.stateFor(pluginName);
    const pending = (): QueuedOperation | undefined => state.unsent.get(key) ?? state.sending.get(key);

    if (pending() === undefined) {
      await this.readPlugin(pluginName, state);
    }

    const operation = pending();

    return operation === undefined ? state.device.get(key) ?? null : valueOf(operation);
  }

  public async keys(pluginName: string): Promise<string[]> {
    const state = this.stateFor(pluginName);

    await this.readPlugin(pluginName, state);

    const keys = new Set(state.device.keys());

    for (const operation of [...state.sending.values(), ...state.unsent.values()]) {
      if (valueOf(operation) === null) {
        keys.delete(operation.wire.key);
      } else {
        keys.add(operation.wire.key);
      }
    }

    return [...keys];
  }

  public async set(pluginName: string, key: string, value: string): Promise<void> {
    const wire = {key: String(key), value: String(value)};

    checkInput(wire.key, wire.value);

    await this.queue(pluginName, wire);
  }

  public async delete(pluginName: string, key: string): Promise<void> {
    checkInput(String(key), '');

    await this.queue(pluginName, {key: String(key), delete: true});
  }

  /** Sends what is queued now and waits until the open requests end. It never rejects. */
  public async flush(): Promise<void> {
    await Promise.all([...this.plugins].map(([pluginName, state]) => this.sendQueued(pluginName, state)));
  }

  /** The plugin was deleted or removed: its copy and queue go, and later saves of old contexts are dropped. */
  public forget(pluginName: string): void {
    this.retire(pluginName, undefined);
  }

  /** The login ended: copies, queues and the fill are forgotten and waiting calls fail without a warning. */
  public reset(): void {
    this.logins += 1;

    for (const pluginName of [...this.plugins.keys()]) {
      this.retire(pluginName, ended());
    }

    this.filled = false;
    this.fillRun = undefined;
    this.fillFailure = undefined;
    this.knownEntries = undefined;
  }

  /** Warns once per plugin and page visit when a call of its `shared` storage failed for a reason to show. */
  public noteFailure(pluginName: string, error: unknown): void {
    const warning = error instanceof PluginStorageError ? warnings.get(error) : undefined;

    if (warning === undefined || this.warned.has(pluginName)) {
      return;
    }

    this.warned.add(pluginName);
    this.deps.toast.warning(
      hostT(`plugin-storage.${warning}`, {label: this.deps.labelOf(pluginName)}),
      {key: `plugin-shared-storage:${pluginName}`},
    );
  }

  private stateFor(pluginName: string): PluginState {
    const existing = this.plugins.get(pluginName);

    if (existing !== undefined) {
      return existing;
    }

    const state: PluginState = {
      id: '',
      device: new Map(),
      readAt: -Infinity,
      readFailedAt: -Infinity,
      reading: undefined,
      sending: new Map(),
      unsent: new Map(),
      firstQueuedAt: undefined,
      timer: undefined,
      tail: Promise.resolve(),
      leaving: Promise.resolve(),
      save: undefined,
    };

    this.plugins.set(pluginName, state);

    return state;
  }

  /** Ends a state: waiting saves fail with `error`, or finish quietly when nothing is wrong. */
  private retire(pluginName: string, error: PluginStorageError | undefined): void {
    const state = this.plugins.get(pluginName);

    if (state === undefined) {
      return;
    }

    this.plugins.delete(pluginName);
    state.save?.abort();
    this.dropQueue(state, error);
  }

  private dropQueue(state: PluginState, error: PluginStorageError | undefined): void {
    settleAll([...state.sending.values(), ...state.unsent.values()], error);
    state.sending.clear();
    state.unsent.clear();
  }

  /** Waits for the fill; a failed fill fails the call, so a plugin never reads before the old values moved. */
  private async requireFill(warning: Warning): Promise<void> {
    const session = this.logins;

    if (!this.filled) {
      await this.fill();
    }

    if (session !== this.session || (!this.filled && this.fillFailure?.loginEnded === true)) {
      throw ended();
    }

    if (!this.filled) {
      throw failure('UNAVAILABLE', 'The device did not answer.', warning);
    }
  }

  private queue(pluginName: string, wire: PluginStorageOperation): Promise<void> {
    const state = this.stateFor(pluginName);

    return new Promise<void>((resolve, reject) => {
      const older = state.unsent.get(wire.key)?.waiters ?? [];

      state.unsent.set(
        wire.key,
        {wire, waiters: [...older, (error): void => error === undefined ? resolve() : reject(error)]},
      );

      this.scheduleSend(pluginName, state);
    });
  }

  private scheduleSend(pluginName: string, state: PluginState): void {
    const now = performance.now();

    state.firstQueuedAt ??= now;

    clearTimeout(state.timer);

    state.timer = setTimeout(
      () => void this.sendQueued(pluginName, state),
      Math.max(0, Math.min(FLUSH_DELAY_MS, state.firstQueuedAt + FLUSH_MAX_WAIT_MS - now)),
    );
  }

  private sendQueued(pluginName: string, state: PluginState): Promise<void> {
    clearTimeout(state.timer);

    state.tail = state.tail.then(async () => {
      await state.leaving;

      if (state.unsent.size > 0) {
        await this.sendAll(pluginName, state, false);
      }
    });

    return state.tail;
  }

  /** Sends the whole queue, one request after another; every save waits for the fill. */
  private async sendAll(pluginName: string, state: PluginState, keepalive: boolean): Promise<void> {
    try {
      await this.requireFill('save-failed');
    } catch (error) {
      this.dropQueue(state, error instanceof PluginStorageError ? error : ended());

      return;
    }

    await this.drain(pluginName, state, keepalive);
  }

  private async drain(pluginName: string, state: PluginState, keepalive: boolean): Promise<void> {
    let more = true;

    // The queue can be gone by now: the plugin was deleted or the login ended while the save waited.
    for (let first = true; more && state.unsent.size > 0; first = false) {
      more = await this.sendBatch(pluginName, state, keepalive && first);
    }
  }

  /** Moves the operations that fit one request to `sending`; every single operation fits by itself. */
  private takeBatch(state: PluginState): {batch: QueuedOperation[]; more: boolean} {
    let size = PATCH_ENVELOPE_BYTES;
    let more = false;

    for (const [key, operation] of state.unsent) {
      size += utf8Bytes(JSON.stringify(operation.wire)) + 1;

      if (state.sending.size > 0 && size > SHARED_STORAGE_PATCH_BODY_BYTES) {
        more = true;

        break;
      }

      state.unsent.delete(key);
      state.sending.set(key, operation);
    }

    state.firstQueuedAt = undefined;

    return {batch: [...state.sending.values()], more};
  }

  /** Resolves with true when the queue did not fit one request and the rest must follow. */
  private async sendBatch(pluginName: string, state: PluginState, keepalive: boolean): Promise<boolean> {
    const {batch, more} = this.takeBatch(state);
    const save = new AbortController();
    let error: PluginStorageError | undefined;
    let refused = new Map<string, string>();

    state.save = save;

    for (let attempt = 0;; attempt += 1) {
      try {
        const result = await this.deps.mgmtClient.patchPluginStorage(
          pluginName,
          state.id,
          batch.map((operation) => operation.wire),
          {signal: save.signal, keepalive},
        );

        if (save.signal.aborted) {
          return false;
        }

        state.id = result.id;
        refused = new Map(result.rejected.map((item) => [item.key, item.reason]));

        break;
      } catch (caught) {
        const delay = RETRY_DELAYS_MS[attempt];

        if (delay !== undefined && statusOf(caught) !== 507 && isUnanswered(caught)) {
          await sleep(delay);
        } else {
          error = this.saveError(caught);
        }

        if (save.signal.aborted) {
          return false;
        }

        if (error !== undefined) {
          break;
        }
      }
    }

    if (error !== undefined && warnings.get(error) === 'stale') {
      // The old id stays, so nothing this page knew can be saved before it read the plugin's new data.
      state.readAt = -Infinity;

      this.dropQueue(state, error);

      return false;
    }

    state.sending.clear();

    for (const operation of batch) {
      this.finish(state, operation, error ?? this.refusal(refused.get(operation.wire.key)));
    }

    return more;
  }

  private finish(state: PluginState, operation: QueuedOperation, error: PluginStorageError | undefined): void {
    const value = valueOf(operation);

    if (error === undefined && value === null) {
      state.device.delete(operation.wire.key);
    } else if (error === undefined && value !== null) {
      state.device.set(operation.wire.key, value);
    }

    settleAll([operation], error);
  }

  private refusal(reason: string | undefined): PluginStorageError | undefined {
    if (reason === undefined) {
      return undefined;
    }

    return reason === 'device-full'
      ? deviceFull()
      : failure('QUOTA', 'The plugin has used all the space it may have.', 'quota');
  }

  private saveError(error: unknown): PluginStorageError {
    const status = statusOf(error);

    if (status === 401) {
      return ended();
    }

    if (status === 507) {
      return deviceFull();
    }

    return error instanceof HostApiError && status === 409 && error.code === 'STALE'
      ? stale()
      : failure('UNAVAILABLE', 'The device did not save the data.', 'save-failed');
  }

  private async readPlugin(pluginName: string, state: PluginState): Promise<void> {
    await this.requireFill('read-failed');

    const now = performance.now();

    if (now - state.readAt < COPY_MAX_AGE_MS) {
      return;
    }

    if (now - state.readFailedAt < FAILURE_PAUSE_MS) {
      throw failure('UNAVAILABLE', 'The device did not answer.', 'read-failed');
    }

    if (state.reading === undefined) {
      const reading = state.tail.then(() => this.readNow(pluginName, state)).finally(() => {
        state.reading = undefined;
      });

      state.reading = reading;
      state.tail = reading.catch(() => {});
    }

    await state.reading;
  }

  private async readNow(pluginName: string, state: PluginState): Promise<void> {
    await state.leaving;

    if (this.plugins.get(pluginName) !== state) {
      throw ended();
    }

    const startedAt = performance.now();
    const {leaving} = state;

    try {
      const snapshot = await this.deps.mgmtClient.readPluginStorage(pluginName);

      if (state.id !== '' && state.id !== snapshot.id) {
        this.dropQueue(state, stale());
      }

      state.device = snapshot.entries;
      state.id = snapshot.id;
      state.readAt = leaving === state.leaving ? startedAt : -Infinity;
      state.readFailedAt = -Infinity;
    } catch (error) {
      state.readFailedAt = performance.now();

      throw statusOf(error) === 401 ? ended() : failure('UNAVAILABLE', 'The device did not answer.', 'read-failed');
    }

    // The login ended or the plugin was removed while the request was open.
    if (this.plugins.get(pluginName) !== state) {
      throw ended();
    }
  }

  private async runFill(session: number): Promise<void> {
    const client = this.deps.mgmtClient;
    let values: BrowserValues | undefined;
    let left: Iterable<string> = [];

    try {
      if (!(await client.getPluginStorageStatus()).filled) {
        const entries = this.knownEntries ?? await client.listPlugins();

        if (session !== this.session) {
          return;
        }

        values = this.gather(entries);

        const result = await client.importPluginStorage(values.send);

        left = [...values.left, ...result.skipped.map((item) => item.name)];
      }
    } catch (error) {
      const status = statusOf(error);
      const conflict = error instanceof HostApiError && status === 409 && error.code === 'CONFLICT';

      if (session !== this.session) {
        return;
      }

      if (values === undefined || status === undefined || status === 401 || status >= 500) {
        this.fillFailure = {at: performance.now(), loginEnded: status === 401};

        return;
      }

      // A refusal that retrying cannot fix: the device is used as it is and the values stay in this browser.
      left = conflict ? [] : [...values.left, ...values.send.keys()];
    }

    if (session === this.session) {
      this.filled = true;

      this.warnNotMoved(left);
    }
  }

  private gather(entries: readonly RenamedPluginListEntry[]): BrowserValues {
    let storage: Storage;

    try {
      storage = globalThis.localStorage;
    } catch {
      return {send: new Map(), left: new Set()};
    }

    migrateRenamedPlugins(entries, storage);

    return collectBrowserValues(storage, entries.map((entry) => entry.name));
  }

  private warnNotMoved(names: Iterable<string>): void {
    const unwarned = [...new Set(names)].filter((name) => !this.warned.has(name)).sort();

    if (unwarned.length === 0) {
      return;
    }

    unwarned.forEach((name) => this.warned.add(name));

    this.deps.toast.warning(
      hostT('plugin-storage.not-moved', {labels: unwarned.map((name) => this.deps.labelOf(name)).join(', ')}),
      {key: 'plugin-shared-storage:not-moved'},
    );
  }

  /**
   * The page is going away: the running save ends and one request per plugin carries its operations and the queue,
   * the newest call of each key. It is the plugin's open save from then on, so a page that comes back from the cache
   * uses its answer and does not send the same values again.
   */
  private sendOnLeave(): void {
    if (!this.filled) {
      return;
    }

    let room = SHARED_STORAGE_KEEPALIVE_BODY_BYTES;

    for (const [pluginName, state] of this.plugins) {
      state.save?.abort();

      for (const [key, operation] of state.sending) {
        const newer = state.unsent.get(key);

        state.unsent.set(
          key,
          {wire: newer?.wire ?? operation.wire, waiters: [...operation.waiters, ...newer?.waiters ?? []]},
        );
      }

      state.sending.clear();

      if (state.unsent.size === 0) {
        continue;
      }

      const bytes = utf8Bytes(JSON.stringify([...state.unsent.values()].map((operation) => operation.wire)));
      const keepalive = bytes <= room;

      room -= keepalive ? bytes : 0;
      state.leaving = this.drain(pluginName, state, keepalive);
      state.tail = Promise.all([state.tail, state.leaving]).then(() => {});
    }
  }
}

/** One plugin's `storage.shared` as the plugin sees it. */
export class DeviceSharedStorage implements PluginStorage {
  private readonly service: PluginSharedStorageService;
  private readonly pluginName: string;
  private readonly revision: symbol;
  private readonly session: number;

  constructor(service: PluginSharedStorageService, pluginName: string) {
    this.service = service;
    this.pluginName = pluginName;
    this.revision = getPluginStorageRevision(pluginName);
    this.session = service.session;
  }

  public async get(key: string): Promise<string | null> {
    return await this.read(() => this.service.get(this.pluginName, String(key)));
  }

  public async keys(): Promise<string[]> {
    return await this.read(() => this.service.keys(this.pluginName));
  }

  public async set(key: string, value: string): Promise<void> {
    await this.save(() => this.service.set(this.pluginName, key, value));
  }

  public async delete(key: string): Promise<void> {
    await this.save(() => this.service.delete(this.pluginName, key));
  }

  private async read<T>(call: () => Promise<T>): Promise<T> {
    if (!this.isCurrent()) {
      throw ended();
    }

    return await this.guard(call);
  }

  private async save(call: () => Promise<void>): Promise<void> {
    if (this.isCurrent()) {
      await this.guard(call);
    }
  }

  /** Contexts made before the plugin was deleted here (or in another tab), or before this login, save nothing. */
  private isCurrent(): boolean {
    return getPluginStorageRevision(this.pluginName) === this.revision && this.service.session === this.session;
  }

  private async guard<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      this.service.noteFailure(this.pluginName, error);

      throw error;
    }
  }
}
