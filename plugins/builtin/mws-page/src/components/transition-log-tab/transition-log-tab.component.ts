import {NgTemplateOutlet} from '@angular/common';
import {
  ApplicationRef,
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  type OnChanges,
  type OnDestroy,
  type SimpleChanges,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import type {OverlaySession} from '@mndw/sdk';
import {type Column, type MndwSortChangeDetail, type SortState, column} from '@mndw/ui';
import type {Subscription} from 'rxjs';
import {MwsApiService} from '../../api/mws-api.service';
import {transitionLogCsv} from '../../domain/transition-log/transition-log-csv';
import {filterTransitionLog} from '../../domain/transition-log/transition-log-filters';
import {
  nameTransitionLogEntry,
  sameTransitionLogNames,
  transitionLogNames,
} from '../../domain/transition-log/transition-log-names';
import {newestTransitionLogFirst, sortTransitionLog} from '../../domain/transition-log/transition-log-order';
import type {TransitionEventType, TransitionLogEntry} from '../../domain/transition-log/transition-log.types';
import {nodeEditInterfaceEntries} from '../../api/node-edit-state';
import {MwsDataService} from '../../services/mws-data.service';
import {openTransitionLogFilters} from '../../open-transition-log-filters';
import {DEVICE_INTERFACES, OVERLAY, TRANSLATOR} from '../../tokens';
import {narrowView} from '../narrow-view';
import {type TransitionLogCellText, twoLineCell} from './transition-log-cells';
import {TransitionLogFilterState} from './transition-log-filter-state';
import {EVENT_TYPE_LABELS, TransitionLogFiltersComponent} from './transition-log-filters.component';
import {captureEntryAnchor, restoreEntryAnchor} from './transition-log-scroll';

/** The two-line entries of the phone layout are slow to redraw in Safari, so a phone shows the log in steps. */
export const PHONE_ENTRY_STEP = 200;

const DASH = '—';

/** How long a `show interface` read of the host stays good for the access point addresses. */
const ACCESS_POINTS_MAX_AGE_MS = 60_000;

@Component({
  selector: 'mws-transition-log-tab',
  standalone: true,
  templateUrl: './transition-log-tab.component.html',
  styleUrls: ['./transition-log-tab.component.scss'],
  imports: [NgTemplateOutlet, TransitionLogFiltersComponent],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  host: {'[class.compact]': 'compact()'},
})
export class TransitionLogTabComponent implements OnChanges, OnDestroy {
  private readonly api = inject(MwsApiService);
  private readonly data = inject(MwsDataService, {optional: true});
  private readonly translator = inject(TRANSLATOR);
  private readonly overlay = inject(OVERLAY, {optional: true});
  private readonly interfaces = inject(DEVICE_INTERFACES, {optional: true});
  private readonly appRef = inject(ApplicationRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly scroller = viewChild<ElementRef<HTMLElement>>('entries');

  public readonly active = input(false);
  /** True while the log is narrow enough for the phone layout: the width the tables of this page switch at. */
  public readonly compact = narrowView();

  protected readonly filtersOpen = signal(false);
  /** The values of the filters; the panel in the page and the window of a phone edit this one object. */
  protected readonly filterState = new TransitionLogFilterState(() => this.onFiltersChanged());
  /** True while a finger is on the list: its rows then stay as they are, so nothing moves under the finger. */
  private readonly touching = signal(false);
  private filtersWindow: OverlaySession | null = null;
  protected readonly sort = signal<SortState | null>(null);
  protected readonly phoneEntryLimit = signal(PHONE_ENTRY_STEP);
  /** Said by the status region after the person changes a filter; new entries never change it. */
  protected readonly announcement = signal('');
  protected streamError = '';
  /** The entries as the device wrote them: addresses. The names are put on when they are shown. */
  protected readonly entries = signal(new Map<string, TransitionLogEntry>());
  /** The addresses of the controller's own access points, read when the log starts. */
  private readonly accessPoints = signal<readonly string[]>([]);
  /** Changes only when a name does, so a poll that brings the same names leaves the list alone. */
  private readonly names = computed(
    () => transitionLogNames(this.data?.roots() ?? [], this.accessPoints(), this.data?.offlineClients() ?? []),
    {equal: sameTransitionLogNames},
  );

  protected readonly activeFilterCount = this.filterState.activeCount;
  /** Every entry that matches the filters, newest first. The count and the CSV file cover all of them. */
  private readonly matchingEntries = computed(() => {
    const names = this.names();
    const named = [...this.entries().values()].map((entry) => nameTransitionLogEntry(entry, names));

    return newestTransitionLogFirst(filterTransitionLog(named, this.filterState.filters()));
  });
  /** The sort the person chose, unless the layout in use has no such column: then nothing shows it or clears it. */
  protected readonly activeSort = computed(() => {
    const sort = this.sort();
    const columns = this.compact() ? this.compactColumns : this.columns;

    return sort !== null && columns.some((candidate) => candidate.id === sort.columnId) ? sort : null;
  });
  /** Every matching entry in the order the person chose. */
  public readonly visibleEntries = computed(() => sortTransitionLog(this.matchingEntries(), this.activeSort()));
  /** What the table shows: all of them, or on a phone the first ones of that order, up to the limit. */
  private readonly entriesInView = computed(() =>
    this.compact() ? this.visibleEntries().slice(0, this.phoneEntryLimit()) : this.visibleEntries()
  );
  protected readonly shownEntries = linkedSignal<{rows: TransitionLogEntry[]; touching: boolean}, TransitionLogEntry[]>(
    {
      source: () => ({rows: this.entriesInView(), touching: this.touching()}),
      computation: (source, previous) => (source.touching && previous !== undefined ? previous.value : source.rows),
    },
  );
  protected readonly hasMoreEntries = computed(
    () => this.compact() && this.visibleEntries().length > this.phoneEntryLimit(),
  );
  protected readonly allTypesOff = computed(() => this.filterState.selectedEventTypes().length === 0);
  protected readonly emptyLabel = computed(() => {
    if (this.entries().size === 0) {
      return this.t('transition-log.empty');
    }

    return this.allTypesOff() ? this.t('transition-log.types-off') : this.t('transition-log.no-match');
  });

  protected readonly columns = [
    column<TransitionLogEntry>()({
      id: 'timestamp',
      label: this.t('transition-log.time'),
      accessor: (row) => this.formatTimestamp(row.timestamp),
      sortable: true,
    }),
    column<TransitionLogEntry>()({
      id: 'client',
      label: this.t('transition-log.client'),
      accessor: 'client',
      sortable: true,
    }),
    column<TransitionLogEntry>()({
      id: 'from',
      label: this.t('transition-log.source'),
      accessor: (row) => row.from ?? DASH,
      sortable: true,
    }),
    column<TransitionLogEntry>()({
      id: 'to',
      label: this.t('transition-log.target'),
      accessor: (row) => row.to ?? DASH,
      sortable: true,
    }),
    column<TransitionLogEntry>()({
      id: 'eventType',
      label: this.t('transition-log.event-type'),
      accessor: (row) => this.eventLabel(row.eventType),
    }),
  ] as Column<unknown>[];

  /** The phone layout: client and what happened on the first column, time and date on the second. */
  protected readonly compactColumns = [
    column<TransitionLogEntry>()({
      id: 'client',
      label: this.t('transition-log.client'),
      accessor: 'client',
      sortable: true,
      renderer: twoLineCell((row) => this.clientCellText(row)),
    }),
    column<TransitionLogEntry>()({
      id: 'timestamp',
      label: this.t('transition-log.time'),
      accessor: 'timestamp',
      sortable: true,
      align: 'end',
      width: '6.5rem',
      renderer: twoLineCell((row) => ({
        first: new Date(row.timestamp).toLocaleTimeString(),
        second: new Date(row.timestamp).toLocaleDateString(),
      })),
    }),
  ] as Column<unknown>[];

  private streamSubscription: Subscription | null = null;
  private streamProcess: {abort: () => boolean} | null = null;
  private accessPointsRead: AbortController | null = null;

  constructor() {
    // The window is for a phone only and belongs to the tab: leaving the tab or widening the screen closes it. On a
    // wide screen the same filters are in the panel, so the panel opens in its place.
    effect(() => {
      const compact = this.compact();
      const active = this.active();

      untracked(() => {
        if (this.filtersWindow === null || (compact && active)) {
          return;
        }

        if (!compact) {
          this.filtersOpen.set(true);
        }

        this.closeFiltersWindow();
      });
    });

    effect((onCleanup) => {
      const list = this.scroller()?.nativeElement;

      if (list === undefined) {
        return;
      }

      const down = (): void => this.touching.set(true);
      const up = (): void => this.touching.set(false);

      list.addEventListener('touchstart', down, {passive: true});
      list.addEventListener('touchend', up, {passive: true});
      list.addEventListener('touchcancel', up, {passive: true});

      onCleanup(() => {
        list.removeEventListener('touchstart', down);
        list.removeEventListener('touchend', up);
        list.removeEventListener('touchcancel', up);

        this.touching.set(false);
      });
    });

    // Runs before the table draws the new rows, while it still shows the old ones.
    effect(() => {
      this.shownEntries();

      untracked(() => this.keepReaderPlace());
    });
  }

  public ngOnChanges(changes: SimpleChanges): void {
    if (!changes.active) {
      return;
    }

    if (this.active()) {
      this.startStream();
    } else {
      this.stopStream();
    }
  }

  public ngOnDestroy(): void {
    this.closeFiltersWindow();
    this.stopStream();
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected eventLabel(type: TransitionEventType): string {
    return this.t(EVENT_TYPE_LABELS[type]);
  }

  protected formatTimestamp(timestamp: number): string {
    return new Date(timestamp).toLocaleString();
  }

  protected filtersLabel(): string {
    const count = this.activeFilterCount();

    return count === 0 ? this.t('transition-log.filters') : this.t('transition-log.filters-active', {count});
  }

  protected countLabel(): string {
    const values = {shown: this.visibleEntries().length, total: this.entries().size};

    return this.t(this.compact() ? 'transition-log.showing-short' : 'transition-log.showing', values);
  }

  protected toggleFilters(): void {
    if (!this.compact()) {
      this.filtersOpen.update((open) => !open);

      return;
    }

    this.openFiltersWindow();
  }

  /** Clears every filter. The reset button leaves the page, so the focus goes to the button that is always there. */
  protected resetFilters(): void {
    this.focusFiltersButton();

    this.filterState.reset();
  }

  protected onSortChange(event: Event): void {
    this.scrollListToTop();

    this.sort.set((event as CustomEvent<MndwSortChangeDetail>).detail.sort);
  }

  protected showMore(): void {
    this.phoneEntryLimit.update((limit) => limit + PHONE_ENTRY_STEP);

    // The button leaves when nothing is left to show; the focus then goes to the spot it stood on.
    if (this.visibleEntries().length <= this.phoneEntryLimit()) {
      this.host.querySelector<HTMLElement>('.more')?.focus({preventScroll: true});
    }
  }

  protected downloadCsv(): void {
    const blob = new Blob([transitionLogCsv(this.visibleEntries())], {type: 'text/csv;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');

    anchor.href = url;
    anchor.download = 'mws-transition-log.csv';

    anchor.click();
    URL.revokeObjectURL(url);
  }

  private openFiltersWindow(): void {
    if (this.overlay === null || this.filtersWindow !== null) {
      return;
    }

    const session = openTransitionLogFilters(
      this.overlay,
      this.appRef,
      this.t('transition-log.filters'),
      this.filterState,
      () => this.countLabel(),
      () => this.announcement(),
    );

    this.filtersWindow = session;

    void session.closed.then(() => {
      // The tab closed it itself, and the focus stays where the person went.
      if (this.filtersWindow !== session) {
        return;
      }

      this.filtersWindow = null;

      // Safari does not focus a button that was tapped, so the host has nothing to hand the focus back to.
      if (document.activeElement === document.body) {
        this.focusFiltersButton();
      }
    });
  }

  private closeFiltersWindow(): void {
    const session = this.filtersWindow;

    if (session === null) {
      return;
    }

    this.filtersWindow = null;

    session.close();
  }

  private focusFiltersButton(): void {
    this.host.querySelector<HTMLElement>('[data-action="toggle-filters"]')?.focus();
  }

  /**
   * The new order or the new filters start at the newest entry, not at the place the old list was left. The person's
   * own change also ends a hold whose `touchend` never came.
   */
  private scrollListToTop(): void {
    this.touching.set(false);

    const list = this.scroller()?.nativeElement;

    if (list !== undefined) {
      list.scrollTop = 0;
    }
  }

  /** Entries that arrive or leave above the reader must not move what the reader is looking at. */
  private keepReaderPlace(): void {
    const list = this.scroller()?.nativeElement;
    const table = list?.querySelector<HTMLElement & {updateComplete?: Promise<unknown>}>('mndw-table') ?? null;

    if (list === undefined || table === null) {
      return;
    }

    const anchor = captureEntryAnchor(list, table);

    if (anchor === null) {
      return;
    }

    // The table draws on a microtask of its own, queued after this one, so waiting for it comes first.
    void Promise.resolve()
      .then(() => table.updateComplete)
      .then(() => restoreEntryAnchor(list, table, anchor));
  }

  private onFiltersChanged(): void {
    this.scrollListToTop();

    this.announceCount();
  }

  private announceCount(): void {
    const values = {shown: this.visibleEntries().length, total: this.entries().size};

    this.announcement.set(this.t('transition-log.showing', values));
  }

  private clientCellText(row: TransitionLogEntry): TransitionLogCellText {
    const label = this.eventLabel(row.eventType);

    if (row.eventType === 'connected') {
      return {first: row.client, second: `${label}: ${row.to ?? DASH}`};
    }

    if (row.eventType === 'left') {
      return {first: row.client, second: `${label}: ${row.from ?? DASH}`};
    }

    const from = row.from ?? DASH;
    const to = row.to ?? DASH;
    const suffix = row.eventType === 'transition' ? '' : ` · ${label}`;

    return {
      first: row.client,
      second: `${from} → ${to}${suffix}`,
      secondSpoken: `${this.t('transition-log.move-spoken', {from, to})}${suffix}`,
    };
  }

  private startStream(): void {
    if (this.streamSubscription !== null) {
      return;
    }

    this.streamError = '';

    const stream = this.api.startTransitionLogStream();

    void this.readAccessPoints();

    this.streamProcess = stream.process;

    this.streamSubscription = stream.data$.subscribe({
      next: (entries) => {
        const before = this.visibleEntries().length;

        this.entries.update((current) => {
          const next = new Map(current);

          for (const entry of entries) {
            next.set(entry.id, entry);
          }

          return next;
        });

        // Away from the top, the entries that arrive push the last ones out of a full list, and the place of the
        // reader could not be put back. So the list grows by as many as arrived.
        if ((this.scroller()?.nativeElement.scrollTop ?? 0) > 1) {
          this.phoneEntryLimit.update((limit) => limit + this.visibleEntries().length - before);
        }
      },
      error: (error: unknown) => {
        this.streamError = error instanceof Error ? error.message : this.t('transition-log.stream-failed');
        this.streamSubscription = null;
      },
    });
  }

  private stopStream(): void {
    this.accessPointsRead?.abort();

    this.accessPointsRead = null;

    this.streamSubscription?.unsubscribe();

    this.streamSubscription = null;

    if (this.streamProcess !== null) {
      this.streamProcess.abort();

      this.streamProcess = null;
    }
  }

  /** Every access point of the controller (each band, each segment) has an address of its own, and the log uses it. */
  private async readAccessPoints(): Promise<void> {
    if (this.interfaces === null) {
      return;
    }

    const read = new AbortController();

    this.accessPointsRead = read;

    try {
      const replies = await this.interfaces.refresh({maxAgeMs: ACCESS_POINTS_MAX_AGE_MS, signal: read.signal});

      this.accessPoints.set(
        nodeEditInterfaceEntries(replies.show).flatMap(({id, source}) =>
          /\/AccessPoint\d+$/.test(id) && typeof source.mac === 'string' && source.mac !== '' ? [source.mac] : []
        ),
      );
    } catch {
      // The log then names only the nodes and clients it knows by their own address, as before.
    }
  }
}
