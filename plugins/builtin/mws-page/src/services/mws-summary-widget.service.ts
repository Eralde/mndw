import {DestroyRef, Injectable, InjectionToken, inject, signal} from '@angular/core';
import type {ClientsState} from '@mndw/sdk';
import {MwsApiService, type MwsMemberResult} from '../api/mws-api.service';
import {type MwsWidgetSummary, summarizeMwsWidget} from '../domain/mws/widget-summary';
import {DEVICE_CLIENTS} from '../tokens';
import {type Subscription, catchError, exhaustMap, filter, fromEvent, map, merge, of, timer} from 'rxjs';

export const MWS_WIDGET_HAS_COMPONENT = new InjectionToken<boolean>('MWS_WIDGET_HAS_COMPONENT');
export const MWS_WIDGET_CONTROLLER_NAME = new InjectionToken<string>('MWS_WIDGET_CONTROLLER_NAME');
export const MWS_WIDGET_POLL_INTERVAL_MS = 15_000;

export type MwsSummaryWidgetState =
  | {readonly kind: 'loading'}
  | {readonly kind: 'empty'}
  | {readonly kind: 'error'}
  | {readonly kind: 'ready'; readonly summary: MwsWidgetSummary};

type MemberOutcome = {readonly ok: true; readonly result: MwsMemberResult} | {readonly ok: false};

@Injectable()
export class MwsSummaryWidgetService {
  private readonly api = inject(MwsApiService);
  private readonly clients = inject(DEVICE_CLIENTS);
  private readonly hasComponent = inject(MWS_WIDGET_HAS_COMPONENT);
  private readonly controllerName = inject(MWS_WIDGET_CONTROLLER_NAME, {optional: true});
  private readonly destroyRef = inject(DestroyRef);
  private readonly stateValue = signal<MwsSummaryWidgetState>({kind: 'loading'});
  public readonly state = this.stateValue.asReadonly();
  private pollSub: Subscription | null = null;
  private clientsSub: Subscription | null = null;
  private members: MwsMemberResult | null = null;
  private membersError = false;
  private clientsState: ClientsState | null = null;

  public constructor() {
    this.destroyRef.onDestroy(() => this.stop());
  }

  public start(): void {
    this.stop();

    if (!this.hasComponent) {
      this.stateValue.set({kind: 'empty'});

      return;
    }

    this.stateValue.set({kind: 'loading'});

    this.members = null;
    this.membersError = false;
    this.clientsState = null;

    const visible$ = fromEvent(document, 'visibilitychange').pipe(filter(() => !document.hidden));

    this.clientsSub = this.clients.watch({intervalMs: MWS_WIDGET_POLL_INTERVAL_MS}).subscribe((state) => {
      this.clientsState = state;

      this.publish();
    });
    this.pollSub = merge(timer(0, MWS_WIDGET_POLL_INTERVAL_MS), visible$)
      .pipe(
        filter(() => !document.hidden),
        exhaustMap(() =>
          this.api.showMwsMember().pipe(
            map((result): MemberOutcome => ({ok: true, result})),
            catchError(() => of<MemberOutcome>({ok: false})),
          )
        ),
      )
      .subscribe((outcome) => {
        if (outcome.ok) {
          this.members = outcome.result;
          this.membersError = false;
        } else {
          this.membersError = true;
        }

        this.publish();
      });
  }

  private publish(): void {
    if (this.membersError || (this.clientsState !== null && this.clientsState.error !== null)) {
      this.stateValue.set({kind: 'error'});

      return;
    }

    const members = this.members;
    const clients = this.clientsState;

    if (members === null || !clients?.snapshot) {
      this.stateValue.set({kind: 'loading'});

      return;
    }

    if (members.kind === 'unsupported') {
      this.stateValue.set({kind: 'empty'});

      return;
    }

    this.stateValue.set(
      summarizeMwsWidget(members.members, this.api.showDeviceList(), this.controllerName),
    );
  }

  private stop(): void {
    this.pollSub?.unsubscribe();

    this.pollSub = null;

    this.clientsSub?.unsubscribe();

    this.clientsSub = null;
  }
}
