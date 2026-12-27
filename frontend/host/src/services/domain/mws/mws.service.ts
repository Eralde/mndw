import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {parseCapabilityList} from '@mndw/sdk-internal';
import {type MwsController, MwsReadError, type MwsSnapshot, type MwsState, type MwsSupport} from '@mndw/sdk';
import {Observable, Subject, firstValueFrom} from 'rxjs';
import {getAuthRunSignal} from '../../../state/app.svelte.js';
import {deepFreeze} from '../../../runtime/device-info-context.js';
import {abortError, isRecord, withSignal} from '../policies/policies-utils.js';
import {parseMwsMacAddress, parseMwsSnapshot, parseMwsSupport, text} from './mws-read.js';

const DEVICE_LIST_MIN_INTERVAL_MS = 3_000;
const DEVICE_LIST_MAX_INTERVAL_MS = 5 * 60_000;
const DEVICE_LIST_DEFAULT_INTERVAL_MS = 10_000;
const SYSTEM_MODE_QUERY: RciQuery = {path: 'show.system.mode'};
const VERSION_QUERY: RciQuery = {path: 'show.version'};
const IDENTIFICATION_QUERY: RciQuery = {path: 'show.identification'};
const INTERFACE_QUERY: RciQuery = {path: 'show.interface', data: {name: 'Bridge0'}};
const MWS_MEMBER_QUERY: RciQuery = {path: 'show.mws.member'};
const noop = (): void => undefined;

type MwsReadResult = ReturnType<typeof parseMwsSnapshot>;
type RecordValue = Record<string, unknown>;

const UNKNOWN_SUPPORT: MwsSupport = deepFreeze({kind: 'unknown'});

export interface MwsServiceDeps {
  readonly rci: Pick<RciManager, 'queue'>;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly getSessionSignal?: () => AbortSignal;
  readonly now?: () => number;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function asReadError(error: unknown): MwsReadError {
  if (error instanceof MwsReadError) {
    return error;
  }

  return new MwsReadError('NO_ANSWER', 'The MWS member list could not be read.', {cause: error});
}

function intervalOf(value: number | undefined): number {
  const interval = value === undefined || !Number.isFinite(value) ? DEVICE_LIST_DEFAULT_INTERVAL_MS : value;

  return Math.max(DEVICE_LIST_MIN_INTERVAL_MS, Math.min(DEVICE_LIST_MAX_INTERVAL_MS, interval));
}

function hasRciError(value: unknown): boolean {
  return isRecord(value) && RciResponseHelper.hasErrors(value);
}

function versionComponents(value: unknown): readonly string[] | null {
  if (!isRecord(value) || hasRciError(value) || !isRecord(value.ndw) || typeof value.ndw.components !== 'string') {
    return null;
  }

  return parseCapabilityList(value.ndw.components);
}

function controllerOf(
  version: unknown,
  identification: unknown,
  interfaces: unknown,
): MwsController | null {
  if (
    !isRecord(version)
    || hasRciError(version)
    || !isRecord(identification)
    || hasRciError(identification)
    || !isRecord(interfaces)
    || hasRciError(interfaces)
  ) {
    return null;
  }

  const mac = parseMwsMacAddress(interfaces.mac);

  if (mac === null) {
    return null;
  }

  const ipv4 = text(interfaces.address);

  return {
    cid: text(identification.cid),
    mac,
    name: text(version.description),
    model: text(version.model),
    firmwareVersion: text(version.title),
    ipv4: ipv4 === '0.0.0.0' ? null : ipv4,
  };
}

/** Host-owned shared reads for `ctx.device.domain.mws`. */
export class MwsService {
  private readonly rci: Pick<RciManager, 'queue'>;
  private readonly document: MwsServiceDeps['document'];
  private readonly getSessionSignal: () => AbortSignal;
  private readonly now: () => number;
  private readonly snapshots = new Subject<MwsSnapshot>();
  private readonly states = new Subject<MwsState>();
  private readonly watchers = new Map<number, number>();
  private readonly visibilityListener = (): void => this.onVisibilityChange();

  private currentSupport: MwsSupport = UNKNOWN_SUPPORT;
  private currentSnapshot: MwsSnapshot | null = null;
  private currentMemberMacs: ReadonlySet<string> = new Set();
  private currentError: MwsReadError | null = null;
  private currentController: MwsController | null = null;
  private currentSession: AbortSignal | null = null;
  private inFlight: Promise<MwsSnapshot | null> | null = null;
  private lastReadAt: number | null = null;
  private refreshing = false;
  private nextWatcherId = 0;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private listeningForVisibility = false;

  public readonly snapshot$: Observable<MwsSnapshot> = this.snapshots.asObservable();

  constructor(deps: MwsServiceDeps) {
    this.rci = deps.rci;
    this.document = deps.document ?? (typeof document === 'undefined' ? undefined : document);
    this.getSessionSignal = deps.getSessionSignal ?? getAuthRunSignal;
    this.now = deps.now ?? Date.now;
  }

  public get support(): MwsSupport {
    this.bindSession();

    return this.currentSupport;
  }

  public get snapshot(): MwsSnapshot | null {
    this.bindSession();

    return this.currentSnapshot;
  }

  /** Host-only member MACs, including rows omitted from the plugin snapshot. */
  public get memberMacs(): ReadonlySet<string> {
    this.bindSession();

    return this.currentMemberMacs;
  }

