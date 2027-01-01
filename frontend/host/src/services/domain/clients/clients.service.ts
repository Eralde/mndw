import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {
  type ClientAccess,
  ClientActionError,
  type ClientApplyResult,
  type ClientChange,
  type ClientSettings,
  type ClientWifiNode,
  ClientsReadError,
  type ClientsSnapshot,
  type ClientsState,
  MwsReadError,
} from '@mndw/sdk';
import {Observable, Subject, firstValueFrom} from 'rxjs';
import {getAuthRunSignal} from '../../../state/app.svelte.js';
import {deepFreeze} from '../../../runtime/device-info-context.js';
import {type HostAccessRow, parseHostAccessRows} from './clients-access.js';
import {ClientsApply} from './clients-apply.js';
import {ClientsCommand} from './clients-command.js';
import type {ClientLinksClient} from './client-links-client.js';
import {ClientLinksMemory} from './client-links-memory.js';
import {parseClientsSnapshot} from './clients-read.js';
import {withRememberedLinks} from './clients-remembered-links.js';
import {abortError, combineSignals, isRecord, withSignal} from '../policies/policies-utils.js';
import {SharedPollingService} from '../shared-polling.service.js';
import type {MwsService} from '../mws/mws.service.js';

const WAKE_MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;

type RecordValue = Record<string, unknown>;

export interface ClientsServiceDeps {
  readonly rci: RciManager;
  readonly mws: MwsService;
  /** `mndwd`'s memory of how clients were connected. */
  readonly links: ClientLinksClient;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly getSessionSignal?: () => AbortSignal;
  readonly now?: () => number;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function readError(error: unknown): ClientsReadError {
  if (error instanceof ClientsReadError) {
    return error;
  }

  return new ClientsReadError('NO_ANSWER', 'The client list could not be read.', {cause: error});
}

function firstDeviceError(reply: RecordValue): string | null {
  for (const error of Object.values(RciResponseHelper.getErrors(reply))) {
    const message = error.message.trim();

    if (message !== '') {
      return message;
    }
  }

  return null;
}

/** Shared reads for every plugin's `ctx.device.domain.clients`. */
export class ClientsService {
  private readonly rci: RciManager;
  private readonly now: () => number;
  private readonly mws: MwsService;
  private readonly writer: ClientsApply;
  private readonly polling: SharedPollingService<ClientsSnapshot, ClientsState>;
  private readonly memory: ClientLinksMemory;
  private readonly snapshots = new Subject<ClientsSnapshot>();
  /** The access fields of each client list read, kept next to its snapshot: the snapshot itself does not carry them. */
  private readonly accessRows = new WeakMap<ClientsSnapshot, ReadonlyMap<string, HostAccessRow>>();

  private current: ClientsSnapshot | null = null;
  private currentError: ClientsReadError | null = null;
  private command: ClientsCommand | null = null;
  private refreshing = false;

  public readonly snapshot$: Observable<ClientsSnapshot> = this.snapshots.asObservable();

  constructor(deps: ClientsServiceDeps) {
    this.rci = deps.rci;
    this.now = deps.now ?? Date.now;
    this.mws = deps.mws;
    this.writer = new ClientsApply({
      rci: this.rci,
      now: this.now,
      wifiSupport: () => this.wifiSupport(),
      readWifiNodes: (session, signal) => this.readWifiNodes(session, signal),
      clientIp: (mac) => this.clientIp(mac),
      refreshClients: (session) => this.refreshAfterWrite(session),
      hostListQuery: async () => (await this.commandOf().select()).query,
      hostAccessRow: (snapshot, mac) => this.accessRows.get(snapshot)?.get(mac),
    });
    this.memory = new ClientLinksMemory({
      client: deps.links,
      document: deps.document,
      getSessionSignal: deps.getSessionSignal ?? getAuthRunSignal,
      onChange: () => this.memoryChanged(),
    });
    this.polling = new SharedPollingService({
      document: deps.document,
      getSessionSignal: deps.getSessionSignal ?? getAuthRunSignal,
      now: this.now,
      read: (session) => this.runRead(session),
      state: () => this.state(),
      onSessionReset: () => this.resetSessionState(),
      onReadStart: () => {
        this.refreshing = true;
      },
      onReadSuccess: (read) => {
        // The memory may have answered, or been deleted, since the read merged it a few steps ago.
        const snapshot = this.withLatestMemory(read);

        this.current = snapshot;
        this.currentError = null;

        this.snapshots.next(snapshot);
      },
      onReadError: (error) => {
        this.currentError = readError(error);

        return this.currentError;
      },
      onReadFinish: () => {
        this.refreshing = false;
      },
    });
  }

