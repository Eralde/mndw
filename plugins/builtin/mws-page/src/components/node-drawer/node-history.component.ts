import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  Injector,
  type OnDestroy,
  type OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import type {MndwAccordionToggleDetail} from '@mndw/ui';
import type {ParentEvent} from '../../api/parent-history-api';
import {computeParentHints} from '../../domain/mws/parent-hints';
import {nodeNameOrMac, nodeNamesByMac, parentHintText} from '../../domain/mws/parent-hint-text';
import type {MwsNode} from '../../domain/mws/mws.types';
import {formatRssi} from '../../format';
import {MwsDataService} from '../../services/mws-data.service';
import {extraFeaturesSettingsTarget} from '../../services/mwsd-status.service';
import {ParentHistoryService} from '../../services/parent-history.service';
import {HOST_NAVIGATION, TRANSLATOR} from '../../tokens';

/** How many events the section lists before "Show all". */
export const HISTORY_VISIBLE_EVENTS = 10;

const EVENT_TIME: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
};
const SINCE_DATE: Intl.DateTimeFormatOptions = {dateStyle: 'medium'};

let nextHeadingId = 0;

interface EventRow {
  readonly key: string;
  readonly iso: string;
  readonly time: string;
  readonly text: string;
  readonly detail: string | null;
}

interface CurrentParent {
  readonly iso: string;
  readonly text: string;
}

interface ReadyView {
  readonly kind: 'ready';
  readonly current: CurrentParent | null;
  readonly hints: readonly string[];
  readonly rows: readonly EventRow[];
  /** How many changes are recorded for the extender, whatever "Show all" has revealed. */
  readonly total: number;
  readonly hasMore: boolean;
  readonly sinceDate: string;
}

type HistoryView =
  | {readonly kind: 'needs-extra'}
  | {readonly kind: 'starting'}
  | {readonly kind: 'failed'}
  | ReadyView;

/**
 * The drawer's "Connection history" section for an extender: where it connects now and since when, a hint when it may
 * have picked a weaker connection, and the recorded changes, which are folded until the user opens them. The history
 * is read from `mwsd` while the section is on screen, so it exists only with extra features on. The controller never
 * gets this section.
 */