  public refresh(options: {readonly signal?: AbortSignal} = {}): Promise<MwsSnapshot | null> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    const session = this.bindSession();
    const read = this.inFlight ?? this.startRead(session);

    return withSignal(read, options.signal);
  }

  public watch(options: {readonly intervalMs?: number} = {}): Observable<MwsState> {
    const intervalMs = intervalOf(options.intervalMs);

    return new Observable<MwsState>((subscriber) => {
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

  private state(): MwsState {
    return Object.freeze({
      support: this.currentSupport,
      snapshot: this.currentSnapshot,
      error: this.currentError,
      refreshing: this.refreshing,
    });
  }

  private publishState(): void {
    if (this.watchers.size > 0) {
      this.states.next(this.state());
    }
  }

  private resetSessionState(): void {
    this.currentSupport = UNKNOWN_SUPPORT;
    this.currentSnapshot = null;
    this.currentMemberMacs = new Set();
    this.currentError = null;
    this.currentController = null;
    this.inFlight = null;
    this.lastReadAt = this.now();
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

  private startRead(session: AbortSignal): Promise<MwsSnapshot | null> {
    this.lastReadAt = this.now();
    this.refreshing = true;

    const read = this.runRead(session);
    const pending = read.then(
      (snapshot) => {
        if (this.isCurrentSession(session)) {
          this.currentSnapshot = snapshot;
          this.currentError = null;

          if (snapshot !== null) {
            this.snapshots.next(snapshot);
          }
        }

        return snapshot;
      },
      (error: unknown) => {
        if (this.isCurrentSession(session) && !isAbortError(error)) {
          const typedError = asReadError(error);

          if (typedError.code === 'UNSUPPORTED') {
            this.currentSupport = deepFreeze({kind: 'not-controller', reason: 'no-mws-component'});
            this.currentSnapshot = null;
            this.currentMemberMacs = new Set();
          }

          this.currentError = typedError;
        }

        throw isAbortError(error) ? error : asReadError(error);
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

  private async runRead(session: AbortSignal): Promise<MwsSnapshot | null> {
    if (session.aborted) {
      throw abortError();
    }

    let versionReply: unknown;

    if (this.currentSupport.kind === 'unknown') {
      const supportResult = await this.readSupport(session);

      this.assertSession(session);

      this.currentSupport = deepFreeze(supportResult.support);
      versionReply = supportResult.versionReply;
    }

    if (this.currentSupport.kind !== 'controller') {
      this.currentMemberMacs = new Set();

      return null;
    }

    const memberRead = this.readMembers(session);
    const controllerRead = this.readController(session, versionReply).catch(() => null);
    const [members, controller] = await Promise.all([memberRead, controllerRead]);

    this.assertSession(session);

    if (controller !== null) {
      this.currentController = controller;
    }

    const snapshot = deepFreeze({
      ...members.snapshot,
      controller: this.currentController,
      extenders: members.snapshot.extenders.filter((extender) => extender.mac !== this.currentController?.mac),
    });

    this.currentMemberMacs = members.memberMacs;

    return snapshot;
  }

  private async readSupport(
    session: AbortSignal,
  ): Promise<{readonly support: MwsSupport; readonly versionReply: unknown}> {
    const [modeReply] = await this.readQueries(session, [SYSTEM_MODE_QUERY]);
    const modeSupport = parseMwsSupport(modeReply, []);

    if (modeSupport.kind === 'not-controller') {
      return {support: modeSupport, versionReply: undefined};
    }

    if (!isRecord(modeReply) || hasRciError(modeReply) || text(modeReply.active) !== 'router') {
      throw new MwsReadError('NO_ANSWER', 'Device mode could not be read.');
    }

    const [versionReply] = await this.readQueries(session, [VERSION_QUERY]);
    const components = versionComponents(versionReply);
    const support = parseMwsSupport(modeReply, components);

    if (support.kind === 'unknown') {
      throw new MwsReadError('NO_ANSWER', 'Firmware components could not be read.');
    }

    return {support, versionReply};
  }

  private async readMembers(session: AbortSignal): Promise<MwsReadResult> {
    const [reply] = await this.readQueries(session, [MWS_MEMBER_QUERY]);

    return parseMwsSnapshot(reply, this.now());
  }

  private async readController(session: AbortSignal, knownVersion: unknown): Promise<MwsController | null> {
    let versionReply = knownVersion;
    let identificationReply: unknown;
    let interfacesReply: unknown;

    if (versionReply === undefined) {
      [versionReply, identificationReply, interfacesReply] = await this.readQueries(
        session,
        [VERSION_QUERY, IDENTIFICATION_QUERY, INTERFACE_QUERY],
      );
    } else {
      [identificationReply, interfacesReply] = await this.readQueries(session, [IDENTIFICATION_QUERY, INTERFACE_QUERY]);
    }

    this.assertSession(session);

    return controllerOf(versionReply, identificationReply, interfacesReply);
  }

  private async readQueries(session: AbortSignal, queries: readonly RciQuery[]): Promise<readonly unknown[]> {
    const replies = await withSignal(
      firstValueFrom(this.rci.queue<RecordValue, readonly RciQuery[]>(queries)),
      session,
    );

    this.assertSession(session);

    if (!Array.isArray(replies) || replies.length !== queries.length) {
      throw new MwsReadError('NO_ANSWER', 'The device did not answer an MWS read.');
    }

    return replies;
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

export function createMwsService(deps: MwsServiceDeps): MwsService {
  return new MwsService(deps);
}