  public get snapshot(): ClientsSnapshot | null {
    this.polling.bindSession();

    return this.current;
  }

  public refresh(options: {readonly signal?: AbortSignal} = {}): Promise<ClientsSnapshot> {
    return this.polling.refresh(options);
  }

  public watch(options: {readonly intervalMs?: number} = {}): Observable<ClientsState> {
    const states = this.polling.watch(options);

    return new Observable<ClientsState>((subscriber) => {
      const inner = states.subscribe(subscriber);
      // After the subscription: it binds the session, and a new one drops what the memory has read.
      const release = this.memory.hold();

      return () => {
        inner.unsubscribe();
        release();
      };
    });
  }

  /**
   * Deletes what `mndwd` remembers about how clients were connected; every client shows no `lastLink` from now on.
   * Host only: plugins cannot delete it. Rejects when `mndwd` could not delete.
   */
  public forgetRememberedLinks(): Promise<void> {
    return this.memory.forget();
  }

  public async wake(mac: string, options: {readonly signal?: AbortSignal} = {}): Promise<void> {
    if (!WAKE_MAC_PATTERN.test(mac)) {
      throw new ClientActionError('INVALID_MAC', 'The MAC address is invalid.');
    }

    const session = this.polling.bindSession();
    const combined = combineSignals(session, options.signal);

    try {
      const reply = await withSignal(
        firstValueFrom(
          this.rci.queue<RecordValue, RciQuery>({path: 'ip.hotspot.wake', data: {mac: mac.toLowerCase()}}),
        ),
        combined.signal ?? session,
      );

      if (!isRecord(reply)) {
        throw new ClientActionError('NO_ANSWER', 'The device did not answer the wake request.');
      }

      if (RciResponseHelper.hasErrors(reply)) {
        throw new ClientActionError(
          'REFUSED',
          'The device refused the wake request.',
          firstDeviceError(reply),
        );
      }
    } catch (error) {
      if (combined.signal?.aborted === true || isAbortError(error)) {
        throw abortError();
      }

      if (error instanceof ClientActionError) {
        throw error;
      }

      throw new ClientActionError('NO_ANSWER', 'The wake request could not be sent.', null, {cause: error});
    } finally {
      combined.dispose();
    }
  }

  public settings(mac: string, options: {readonly signal?: AbortSignal} = {}): Promise<ClientSettings> {
    return this.writer.settings(mac, this.polling.bindSession(), options.signal);
  }

  public apply(
    mac: string,
    changes: readonly ClientChange[],
    options: {readonly signal?: AbortSignal} = {},
  ): Promise<ClientApplyResult> {
    return this.writer.apply(mac, changes, this.polling.bindSession(), options.signal);
  }

  /**
   * `domain.policies` wrote a client's access row, which this service's reads show over a stale saved configuration
   * from now on; `null` when that write got no answer. Not part of what plugins see.
   */
  public accessWrittenElsewhere(mac: string, choice: {readonly kind: ClientAccess['kind']} | null): void {
    this.writer.accessWrittenElsewhere(mac, choice);
  }

  public save(options: {readonly signal?: AbortSignal} = {}): Promise<void> {
    return this.writer.save(this.polling.bindSession(), options.signal);
  }

  private state(): ClientsState {
    return Object.freeze({snapshot: this.current, error: this.currentError, refreshing: this.refreshing});
  }

  private resetSessionState(): void {
    this.writer.reset();
    this.memory.reset();

    this.current = null;
    this.currentError = null;
    this.command = null;
    this.refreshing = false;
  }

