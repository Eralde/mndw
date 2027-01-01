import {DestroyRef, Injectable, type Signal, computed, inject, signal} from '@angular/core';
import {
  type ClientsSnapshot,
  type ClientsState,
  type LoadState,
  MwsReadError,
  type MwsSnapshot,
  type MwsSupport,
} from '@mndw/sdk';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {
  ReplaySubject,
  Subject,
  type Subscription,
  catchError,
  defer,
  exhaustMap,
  filter,
  finalize,
  forkJoin,
  fromEvent,
  map,
  merge,
  of,
  timer,
} from 'rxjs';
import {offlineClients} from '../api/client-hosts';
import {MwsApiService} from '../api/mws-api.service';
import {mwsNodes} from '../api/mws-nodes';
import type {ControllerTelemetry} from '../api/controller-telemetry';
import type {BridgeInterfaceRecord, DeviceHostRecord, MwsMemberRecord, ShowVersionRecord} from '../api/rci.types';
import {DualBandMemory} from '../domain/mws/dual-band-memory';
import {buildMap} from '../domain/mws/map-builder';
import type {ControllerInfo, MwsNode, MwsOfflineClient} from '../domain/mws/mws.types';
import {DEVICE_CLIENTS, DEVICE_INFO, DEVICE_MWS, MWSD_BACKEND, PLUGIN_TIMERS} from '../tokens';
import {
  type ExtraFeaturesAvailability,
  type ExtraFeaturesPresentation,
  type ExtraFeaturesSetupReason,
  MwsdStatusService,
} from './mwsd-status.service';

export {
  EXTRA_FEATURES_STARTING_TIMEOUT_MS,
  type ExtraFeaturesAvailability,
  type ExtraFeaturesPresentation,
  type ExtraFeaturesSetupReason,
  MWSD_STATUS_POLL_INTERVAL_MS,
  MWSD_STATUS_REQUEST_TIMEOUT_MS,
} from './mwsd-status.service';

export const POLL_INTERVAL_MS = 3_000;

export type MwsViewPhase = 'loading' | 'error' | 'unsupported' | 'ready';

export interface MwsRequestError {
  message: string;
}

/** What the page reads itself on every tick; the nodes come from the shared service. */
interface OkPoll {
  kind: 'ok';
  hosts: DeviceHostRecord[];
  bridge: BridgeInterfaceRecord;
  controllerName: string | null;
  controllerTelemetry: ControllerTelemetry | null;
  enrich?: (roots: MwsNode[]) => MwsNode[];
}

type LivePollResult = OkPoll | {kind: 'unsupported'; reason: string} | {kind: 'error'; error: MwsRequestError};

type PollResult = (OkPoll & {members: MwsMemberRecord[]}) | Exclude<LivePollResult, OkPoll>;