@Component({
  selector: 'mws-node-history',
  standalone: true,
  templateUrl: './node-history.component.html',
  styleUrls: ['./node-history.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class NodeHistoryComponent implements OnInit, OnDestroy {
  private readonly translator = inject(TRANSLATOR);
  private readonly data = inject(MwsDataService);
  private readonly history = inject(ParentHistoryService);
  private readonly navigation = inject(HOST_NAVIGATION);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  private releaseLease: (() => void) | null = null;

  public readonly node = input.required<MwsNode>();

  protected readonly headingId = `node-history-title-${nextHeadingId++}`;
  protected readonly expanded = signal(false);
  /**
   * Whether the list of changes is unfolded. It lives here and not in the element, so a refresh of the data, which may
   * re-create the list, neither closes nor opens it.
   */
  protected readonly listOpen = signal(false);
  protected readonly view = computed<HistoryView>(() => {
    const status = this.history.status();
    const history = this.history.history();

    if (status === 'extra-features-off') {
      return {kind: 'needs-extra'};
    }

    // `mwsd` is running but has no history to give (it could not read the controller): that is not a setup problem,
    // and a new read may work.
    if (history?.state === 'unavailable') {
      return {kind: 'failed'};
    }

    if (history === null) {
      return status === 'error' ? {kind: 'failed'} : {kind: 'starting'};
    }

    if (history.state === 'starting' || history.since === null) {
      return {kind: 'starting'};
    }

    return this.readyView(history.since);
  });
  /** The last read failed while an older history is still shown (and the section is not already telling "off"). */
  protected readonly staleFailure = computed(() => {
    return this.history.status() === 'error' && this.history.history() !== null
      && this.view().kind !== 'needs-extra' && this.view().kind !== 'failed';
  });
  /**
   * What the history records about the node, as the page sees it now: the connection state, online or not, and the
   * parent. A change of it means a new line may have been recorded.
   */
  private readonly nodeState = computed(() => {
    const node = this.node();

    return [node.connectionState ?? '', node.isOnline ? 'online' : 'offline', node.parent?.node.mac ?? ''].join('|');
  });
  protected readonly settingsHref = computed(() =>
    this.navigation.href(extraFeaturesSettingsTarget(this.data.extraFeaturesSetupReasons()))
  );

  public constructor() {
    let seenState = false;

    // `nodeState` only changes when the recorded state does, so every later run of the effect is a change.
    effect(() => {
      this.nodeState();

      if (seenState) {
        untracked(() => this.history.nodeChanged());
      }

      seenState = true;
    });

    let failedBefore = false;

    effect(() => {
      const failed = this.view().kind === 'failed' || this.staleFailure();

      // A successful Retry removes the focused button; the focus would fall to the page, so it goes to the heading.
      if (failedBefore && !failed) {
        afterNextRender(
          () => {
            const active = document.activeElement;

            if (active === null || active === document.body) {
              this.host.nativeElement.querySelector<HTMLElement>(`[id="${this.headingId}"]`)?.focus();
            }
          },
          {injector: this.injector},
        );
      }

      failedBefore = failed;
    });
  }

  public ngOnInit(): void {
    this.releaseLease = this.history.watch('drawer');
  }

  public ngOnDestroy(): void {
    this.releaseLease?.();

    this.releaseLease = null;
  }

  protected retry(): void {
    this.history.refresh();
  }

  protected onListToggle(event: Event): void {
    this.listOpen.set((event as CustomEvent<MndwAccordionToggleDetail>).detail.open);
  }

  protected showAll(): void {
    this.expanded.set(true);

    // The button is gone once everything is listed, so the focus moves to the first event it revealed.
    afterNextRender(
      () => {
        this.host.nativeElement
          .querySelector<HTMLElement>(`[data-event-index="${HISTORY_VISIBLE_EVENTS}"]`)
          ?.focus();
      },
      {injector: this.injector},
    );
  }

  protected openSettings(event: Event): void {
    if (this.navigation.navigate(extraFeaturesSettingsTarget(this.data.extraFeaturesSetupReasons()))) {
      event.preventDefault();
    }
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  /** The sentence ends with the date, and a date may end with a dot of its own ("10 дек. 2026 г."): one dot is enough. */
  protected noChangesText(date: string): string {
    const text = this.t('history.no-changes', {date});

    return text.endsWith('..') ? text.slice(0, -1) : text;
  }

  private readyView(since: number): ReadyView {
    const history = this.history.history();
    const node = this.node();
    const roots = this.data.roots();
    const names = nodeNamesByMac(roots);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const hints = computeParentHints(roots, history, nowSeconds).get(node.mac) ?? [];
    const nodeHistory = history?.nodes.get(node.mac);
    const events = (history?.events ?? [])
      .filter((event) => event.mac === node.mac)
      .reverse()
      .sort((a, b) => b.t - a.t);
    const shown = this.expanded() ? events : events.slice(0, HISTORY_VISIBLE_EVENTS);
    const parent = nodeHistory?.parent ?? null;

    return {
      kind: 'ready',
      current: parent === null || nodeHistory === undefined || nodeHistory.since === 0
        ? null
        : {
          iso: this.iso(nodeHistory.since),
          text: this.t(
            'history.current',
            {
              node: nodeNameOrMac(names, parent),
              time: this.translator.formatDate(new Date(nodeHistory.since * 1000), EVENT_TIME),
            },
          ),
        },
      hints: hints.map((hint) => parentHintText(hint, names, this.translator)),
      rows: this.eventRows(shown, names),
      total: events.length,
      hasMore: events.length > shown.length,
      sinceDate: this.translator.formatDate(new Date(since * 1000), SINCE_DATE),
    };
  }

  /** The key does not hold the position, so a new event at the top does not re-render (and unfocus) the rows. */
  private eventRows(events: readonly ParentEvent[], names: ReadonlyMap<string, string>): EventRow[] {
    const seen = new Map<string, number>();

    return events.map((event) => {
      const base = `${event.t}-${event.kind}-${event.to ?? ''}`;
      const occurrence = seen.get(base) ?? 0;

      seen.set(base, occurrence + 1);

      return this.eventRow(event, `${base}-${occurrence}`, names);
    });
  }

  private eventRow(event: ParentEvent, key: string, names: ReadonlyMap<string, string>): EventRow {
    const peer = nodeNameOrMac(names, event.to);

    return {
      key,
      iso: this.iso(event.t),
      time: this.translator.formatDate(new Date(event.t * 1000), EVENT_TIME),
      text: this.t(`history.event-${event.kind}`, {node: peer}),
      detail: this.eventDetail(event),
    };
  }

  private eventDetail(event: ParentEvent): string | null {
    if (event.kind === 'offline') {
      return null;
    }

    if (event.link.type === 'wired') {
      return this.t('history.cable');
    }

    return event.link.rssi === null ? null : formatRssi(this.translator, event.link.rssi);
  }

  private iso(seconds: number): string {
    return new Date(seconds * 1000).toISOString();
  }
}
