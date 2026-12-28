import {DestroyRef, Injectable, InjectionToken, inject, signal} from '@angular/core';
import {type ClientsState, MwsReadError, type MwsSnapshot, type MwsSupport} from '@mndw/sdk';
import {MwsApiService} from '../api/mws-api.service';
import {mwsNodes} from '../api/mws-nodes';
import {type MwsWidgetSummary, summarizeMwsWidget} from '../domain/mws/widget-summary';
import {DEVICE_CLIENTS, DEVICE_MWS} from '../tokens';
import {type Subscription} from 'rxjs';

export const MWS_WIDGET_CONTROLLER_NAME = new InjectionToken<string>('MWS_WIDGET_CONTROLLER_NAME');
export const MWS_WIDGET_POLL_INTERVAL_MS = 15_000;

export type MwsSummaryWidgetState =
  | {readonly kind: 'loading'}
  | {readonly kind: 'empty'}
  | {readonly kind: 'error'}
  | {readonly kind: 'ready'; readonly summary: MwsWidgetSummary};

@Injectable()
export class MwsSummaryWidgetService {
  private readonly api = inject(MwsApiService);
  private readonly clients = inject(DEVICE_CLIENTS);
  private readonly mws = inject(DEVICE_MWS);
  private readonly controllerName = inject(MWS_WIDGET_CONTROLLER_NAME, {optional: true});
  private readonly destroyRef = inject(DestroyRef);
  private readonly stateValue = signal<MwsSummaryWidgetState>({kind: 'loading'});
  public readonly state = this.stateValue.asReadonly();
  private mwsSub: Subscription | null = null;
  private clientsSub: Subscription | null = null;
  private snapshot: MwsSnapshot | null = null;
  private support: MwsSupport = {kind: 'unknown'};
  private mwsError: MwsReadError | null = null;
  private clientsState: ClientsState | null = null;

  public constructor() {
    this.destroyRef.onDestroy(() => this.stop());
  }

  public start(): void {
    this.stop();

    if (this.mws === undefined) {
      this.stateValue.set({kind: 'error'});

      return;
    }

    this.stateValue.set({kind: 'loading'});

    this.snapshot = null;
    this.support = {kind: 'unknown'};
    this.mwsError = null;
    this.clientsState = null;

    this.mwsSub = this.mws.watch({intervalMs: MWS_WIDGET_POLL_INTERVAL_MS}).subscribe((state) => {
      this.snapshot = state.snapshot;
      this.support = state.support;
      this.mwsError = state.error;

      // The client list is watched from the first state on, not from the first answer: the two shared reads then
      // start together and fall into one device request on every tick.
      if (this.support.kind === 'not-controller') {
        this.stopClients();
      } else {
        this.watchClients();
      }

      this.publish();
    });
  }

  private stopClients(): void {
    this.clientsSub?.unsubscribe();

    this.clientsSub = null;
    this.clientsState = null;
  }

  private watchClients(): void {
    if (this.clientsSub !== null) {
      return;
    }

    this.clientsSub = this.clients.watch({intervalMs: MWS_WIDGET_POLL_INTERVAL_MS}).subscribe((state) => {
      this.clientsState = state;

      this.publish();
    });
  }

  private publish(): void {
    if (this.mwsError !== null && this.mwsError.code !== 'UNSUPPORTED') {
      this.stateValue.set({kind: 'error'});

      return;
    }

    if (this.clientsState !== null && this.clientsState.error !== null) {
      this.stateValue.set({kind: 'error'});

      return;
    }

    const clients = this.clientsState;

    if (this.support.kind === 'not-controller' || this.mwsError?.code === 'UNSUPPORTED') {
      this.stateValue.set({kind: 'empty'});

      return;
    }

    if (this.snapshot === null || !clients?.snapshot) {
      this.stateValue.set({kind: 'loading'});

      return;
    }

    this.stateValue.set(
      summarizeMwsWidget(mwsNodes(this.snapshot), this.api.showDeviceList(), this.controllerName),
    );
  }

  private stop(): void {
    this.mwsSub?.unsubscribe();

    this.mwsSub = null;

    this.stopClients();
  }
}