@Injectable()
export class MwsDataService {
  private readonly api = inject(MwsApiService);
  private readonly clients = inject(DEVICE_CLIENTS);
  private readonly mws = inject(DEVICE_MWS);
  private readonly deviceInfo = inject(DEVICE_INFO);
  private readonly backend = inject(MWSD_BACKEND);
  private readonly timers = inject(PLUGIN_TIMERS);
  private readonly statusService = inject(MwsdStatusService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dualBandMemory = new DualBandMemory();

  private readonly loadState = signal<LoadState<MwsNode[], MwsRequestError>>({status: 'loading'});
  public readonly extraFeaturesAvailability: Signal<ExtraFeaturesAvailability> =
    this.statusService.extraFeaturesAvailability;
  public readonly extraFeaturesPresentation: Signal<ExtraFeaturesPresentation> =
    this.statusService.extraFeaturesPresentation;
  public readonly extraFeaturesSetupReasons: Signal<ExtraFeaturesSetupReason[]> =
    this.statusService.extraFeaturesSetupReasons;
  public readonly phase = computed<MwsViewPhase>(() => {
    const state = this.loadState();

    if (state.status === 'unsupported') {
      return 'unsupported';
    }

    if (state.status === 'error' && state.data === undefined) {
      return 'error';
    }

    if (
      state.status === 'success'
      || state.status === 'refreshing'
      || (state.status === 'error' && state.data !== undefined)
    ) {
      return 'ready';
    }

    return 'loading';
  });

  public readonly roots = computed<MwsNode[]>(() => {
    const state = this.loadState();

    if (state.status === 'success' || state.status === 'refreshing') {
      return state.data;
    }

    if (state.status === 'error') {
      return state.data ?? [];
    }

    return [];
  });

  public readonly pollError = computed<boolean>(() => {
    const state = this.loadState();

    return state.status === 'error' && state.data !== undefined;
  });

  /** Clients the device knows that are not online; the map and its counts never see them. */
  public readonly offlineClients = signal<MwsOfflineClient[]>([]);
  public readonly lastUpdatedAt = signal<number | null>(null);
  public readonly freshnessNow = signal(Date.now());

  private readonly snapshotSubject = new ReplaySubject<MwsNode[]>(1);
  public readonly snapshots$ = this.snapshotSubject.asObservable();

  private version: ShowVersionRecord | null = null;
  private versionSub: Subscription | null = null;
  private pollSub: Subscription | null = null;
  private clientsSub: Subscription | null = null;
  private mwsSub: Subscription | null = null;
  private readonly refreshTrigger = new Subject<void>();
  private refreshTimerSub: Subscription | null = null;
  private pollingStarted = false;
  private pollInFlight = false;
  private refreshPending = false;
  private liveOk: OkPoll | null = null;
  private rciError: MwsRequestError | null = null;
  private clientsError: MwsRequestError | null = null;
  private clientsSeen = false;
  private clientsSnapshot: ClientsSnapshot | null = null;
  private mwsSnapshot: MwsSnapshot | null = null;
  private mwsError: MwsRequestError | null = null;

  public constructor() {
    this.statusService.projectionChanges$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.mergeCurrentMwsdStatus());

    const freshnessTicker = this.timers.createTicker();

    freshnessTicker.tick$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.freshnessNow.set(Date.now()));
    freshnessTicker.start(5_000);

