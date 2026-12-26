import {DestroyRef, Injectable, InjectionToken, inject, signal} from '@angular/core';
import {MwsApiService, type MwsMemberResult} from '../api/mws-api.service';
import {type MwsWidgetSummary, summarizeMwsWidget} from '../domain/mws/widget-summary';
import type {DeviceHostRecord} from '../api/rci.types';
import {type Subscription, catchError, exhaustMap, filter, forkJoin, fromEvent, map, merge, of, timer} from 'rxjs';

export const MWS_WIDGET_HAS_COMPONENT = new InjectionToken<boolean>('MWS_WIDGET_HAS_COMPONENT');
export const MWS_WIDGET_CONTROLLER_NAME = new InjectionToken<string>('MWS_WIDGET_CONTROLLER_NAME');
export const MWS_WIDGET_POLL_INTERVAL_MS = 15_000;

export type MwsSummaryWidgetState =
  | {readonly kind: 'loading'}
  | {readonly kind: 'empty'}
  | {readonly kind: 'error'}
  | {readonly kind: 'ready'; readonly summary: MwsWidgetSummary};

type PollResult = MwsSummaryWidgetState;

@Injectable()
export class MwsSummaryWidgetService {
  private readonly api = inject(MwsApiService);
  private readonly hasComponent = inject(MWS_WIDGET_HAS_COMPONENT);
  private readonly controllerName = inject(MWS_WIDGET_CONTROLLER_NAME, {optional: true});
  private readonly destroyRef = inject(DestroyRef);
  private readonly stateValue = signal<MwsSummaryWidgetState>({kind: 'loading'});
  public readonly state = this.stateValue.asReadonly();
  private pollSub: Subscription | null = null;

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

    const visible$ = fromEvent(document, 'visibilitychange').pipe(filter(() => !document.hidden));

    this.pollSub = merge(timer(0, MWS_WIDGET_POLL_INTERVAL_MS), visible$)
      .pipe(
        filter(() => !document.hidden),
        exhaustMap(() =>
          forkJoin({members: this.api.showMwsMember(), clients: this.api.showDeviceList()})
            .pipe(
              map(({members, clients}): PollResult => this.toState(members, clients)),
              catchError(() => of<PollResult>({kind: 'error'})),
            )
        ),
      )
      .subscribe((state) => this.stateValue.set(state));
  }

  private toState(members: MwsMemberResult, clients: DeviceHostRecord[]): PollResult {
    if (members.kind === 'unsupported') {
      return {kind: 'empty'};
    }

    return summarizeMwsWidget(members.members, clients, this.controllerName);
  }

  private stop(): void {
    this.pollSub?.unsubscribe();

    this.pollSub = null;
  }
}
