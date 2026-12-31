import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  type OnChanges,
  type OnDestroy,
  type OnInit,
  type SimpleChanges,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import {
  type Column,
  type MndwInput,
  type MndwSelect,
  type MndwSortChangeDetail,
  type SortState,
  column,
} from '@mndw/ui';
import type {Subscription} from 'rxjs';
import {MwsApiService} from '../../api/mws-api.service';
import {transitionLogCsv} from '../../domain/transition-log/transition-log-csv';
import {
  ALL_TRANSITION_EVENT_TYPES,
  type TransitionLogFilters,
  countActiveTransitionLogFilters,
  filterTransitionLog,
} from '../../domain/transition-log/transition-log-filters';
import {newestTransitionLogFirst, sortTransitionLog} from '../../domain/transition-log/transition-log-order';
import type {TransitionEventType, TransitionLogEntry} from '../../domain/transition-log/transition-log.types';
import {MwsDataService} from '../../services/mws-data.service';
import {TRANSLATOR} from '../../tokens';
import {type TransitionLogCellText, twoLineCell} from './transition-log-cells';

const EVENT_TYPE_LABELS: Record<TransitionEventType, string> = {
  'connected': 'transition-log.connected',
  'left': 'transition-log.left',
  'transition': 'transition-log.transition',
  'pmk-cache': 'transition-log.pmk-cache',
  'fast-transition': 'transition-log.fast-transition',
};

/** The two-line entries of the phone layout are slow to redraw in Safari, so a phone shows the log in steps. */
export const PHONE_ENTRY_STEP = 200;

/** The width, in rem, under which the log uses the phone layout. The tables of this page use the same. */
const PHONE_BREAKPOINT_REM = 40;

const DASH = '—';