  private async runRead(session: AbortSignal): Promise<ClientsSnapshot> {
    if (session.aborted) {
      throw abortError();
    }

    try {
      const clientsRead = withSignal(this.commandOf().request(), session);
      const memberMacsRead = this.readMemberMacs(session);
      const [result, memberMacs] = await Promise.all([clientsRead, memberMacsRead]);

      this.assertSession(session);

      if (isRecord(result.reply) && RciResponseHelper.hasErrors(result.reply)) {
        throw new ClientsReadError('UNAVAILABLE', 'The device did not provide a client list.');
      }

      const snapshot = deepFreeze(
        withRememberedLinks(
          parseClientsSnapshot(result.reply, result.source, this.now(), memberMacs, 'unavailable'),
          this.memory.state,
          this.memory.entries,
        ),
      );

      this.accessRows.set(snapshot, parseHostAccessRows(result.reply));

      return snapshot;
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }

      throw readError(error);
    }
  }

  /** The memory answered or lost what it had: the snapshot in use shows it now, not with the next list read. */
  private memoryChanged(): void {
    const current = this.current;

    if (current === null) {
      return;
    }

    const snapshot = this.withLatestMemory(current);

    if (snapshot === current) {
      return;
    }

    this.current = snapshot;

    this.polling.publish();
  }

  /** The same snapshot when the memory has nothing new for it; else a frozen copy that keeps the access rows. */
  private withLatestMemory(snapshot: ClientsSnapshot): ClientsSnapshot {
    const merged = withRememberedLinks(snapshot, this.memory.state, this.memory.entries);

    if (merged === snapshot) {
      return snapshot;
    }

    const frozen = deepFreeze(merged);
    const access = this.accessRows.get(snapshot);

    if (access !== undefined) {
      this.accessRows.set(frozen, access);
    }

    return frozen;
  }

  private commandOf(): ClientsCommand {
    this.command ??= new ClientsCommand(this.rci);

    return this.command;
  }

  private clientIp(mac: string): string | null {
    const client = [...(this.current?.clients ?? []), ...(this.current?.extenders ?? [])].find((entry) =>
      entry.mac === mac
    );

    return client?.online === true ? client.ipv4 : null;
  }

  /** A client list read that starts after the reads already in flight, which may predate a write. */
  private async refreshAfterWrite(session: AbortSignal): Promise<ClientsSnapshot> {
    return this.polling.refreshAnew(session);
  }

  private async readMemberMacs(session: AbortSignal): Promise<ReadonlySet<string>> {
    const support = this.mws.support;

    if (support.kind === 'not-controller') {
      return new Set();
    }

    const snapshot = this.mws.snapshot;
    const freshForMs = this.polling.paceMs / 2;

    if (support.kind === 'controller' && snapshot !== null && this.now() - snapshot.readAt < freshForMs) {
      return this.mws.memberMacs;
    }

    try {
      await this.mws.refreshMembers(session);
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }

      return new Set();
    }

    return this.mws.support.kind === 'controller' ? this.mws.memberMacs : new Set();
  }

  private async readWifiNodes(
    session: AbortSignal,
    signal?: AbortSignal,
  ): Promise<readonly ClientWifiNode[] | null> {
    if (this.mws.support.kind === 'not-controller') {
      return this.mws.memberListUnsupported ? [] : null;
    }

    try {
      await this.mws.refreshMembersAnew(signal ?? session);

      if (this.mws.support.kind !== 'controller') {
        return this.mws.memberListUnsupported ? [] : null;
      }

      return this.mws.memberNodes;
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }

      if (this.mws.support.kind === 'controller' && error instanceof MwsReadError && error.code === 'NO_ANSWER') {
        throw new ClientsReadError('NO_ANSWER', 'The client settings could not be read.', {cause: error});
      }

      return this.mws.support.kind === 'controller' || this.mws.memberListUnsupported ? [] : null;
    }
  }

  private wifiSupport(): boolean | null {
    const support = this.mws.support;

    if (support.kind === 'controller') {
      return true;
    }

    if (support.kind === 'unknown') {
      return null;
    }

    return this.mws.memberListUnsupported;
  }

  private assertSession(session: AbortSignal): void {
    if (!this.polling.isCurrentSession(session)) {
      throw abortError();
    }
  }
}

export function createClientsService(deps: ClientsServiceDeps): ClientsService {
  return new ClientsService(deps);
}