    this.destroyRef.onDestroy(() => this.stop());
  }

  public start(): void {
    if (this.loadState().status === 'unsupported') {
      return;
    }

    this.stop();
    this.loadState.set({status: 'loading'});
    this.statusService.resetForStart();

    if (this.mws === undefined) {
      this.loadState.set({status: 'error', error: {message: ''}});

      return;
    }

    this.versionSub = this.api.showVersion().subscribe({
      next: (version) => {
        this.version = version;

        this.startPolling();

        if (this.pollingStarted && this.loadState().status !== 'unsupported') {
          this.statusService.start();
        }
      },
      error: (error: unknown) => {
        this.loadState.set({status: 'error', error: this.toRequestError(error)});
      },
    });
  }

  public retry(): void {
    if (this.loadState().status === 'unsupported') {
      return;
    }

    this.start();
  }

  public refreshNow(): void {
    if (!this.pollingStarted) {
      return;
    }

    this.mws?.refresh().catch(() => undefined);
    this.clients.refresh().catch(() => undefined);

    if (this.pollInFlight) {
      this.refreshPending = true;

      return;
    }

    this.refreshTrigger.next();
  }

  private stop(): void {
    this.pollingStarted = false;
    this.pollInFlight = false;
    this.refreshPending = false;

    this.versionSub?.unsubscribe();

    this.versionSub = null;

    this.pollSub?.unsubscribe();

    this.pollSub = null;

    this.clientsSub?.unsubscribe();

    this.clientsSub = null;

    this.mwsSub?.unsubscribe();

    this.mwsSub = null;

    this.statusService.stop();
    this.refreshTimerSub?.unsubscribe();

    this.refreshTimerSub = null;
    this.liveOk = null;
    this.rciError = null;
    this.clientsError = null;
    this.mwsError = null;
    this.clientsSeen = false;
    this.clientsSnapshot = null;
    this.mwsSnapshot = null;
  }

  private toRequestError(error: unknown): MwsRequestError {
    return {message: error instanceof Error ? error.message : String(error)};
  }

  private markRequestStarted(): void {
    const state = this.loadState();

    if (state.status === 'success' || state.status === 'refreshing') {
      this.loadState.set({status: 'refreshing', data: state.data});
    } else if (state.status === 'error' && state.data !== undefined) {
      this.loadState.set({status: 'refreshing', data: state.data});
    } else if (state.status !== 'unsupported') {
      this.loadState.set({status: 'loading'});
    }
  }

  private startPolling(): void {
    this.pollingStarted = true;

    const visible$ = fromEvent(document, 'visibilitychange').pipe(filter(() => !document.hidden));

    this.mwsSub = this.mws?.watch({intervalMs: POLL_INTERVAL_MS}).subscribe((state) => {
      this.onMwsState(state.support, state.snapshot, state.error);
    }) ?? null;
    this.clientsSub = this.clients.watch({intervalMs: POLL_INTERVAL_MS}).subscribe((state) => {
      this.onClientsState(state);
    });

    this.pollSub = merge(timer(0, POLL_INTERVAL_MS), visible$, this.refreshTrigger)
      .pipe(
        filter(() => !document.hidden),
        exhaustMap(() =>
          defer(() => {
            this.markRequestStarted();

            this.pollInFlight = true;

            const obs$ = {
              bridge: this.api.showBridge0(),
              controllerName: this.api.showControllerDescription(),
              controllerTelemetry: this.api.showControllerTelemetry(),
            };

            return forkJoin(obs$)
              .pipe(
                map(({bridge, controllerName, controllerTelemetry}): LivePollResult => ({
                  kind: 'ok',
                  hosts: this.api.showDeviceList(),
                  bridge,
                  controllerName,
                  controllerTelemetry,
                })),
                catchError((error: unknown) =>
                  of<LivePollResult>({
                    kind: 'error',
                    error: this.toRequestError(error),
                  })
                ),
                finalize(() => {
                  this.pollInFlight = false;

                  if (this.refreshPending) {
                    this.refreshPending = false;

                    this.refreshTimerSub?.unsubscribe();

                    this.refreshTimerSub = timer(0)
                      .subscribe(() => {
                        this.refreshTimerSub = null;

                        if (this.pollingStarted) {
                          this.refreshTrigger.next();
                        }
                      });
                  }
                }),
              );
          })
        ),
      )
      .subscribe((result) => this.applyLivePoll(result));
  }

  private applyLivePoll(result: LivePollResult): void {
    if (result.kind === 'unsupported') {
      this.applyPoll(result);

      return;
    }

    if (result.kind === 'error') {
      this.rciError = result.error;
    } else {
      this.rciError = null;
      this.liveOk = result;
    }

    this.syncLiveState();
  }

  private onClientsState(state: ClientsState): void {
    const error = state.error === null ? null : {message: state.error.message};
    const errorChanged = (this.clientsError === null) !== (error === null)
      || this.clientsError?.message !== error?.message;
    const snapshotChanged = !this.clientsSeen || state.snapshot !== this.clientsSnapshot;

    this.clientsSeen = true;
    this.clientsSnapshot = state.snapshot;
    this.clientsError = error;

    if (this.liveOk === null) {
      return;
    }

    if (errorChanged || snapshotChanged) {
      this.syncLiveState();
    }
  }

  private onMwsState(support: MwsSupport, snapshot: MwsSnapshot | null, error: MwsReadError | null): void {
    const snapshotChanged = snapshot !== this.mwsSnapshot;
    const message = error?.message ?? null;
    const errorChanged = message !== (this.mwsError?.message ?? null);

    this.mwsSnapshot = snapshot;

    if (support.kind === 'not-controller' || error?.code === 'UNSUPPORTED') {
      this.applyPoll({kind: 'unsupported', reason: 'MWS is unsupported by this device'});

      return;
    }

    this.mwsError = error === null ? null : {message: error.message};

    // A state that only says "a read started" changes nothing the map shows.
    if (snapshotChanged || errorChanged) {
      this.syncLiveState();
    }
  }

  private syncLiveState(applyMwsdStatus = this.backend !== null): void {
    const error = this.rciError ?? this.mwsError ?? this.clientsError;

    if (error !== null) {
      this.setErrorState(error);

      return;
    }

    if (
      this.liveOk === null
      || this.mwsSnapshot === null
      || (this.clients.snapshot === null && this.clientsError === null)
    ) {
      return;
    }

    this.applyPoll(
      {
        ...this.liveOk,
        members: mwsNodes(this.mwsSnapshot),
        hosts: this.api.showDeviceList(),
      },
      applyMwsdStatus,
    );
  }

  private setErrorState(error: MwsRequestError): void {
    const state = this.loadState();
    const data = state.status === 'success' || state.status === 'refreshing' || state.status === 'error'
      ? state.data
      : undefined;

    this.loadState.set(data === undefined ? {status: 'error', error} : {status: 'error', error, data});
  }

  protected setExtraFeaturesAvailability(next: ExtraFeaturesAvailability): void {
    this.statusService.setExtraFeaturesAvailability(next);
  }

  protected publishSnapshot(
    version: ShowVersionRecord,
    members: MwsMemberRecord[],
    hosts: DeviceHostRecord[],
    bridge: BridgeInterfaceRecord,
    enrich?: (roots: MwsNode[]) => MwsNode[],
  ): void {
    this.version = version;

    this.applyPoll(
      {
        kind: 'ok',
        members,
        hosts,
        bridge,
        controllerName: this.deviceInfo.deviceName,
        controllerTelemetry: null,
        enrich,
      },
      false,
    );
  }

  private applyPoll(result: PollResult, applyMwsdStatus = this.backend !== null): void {
    if (result.kind === 'error') {
      this.setErrorState(result.error);

      return;
    }

    if (result.kind === 'unsupported') {
      this.loadState.set({status: 'unsupported', reason: result.reason});
      this.setExtraFeaturesAvailability('unavailable');
      this.stop();

      return;
    }

    const controller: ControllerInfo = {
      mac: result.bridge.mac,
      ip: result.bridge.address,
      name: result.controllerName !== null && result.controllerName.trim() !== ''
        ? result.controllerName
        : this.deviceInfo.deviceName.trim() !== ''
        ? this.deviceInfo.deviceName
        : (this.version?.model ?? result.bridge.mac),
      model: this.version?.model ?? null,
      firmware: this.version?.firmware ?? null,
      interfaceUptime: result.bridge.uptime,
      isOnline: result.bridge.isOnline,
    };
    let roots = buildMap(
      this.dualBandMemory.apply(result.members),
      result.hosts,
      controller,
      result.controllerTelemetry,
    );

    if (result.enrich !== undefined) {
      roots = result.enrich(roots);
    }

    if (applyMwsdStatus && this.backend !== null) {
      this.statusService.retainForNodes(roots);

      roots = this.statusService.mergeInto(roots, Date.now());
    }

    this.offlineClients.set(offlineClients(this.clients.snapshot));
    this.loadState.set({status: 'success', data: roots});
    this.snapshotSubject.next(roots);
    this.lastUpdatedAt.set(Date.now());
  }

  private mergeCurrentMwsdStatus(): void {
    if (this.backend === null) {
      return;
    }

    const state = this.loadState();
    const roots = state.status === 'success' || state.status === 'refreshing'
      ? state.data
      : state.status === 'error'
      ? state.data
      : undefined;

    if (roots === undefined) {
      return;
    }

    const merged = this.statusService.mergeInto(roots, Date.now());

    if (state.status === 'success') {
      this.loadState.set({status: 'success', data: merged});
    } else if (state.status === 'refreshing') {
      this.loadState.set({status: 'refreshing', data: merged});
    } else if (state.status === 'error' && state.data !== undefined) {
      this.loadState.set({status: 'error', error: state.error, data: merged});
    } else {
      return;
    }

    this.snapshotSubject.next(merged);
  }
}
