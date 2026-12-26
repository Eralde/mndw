import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {
  ClientActionError,
  type ClientApplyResult,
  type ClientChange,
  type ClientSettings,
  ClientsReadError,
  type ClientsSnapshot,
  type ClientsState,
  type DeviceInfoData,
} from '@mndw/sdk';
import {Observable, Subject, firstValueFrom} from 'rxjs';
import {appState, getAuthRunSignal} from '../../../state/app.svelte.js';
import {deepFreeze} from '../../../runtime/device-info-context.js';
import {ClientsApply} from './clients-apply.js';
import {ClientsCommand} from './clients-command.js';
import {parseClientsSnapshot} from './clients-read.js';
import {abortError, combineSignals, isRecord, withSignal} from '../policies/policies-utils.js';

const DEVICE_LIST_MIN_INTERVAL_MS = 3_000;
const DEVICE_LIST_MAX_INTERVAL_MS = 5 * 60_000;
const DEVICE_LIST_DEFAULT_INTERVAL_MS = 10_000;
const SYSTEM_MODE_QUERY: RciQuery = {path: 'show.system.mode'};
const MWS_MEMBER_QUERY: RciQuery = {path: 'show.mws.member'};
const WAKE_MAC_PATTERN = /^[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}$/;
const noop = (): void => undefined;

type RecordValue = Record<string, unknown>;

export interface ClientsServiceDeps {
  readonly rci: RciManager;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly getDeviceInfo?: () => Pick<DeviceInfoData, 'components'> | null | undefined;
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

function intervalOf(value: number | undefined): number {
  const interval = value === undefined || !Number.isFinite(value) ? DEVICE_LIST_DEFAULT_INTERVAL_MS : value;

  return Math.max(DEVICE_LIST_MIN_INTERVAL_MS, Math.min(DEVICE_LIST_MAX_INTERVAL_MS, interval));
}

function memberMacsOf(reply: unknown): ReadonlySet<string> {
  if (!Array.isArray(reply)) {
    return new Set();
  }

  const macs = new Set<string>();

  for (const value of reply) {
    if (isRecord(value) && typeof value.mac === 'string') {
      macs.add(value.mac);
    }
  }

  return macs;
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
  private readonly document: ClientsServiceDeps['document'];
  private readonly getDeviceInfo: () => Pick<DeviceInfoData, 'components'> | null | undefined;
  private readonly getSessionSignal: () => AbortSignal;
  private readonly now: () => number;
  private readonly snapshots = new Subject<ClientsSnapshot>();
  private readonly states = new Subject<ClientsState>();
  private readonly watchers = new Map<number, number>();
  private readonly visibilityListener = (): void => this.onVisibilityChange();
  private readonly writer: ClientsApply;

  private current: ClientsSnapshot | null = null;
  private currentError: ClientsReadError | null = null;
  private currentSession: AbortSignal | null = null;
  private command: ClientsCommand | null = null;
  private controllerRead: Promise<boolean> | null = null;
  private inFlight: Promise<ClientsSnapshot> | null = null;
  private lastReadAt: number | null = null;
  private refreshing = false;
  private nextWatcherId = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private listeningForVisibility = false;

  public readonly snapshot$: Observable<ClientsSnapshot> = this.snapshots.asObservable();

  constructor(deps: ClientsServiceDeps) {
    this.rci = deps.rci;
    this.document = deps.document ?? (typeof document === 'undefined' ? undefined : document);
    this.getDeviceInfo = deps.getDeviceInfo ?? (() => appState.deviceInfo);
    this.getSessionSignal = deps.getSessionSignal ?? getAuthRunSignal;
    this.now = deps.now ?? Date.now;
    this.writer = new ClientsApply({
      rci: this.rci,
      now: this.now,
      isWifiController: (session) => this.isWifiController(session),
      clientIp: (mac) => this.clientIp(mac),
      refreshClients: (session) => this.refreshAfterWrite(session),
    });
  }

  public get snapshot(): ClientsSnapshot | null {
    this.bindSession();

    return this.current;
  }

  public refresh(options: {readonly signal?: AbortSignal} = {}): Promise<ClientsSnapshot> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    const session = this.bindSession();
    const read = this.inFlight ?? this.startRead(session);

    return withSignal(read, options.signal);
  }

