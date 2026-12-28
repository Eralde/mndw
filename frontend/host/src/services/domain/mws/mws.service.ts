import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {parseCapabilityList} from '@mndw/sdk-internal';
import {type MwsController, MwsReadError, type MwsSnapshot, type MwsState, type MwsSupport} from '@mndw/sdk';
import {Observable, Subject, firstValueFrom} from 'rxjs';
import {getAuthRunSignal} from '../../../state/app.svelte.js';
import {deepFreeze} from '../../../runtime/device-info-context.js';
import {abortError, isRecord, withSignal} from '../policies/policies-utils.js';
import {type MwsMemberNode, parseMwsMacAddress, parseMwsSnapshot, parseMwsSupport, text} from './mws-read.js';
import {SharedPollingService} from '../shared-polling.service.js';

const SYSTEM_MODE_QUERY: RciQuery = {path: 'show.system.mode'};
const VERSION_QUERY: RciQuery = {path: 'show.version'};
const IDENTIFICATION_QUERY: RciQuery = {path: 'show.identification'};
const INTERFACE_QUERY: RciQuery = {path: 'show.interface', data: {name: 'Bridge0'}};
const MWS_MEMBER_QUERY: RciQuery = {path: 'show.mws.member'};

type MwsReadResult = ReturnType<typeof parseMwsSnapshot>;
type RecordValue = Record<string, unknown>;

const UNKNOWN_SUPPORT: MwsSupport = deepFreeze({kind: 'unknown'});

export interface MwsServiceDeps {
  readonly rci: Pick<RciManager, 'queue'>;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly getSessionSignal?: () => AbortSignal;
  readonly now?: () => number;
}

function asReadError(error: unknown): MwsReadError {
  if (error instanceof MwsReadError) {
    return error;
  }

  return new MwsReadError('NO_ANSWER', 'The MWS member list could not be read.', {cause: error});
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
  private readonly now: () => number;
  private readonly snapshots = new Subject<MwsSnapshot>();
  private readonly polling: SharedPollingService<MwsSnapshot | null, MwsState>;

  private currentSupport: MwsSupport = UNKNOWN_SUPPORT;
  private currentSnapshot: MwsSnapshot | null = null;
  private currentMemberMacs: ReadonlySet<string> = new Set();
  private currentMemberNodes: readonly MwsMemberNode[] = [];
  private currentMemberListUnsupported = false;
  private currentError: MwsReadError | null = null;
  private currentController: MwsController | null = null;
  private controllerDataReadStartedAt: number | null = null;
  private controllerReadRequested = false;
  private refreshing = false;

  public readonly snapshot$: Observable<MwsSnapshot> = this.snapshots.asObservable();

  constructor(deps: MwsServiceDeps) {
    this.rci = deps.rci;
    this.now = deps.now ?? Date.now;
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
      onReadSuccess: (snapshot) => {
        this.currentSnapshot = snapshot;
        this.currentError = null;

        if (snapshot !== null) {
          this.snapshots.next(snapshot);
        }
      },
      onReadError: (error) => {
        const typedError = asReadError(error);

        if (typedError.code === 'UNSUPPORTED') {
          this.currentSupport = deepFreeze({kind: 'not-controller', reason: 'no-mws-component'});
          this.currentSnapshot = null;
          this.currentMemberMacs = new Set();
          this.currentMemberNodes = [];
          this.currentMemberListUnsupported = true;
        }

        this.currentError = typedError;

        return typedError;
      },
      onReadFinish: () => {
        this.refreshing = false;
      },
    });
  }

  public get support(): MwsSupport {
    this.polling.bindSession();

    return this.currentSupport;
  }

  public get snapshot(): MwsSnapshot | null {
    this.polling.bindSession();

    return this.currentSnapshot;
  }

  /** Host-only member MACs, including rows omitted from the plugin snapshot. */
  public get memberMacs(): ReadonlySet<string> {
    this.polling.bindSession();

    return this.currentMemberMacs;
  }

  /** Host-only rows used to preserve client settings writes for unusual member data. */
  public get memberNodes(): readonly MwsMemberNode[] {
    this.polling.bindSession();

    return this.currentMemberNodes;
  }

  /** Whether the controller rejected its member-list command after identifying MWS support. */
  public get memberListUnsupported(): boolean {
    this.polling.bindSession();

    return this.currentMemberListUnsupported;
  }

  public refresh(options: {readonly signal?: AbortSignal} = {}): Promise<MwsSnapshot | null> {
    if (options.signal?.aborted === true) {
      return Promise.reject(abortError());
    }

    const session = this.polling.bindSession();
    const controllerDataReadStartedAt = this.controllerDataReadStartedAt;

    this.controllerReadRequested = true;

    return this.polling.refresh(options).then((snapshot) => {
      if (
        this.currentSupport.kind !== 'controller' || this.controllerDataReadStartedAt !== controllerDataReadStartedAt
      ) {
        return snapshot;
      }

      this.controllerReadRequested = true;

      return this.polling.refreshAnew(options.signal ?? session);
    });
  }

  /** Shares the member read with host consumers without requesting controller facts. */
  public refreshMembers(signal: AbortSignal): Promise<MwsSnapshot | null> {
    return this.polling.refresh({signal});
  }

  /** Gets member rows from a read started after a client settings request. */
  public refreshMembersAnew(signal: AbortSignal): Promise<MwsSnapshot | null> {
    return this.polling.refreshAnew(signal);
  }

  public watch(options: {readonly intervalMs?: number} = {}): Observable<MwsState> {
    return this.polling.watch(options);
  }

  private state(): MwsState {
    return Object.freeze({
      support: this.currentSupport,
      snapshot: this.currentSnapshot,
      error: this.currentError,
      refreshing: this.refreshing,
    });
  }

  private resetSessionState(): void {
    this.currentSupport = UNKNOWN_SUPPORT;
    this.currentSnapshot = null;
    this.currentMemberMacs = new Set();
    this.currentMemberNodes = [];
    this.currentMemberListUnsupported = false;
    this.currentError = null;
    this.currentController = null;
    this.controllerDataReadStartedAt = null;
    this.controllerReadRequested = false;
    this.refreshing = false;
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
    // The controller's name, address and firmware change rarely and a plugin asks again with `refresh()` after it
    // changes them, so they are read on the first read, on request and, while there are none, on a watched tick.
    const shouldReadController = this.controllerDataReadStartedAt === null
      || this.controllerReadRequested
      || (this.currentController === null && this.polling.hasWatchers);
    let controllerRead: Promise<MwsController | null>;

    if (shouldReadController) {
      this.controllerReadRequested = false;
      this.controllerDataReadStartedAt = this.now();
      controllerRead = this.readController(session, versionReply).catch(() => null);
    } else {
      controllerRead = Promise.resolve(null);
    }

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
    this.currentMemberNodes = deepFreeze(members.memberNodes);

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
    if (!this.polling.isCurrentSession(session)) {
      throw abortError();
    }
  }
}

export function createMwsService(deps: MwsServiceDeps): MwsService {
  return new MwsService(deps);
}