@Component({
  selector: 'mws-transition-log-tab',
  standalone: true,
  templateUrl: './transition-log-tab.component.html',
  styleUrls: ['./transition-log-tab.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class TransitionLogTabComponent implements OnInit, OnChanges, OnDestroy {
  private readonly api = inject(MwsApiService);
  private readonly data = inject(MwsDataService, {optional: true});
  private readonly translator = inject(TRANSLATOR);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private compactObserver: ResizeObserver | null = null;

  public readonly active = input(false);
  /** True while the log is narrow enough for the phone layout. */
  public readonly compact = signal(false);

  protected readonly eventTypes = ALL_TRANSITION_EVENT_TYPES;
  protected readonly filtersOpen = signal(false);
  protected readonly selectedEventTypes = signal<readonly TransitionEventType[]>(ALL_TRANSITION_EVENT_TYPES);
  protected readonly clientFilter = signal('');
  protected readonly sourceFilter = signal('');
  protected readonly targetFilter = signal('');
  protected readonly currentSince = signal<number | null>(null);
  protected readonly sort = signal<SortState | null>(null);
  protected readonly phoneEntryLimit = signal(PHONE_ENTRY_STEP);
  /** Said by the status region after the person changes a filter; new entries never change it. */
  protected readonly announcement = signal('');
  protected streamError = '';
  protected readonly entries = signal(new Map<string, TransitionLogEntry>());

  protected readonly filters = computed<TransitionLogFilters>(() => ({
    eventTypes: this.selectedEventTypes(),
    client: this.clientFilter(),
    source: this.sourceFilter(),
    target: this.targetFilter(),
    currentSince: this.currentSince(),
  }));
  protected readonly activeFilterCount = computed(() => countActiveTransitionLogFilters(this.filters()));
  /** Every entry that matches the filters, newest first. The count and the CSV file cover all of them. */
  private readonly matchingEntries = computed(() =>
    newestTransitionLogFirst(filterTransitionLog([...this.entries().values()], this.filters()))
  );
  /** The sort the person chose, unless the layout in use has no such column: then nothing shows it or clears it. */
  protected readonly activeSort = computed(() => {
    const sort = this.sort();
    const columns = this.compact() ? this.compactColumns : this.columns;

    return sort !== null && columns.some((candidate) => candidate.id === sort.columnId) ? sort : null;
  });
  /** Every matching entry in the order the person chose. */
  public readonly visibleEntries = computed(() => sortTransitionLog(this.matchingEntries(), this.activeSort()));
  /** What the table shows: all of them, or on a phone the first ones of that order, up to the limit. */
  protected readonly shownEntries = computed(() =>
    this.compact() ? this.visibleEntries().slice(0, this.phoneEntryLimit()) : this.visibleEntries()
  );
  protected readonly hasMoreEntries = computed(
    () => this.compact() && this.visibleEntries().length > this.phoneEntryLimit(),
  );
  protected readonly allTypesOff = computed(() => this.selectedEventTypes().length === 0);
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

  public ngOnInit(): void {
    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const breakpoint = PHONE_BREAKPOINT_REM * (rootFontSize > 0 ? rootFontSize : 16);

    this.compactObserver = new ResizeObserver((observed) => {
      for (const entry of observed) {
        // A hidden tab panel reports a width of 0; keep the layout it had, or each visit would rebuild every row twice.
        if (entry.target === this.host && entry.contentRect.width > 0) {
          this.compact.set(entry.contentRect.width < breakpoint);
        }
      }
    });

    this.compactObserver.observe(this.host);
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
    this.compactObserver?.disconnect();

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

  protected isEventTypeSelected(type: TransitionEventType): boolean {
    return this.selectedEventTypes().includes(type);
  }

  protected toggleFilters(): void {
    this.filtersOpen.update((open) => !open);
  }

  protected toggleEventType(type: TransitionEventType): void {
    this.selectedEventTypes.update((types) =>
      types.includes(type) ? types.filter((entry) => entry !== type) : [...types, type]
    );

    this.announceCount();
  }

  protected onClientFilter(event: Event): void {
    this.clientFilter.set((event.currentTarget as MndwInput).value);

    this.announceCount();
  }

  protected onSourceFilter(event: Event): void {
    this.sourceFilter.set((event.currentTarget as MndwInput).value);

    this.announceCount();
  }

  protected onTargetFilter(event: Event): void {
    this.targetFilter.set((event.currentTarget as MndwInput).value);

    this.announceCount();
  }

  protected onTimeFilter(event: Event): void {
    this.currentSince.set((event.currentTarget as MndwSelect).value === 'current' ? Date.now() : null);

    this.announceCount();
  }

  /** Clears every filter. The reset button leaves the page, so the focus goes to the button that is always there. */
  protected resetFilters(): void {
    this.host.querySelector<HTMLElement>('[data-action="toggle-filters"]')?.focus();

    this.clientFilter.set('');
    this.sourceFilter.set('');
    this.targetFilter.set('');
    this.currentSince.set(null);
    this.selectedEventTypes.set(ALL_TRANSITION_EVENT_TYPES);

    this.announceCount();
  }

  protected onSortChange(event: Event): void {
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

    const stream = this.api.startTransitionLogStream(this.displayNames());

    this.streamProcess = stream.process;

    this.streamSubscription = stream.data$.subscribe({
      next: (entries) => {
        this.entries.update((current) => {
          const next = new Map(current);

          for (const entry of entries) {
            next.set(entry.id, entry);
          }

          return next;
        });
      },
      error: (error: unknown) => {
        this.streamError = error instanceof Error ? error.message : this.t('transition-log.stream-failed');
        this.streamSubscription = null;
      },
    });
  }

  private stopStream(): void {
    this.streamSubscription?.unsubscribe();

    this.streamSubscription = null;

    if (this.streamProcess !== null) {
      this.streamProcess.abort();

      this.streamProcess = null;
    }
  }

  private displayNames(): Record<string, string> {
    const names: Record<string, string> = {};

    if (this.data === null) {
      return names;
    }

    const visit = (node: import('../../domain/mws/mws.types').MwsNode): void => {
      names[node.mac] = node.name;

      for (const client of node.clients) {
        names[client.mac] = client.name;
      }

      for (const child of node.children) {
        visit(child.node);
      }
    };

    for (const root of this.data.roots()) {
      visit(root);
    }

    return names;
  }
}