  public watch(options: {readonly intervalMs?: number} = {}): Observable<ClientsState> {
    const intervalMs = intervalOf(options.intervalMs);

    return new Observable<ClientsState>((subscriber) => {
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

  public async wake(mac: string, options: {readonly signal?: AbortSignal} = {}): Promise<void> {
    if (!WAKE_MAC_PATTERN.test(mac)) {
      throw new ClientActionError('INVALID_MAC', 'The MAC address is invalid.');
    }

    const session = this.bindSession();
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
    return this.writer.settings(mac, this.bindSession(), options.signal);
  }

  public apply(
    mac: string,
    changes: readonly ClientChange[],
    options: {readonly signal?: AbortSignal} = {},
  ): Promise<ClientApplyResult> {
    return this.writer.apply(mac, changes, this.bindSession(), options.signal);
  }

  public save(options: {readonly signal?: AbortSignal} = {}): Promise<void> {
    return this.writer.save(this.bindSession(), options.signal);
  }

  private state(): ClientsState {
    return Object.freeze({snapshot: this.current, error: this.currentError, refreshing: this.refreshing});
  }

  private publishState(): void {
    if (this.watchers.size > 0) {
      this.states.next(this.state());
    }
  }

  private resetSessionState(): void {
    this.writer.reset();

    this.current = null;
    this.currentError = null;
    this.command = null;
    this.controllerRead = null;
    this.inFlight = null;
    this.lastReadAt = Date.now();
    this.refreshing = false;
  }

  private bindSession(): AbortSignal {
    const signal = this.getSessionSignal();

    if (this.currentSession === signal) {
      return signal;
    }

    this.currentSession = signal;

    this.resetSessionState();

    signal.addEventListener('abort', () => this.endSession(signal), {once: true});
    this.publishState();
    this.syncPoller();

    return signal;
  }

  private endSession(session: AbortSignal): void {
    if (this.currentSession !== session) {
      return;
    }

    this.currentSession = null;

    this.resetSessionState();

    this.publishState();
    this.syncPoller();
  }

  private startRead(session: AbortSignal): Promise<ClientsSnapshot> {
    this.lastReadAt = Date.now();
    this.refreshing = true;

    const read = this.runRead(session);
    const pending = read.then(
      (snapshot) => {
        if (this.isCurrentSession(session)) {
          this.current = snapshot;
          this.currentError = null;

          this.snapshots.next(snapshot);
        }

        return snapshot;
      },
      (error: unknown) => {
        if (this.isCurrentSession(session) && !isAbortError(error)) {
          this.currentError = readError(error);
        }

        throw error;
      },
    ).finally(() => {
      if (this.inFlight === pending) {
        this.inFlight = null;
        this.refreshing = false;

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

  private async runRead(session: AbortSignal): Promise<ClientsSnapshot> {
    if (session.aborted) {
      throw abortError();
    }

    try {
      this.command ??= new ClientsCommand(this.rci);

      const result = await withSignal(this.command.request(), session);

      this.assertSession(session);

      if (isRecord(result.reply) && RciResponseHelper.hasErrors(result.reply)) {
        throw new ClientsReadError('UNAVAILABLE', 'The device did not provide a client list.');
      }

      const isController = await this.isController(session);
      const memberMacs = await this.readMemberMacs(session, isController);

      this.assertSession(session);

      return deepFreeze(parseClientsSnapshot(result.reply, result.source, this.now(), memberMacs, 'unavailable'));
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }

      throw readError(error);
    }
  }

  private isController(session: AbortSignal): Promise<boolean> {
    if (this.controllerRead !== null) {
      return this.controllerRead;
    }

    const pending = withSignal(firstValueFrom(this.rci.queue<RecordValue, RciQuery>(SYSTEM_MODE_QUERY)), session)
      .then((reply): boolean => {
        if (!isRecord(reply) || RciResponseHelper.hasErrors(reply) || typeof reply.active !== 'string') {
          throw new Error('System mode request failed.');
        }

        return reply.active === 'router';
      })
      .catch((error: unknown) => {
        if (this.controllerRead === pending) {
          this.controllerRead = null;
        }

        if (isAbortError(error)) {
          throw error;
        }

        return false;
      });

    this.controllerRead = pending;

    return pending;
  }

  /** Wi-Fi limits exist on an MWS controller only. */
  private async isWifiController(session: AbortSignal): Promise<boolean> {
    const components = this.getDeviceInfo()?.components ?? [];

    return components.some((component) => component.toLowerCase() === 'mws') && await this.isController(session);
  }

  private clientIp(mac: string): string | null {
    const client = [...(this.current?.clients ?? []), ...(this.current?.extenders ?? [])].find((entry) =>
      entry.mac === mac
    );

    return client?.online === true ? client.ipv4 : null;
  }

  /** A client list read that starts after the reads already in flight, which may predate a write. */
  private async refreshAfterWrite(session: AbortSignal): Promise<ClientsSnapshot> {
    while (this.inFlight !== null) {
      await this.inFlight.catch(noop);
    }

    return this.startRead(session);
  }

  private async readMemberMacs(session: AbortSignal, isController: boolean): Promise<ReadonlySet<string>> {
    const components = this.getDeviceInfo()?.components ?? [];
    const hasMwsComponent = components.some((component) => component.toLowerCase() === 'mws');

    if (!isController || !hasMwsComponent) {
      return new Set();
    }

    try {
      const reply = await withSignal(
        firstValueFrom(this.rci.queue<RecordValue, RciQuery>(MWS_MEMBER_QUERY)),
        session,
      );

      if (isRecord(reply) && RciResponseHelper.hasErrors(reply)) {
        return new Set();
      }

      return memberMacsOf(reply);
    } catch {
      return new Set();
    }
  }

  private assertSession(session: AbortSignal): void {
    if (!this.isCurrentSession(session)) {
      throw abortError();
    }
  }

  private isCurrentSession(session: AbortSignal): boolean {
    return this.currentSession === session && !session.aborted;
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

    const fastest = Math.min(...this.watchers.values());
    const now = Date.now();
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

export function createClientsService(deps: ClientsServiceDeps): ClientsService {
  return new ClientsService(deps);
}
