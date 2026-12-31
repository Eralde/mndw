import {Subject} from 'rxjs';
import {TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {TransitionLogStream} from '../../api/transition-log-api';
import {MwsApiService} from '../../api/mws-api.service';
import type {TransitionLogEntry} from '../../domain/transition-log/transition-log.types';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import tabTemplate from './transition-log-tab.component.html?raw';
import tabStyles from './transition-log-tab.component.scss?raw';
import {PHONE_ENTRY_STEP, TransitionLogTabComponent} from './transition-log-tab.component';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';

type Fixture = ReturnType<typeof TestBed.createComponent<TransitionLogTabComponent>>;

interface TableElement extends HTMLElement {
  shadowRoot: ShadowRoot;
  updateComplete: Promise<unknown>;
}

interface ValueElement extends HTMLElement {
  value: string;
}

function entry(overrides: Partial<TransitionLogEntry> = {}): TransitionLogEntry {
  return {
    timestamp: 300,
    client: 'Laptop',
    from: 'A',
    to: 'B',
    band: null,
    segment: null,
    eventType: 'transition',
    id: '1',
    ...overrides,
  };
}

describe('TransitionLogTabComponent', () => {
  let data$: Subject<unknown>;
  let abort: ReturnType<typeof vi.fn>;
  let startTransitionLogStream: ReturnType<typeof vi.fn>;
  let catalog: typeof enCatalog = enCatalog;

  async function configure(): Promise<void> {
    TestBed.resetTestingModule();

    data$ = new Subject<unknown>();
    abort = vi.fn(() => true);
    startTransitionLogStream = vi.fn(
      () => ({process: {abort}, data$: data$.asObservable()} as unknown as TransitionLogStream),
    );

    await resolveComponentResources((url: string) => {
      if (url.endsWith('transition-log-tab.component.html')) {
        return Promise.resolve(tabTemplate);
      }

      if (url.endsWith('transition-log-tab.component.scss')) {
        return Promise.resolve(tabStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [TransitionLogTabComponent],
      providers: [
        {provide: MwsApiService, useValue: {startTransitionLogStream}},
        {provide: TRANSLATOR, useValue: createTestI18n(catalog)},
      ],
    }).compileComponents();
  }

  beforeEach(async () => {
    catalog = enCatalog;

    await configure();
  });

  afterEach(() => TestBed.resetTestingModule());

  /** An active tab that has received `entries`. */
  function renderWith(entries: TransitionLogEntry[], options: {compact?: boolean} = {}): Fixture {
    const fixture = TestBed.createComponent(TransitionLogTabComponent);

    fixture.componentRef.setInput('active', true);
    fixture.componentInstance.compact.set(options.compact ?? false);
    fixture.detectChanges();
    data$.next(entries);
    fixture.detectChanges();

    return fixture;
  }

  function query<T extends HTMLElement>(fixture: Fixture, selector: string): T {
    const element = fixture.nativeElement.querySelector(selector) as T | null;

    if (element === null) {
      throw new Error(`Nothing matches ${selector}`);
    }

    return element;
  }

  function type(fixture: Fixture, filter: string, value: string): void {
    const input = query<ValueElement>(fixture, `[data-filter="${filter}"]`);

    input.value = value;

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
  }

  function openFilters(fixture: Fixture): void {
    query(fixture, '[data-action="toggle-filters"]').click();
    fixture.detectChanges();
  }

  function selectTime(fixture: Fixture, value: string): void {
    const select = query<ValueElement>(fixture, '[data-filter="time"]');

    select.value = value;

    select.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
  }

  function toggleType(fixture: Fixture, eventType: string): void {
    query(fixture, `[data-event-type="${eventType}"]`).click();
    fixture.detectChanges();
  }

  async function settledTable(fixture: Fixture): Promise<TableElement> {
    const table = query<TableElement>(fixture, 'mndw-table');

    await Promise.resolve();
    await table.updateComplete;

    return table;
  }

  function emptyText(table: TableElement): string | undefined {
    return table.shadowRoot.querySelector('[part="empty"]')?.textContent?.trim();
  }

  it('starts only when active, merges repeated frames, and aborts on deactivation', () => {
    const fixture = TestBed.createComponent(TransitionLogTabComponent);

    fixture.detectChanges();
    expect(startTransitionLogStream).not.toHaveBeenCalled();

    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    expect(startTransitionLogStream).toHaveBeenCalledOnce();
    data$.next([entry()]);
    data$.next([entry({to: 'C'})]);
    fixture.detectChanges();
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(1);
    expect(fixture.nativeElement.textContent).toContain('C');

    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    expect(abort).toHaveBeenCalledOnce();
  });

  it('shows an empty label before any transition events arrive', async () => {
    const fixture = TestBed.createComponent(TransitionLogTabComponent);

    fixture.detectChanges();

    const csvButton = query<HTMLElement & {disabled: boolean}>(fixture, '[data-action="download-csv"]');

    expect(csvButton.disabled).toBe(true);
    expect(emptyText(await settledTable(fixture))).toBe('No events yet');
  });

  it('starts with the filters folded behind one button and opens them in place', () => {
    const fixture = renderWith([entry()]);
    const toggle = query(fixture, '[data-action="toggle-filters"]');

    expect(toggle.textContent?.trim()).toBe('Filters');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.nativeElement.querySelector('[data-filter="client"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-event-type]')).toBeNull();

    openFilters(fixture);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(fixture.nativeElement.querySelector('[data-filter="client"]')).not.toBeNull();

    openFilters(fixture);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(fixture.nativeElement.querySelector('[data-filter="client"]')).toBeNull();
  });

  it('keeps the filter values while the filters are closed and while another tab is shown', () => {
    const fixture = renderWith([entry(), entry({id: '2', client: 'Phone'})]);

    openFilters(fixture);
    type(fixture, 'client', 'Phone');
    toggleType(fixture, 'left');
    openFilters(fixture);
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(1);

    fixture.componentRef.setInput('active', false);
    fixture.detectChanges();
    fixture.componentRef.setInput('active', true);
    fixture.detectChanges();
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(1);

    openFilters(fixture);
    expect(query<ValueElement>(fixture, '[data-filter="client"]').value).toBe('Phone');
    expect(query(fixture, '[data-event-type="left"]').getAttribute('aria-pressed')).toBe('false');
    expect(query(fixture, '[data-event-type="connected"]').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the number of active filters on the button and a reset that clears them and keeps the focus', () => {
    const fixture = renderWith([entry(), entry({id: '2', client: 'Phone', eventType: 'left'})]);
    const toggle = query(fixture, '[data-action="toggle-filters"]');

    expect(fixture.nativeElement.querySelector('[data-action="reset-filters"]')).toBeNull();

    openFilters(fixture);
    type(fixture, 'client', 'Phone');
    toggleType(fixture, 'connected');
    selectTime(fixture, 'current');
    expect(toggle.textContent?.trim()).toBe('Filters: 3');

    const reset = query(fixture, '[data-action="reset-filters"]');

    expect(reset.textContent?.trim()).toBe('Reset');

    reset.focus();
    reset.click();
    fixture.detectChanges();

    expect(toggle.textContent?.trim()).toBe('Filters');
    expect(fixture.nativeElement.querySelector('[data-action="reset-filters"]')).toBeNull();
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(2);
    expect(query<ValueElement>(fixture, '[data-filter="client"]').value).toBe('');
    expect(query<ValueElement>(fixture, '[data-filter="time"]').value).toBe('all');
    expect(document.activeElement).toBe(toggle);
  });

  it('offers the event types as toggle buttons in a group named Event types', () => {
    const fixture = renderWith([entry()]);

    openFilters(fixture);

    const group = query(fixture, 'fieldset.event-types');
    const buttons = [...group.querySelectorAll('[data-event-type]')];

    expect(group.querySelector('legend')?.textContent?.trim()).toBe('Event types');
    expect(buttons.map((button) => button.getAttribute('data-event-type'))).toEqual([
      'connected',
      'left',
      'transition',
      'pmk-cache',
      'fast-transition',
    ]);
    expect(buttons.every((button) => button.getAttribute('aria-pressed') === 'true')).toBe(true);
    expect(buttons.every((button) => button.querySelector('mndw-icon[name="check"]') !== null)).toBe(true);

    toggleType(fixture, 'left');
    expect(query(fixture, '[data-event-type="left"]').getAttribute('aria-pressed')).toBe('false');
    expect(query(fixture, '[data-event-type="left"]').querySelector('mndw-icon')).toBeNull();
    expect(query(fixture, '[data-event-type="left"]').textContent?.trim()).toBe('Left');
  });

  it('shows an empty list with a hint and a reset when every event type is off', async () => {
    const fixture = renderWith([entry()]);

    openFilters(fixture);

    for (const eventType of ['connected', 'left', 'transition', 'pmk-cache', 'fast-transition']) {
      toggleType(fixture, eventType);
    }

    const csvButton = query<HTMLElement & {disabled: boolean}>(fixture, '[data-action="download-csv"]');

    expect(fixture.componentInstance.visibleEntries()).toEqual([]);
    expect(emptyText(await settledTable(fixture))).toBe('All event types are off');
    expect(csvButton.disabled).toBe(true);
    expect(query(fixture, '[data-action="reset-filters"]')).not.toBeNull();
  });

  it('tells a filter that finds nothing from an empty log', async () => {
    const fixture = renderWith([entry()]);

    openFilters(fixture);
    type(fixture, 'client', 'nobody');

    expect(emptyText(await settledTable(fixture))).toBe('No events match the filters');
  });

  it('sorts by the column that was pressed, and the newest event is first without a sort', async () => {
    const fixture = renderWith([
      entry({id: '1', timestamp: 100, client: 'Bravo'}),
      entry({id: '2', timestamp: 300, client: 'Alpha'}),
      entry({id: '3', timestamp: 200, client: 'Charlie'}),
    ]);
    const table = await settledTable(fixture);
    const order = (): string[] => fixture.componentInstance.visibleEntries().map((row) => row.client);
    const sortBy = async (columnId: string, direction: 'asc' | 'desc'): Promise<void> => {
      table.dispatchEvent(new CustomEvent('mndwsortchange', {detail: {sort: {columnId, direction}}}));
      fixture.detectChanges();
      await table.updateComplete;
    };

    expect(order()).toEqual(['Alpha', 'Charlie', 'Bravo']);

    await sortBy('client', 'asc');
    expect(order()).toEqual(['Alpha', 'Bravo', 'Charlie']);
    expect(table.getAttribute('sort-mode')).toBe('manual');

    await sortBy('timestamp', 'asc');
    expect(order()).toEqual(['Bravo', 'Charlie', 'Alpha']);

    table.dispatchEvent(new CustomEvent('mndwsortchange', {detail: {sort: null}}));
    fixture.detectChanges();
    expect(order()).toEqual(['Alpha', 'Charlie', 'Bravo']);
  });

  it.each(
    [
      ['connected', {from: null, to: 'Kitchen'}, 'Connected: Kitchen', undefined],
      ['left', {from: 'Garage', to: null}, 'Left: Garage', undefined],
      ['transition', {from: 'Kitchen', to: 'Garage'}, 'Kitchen → Garage', 'from Kitchen to Garage'],
      [
        'pmk-cache',
        {from: 'Kitchen', to: 'Garage'},
        'Kitchen → Garage · PMK cache',
        'from Kitchen to Garage · PMK cache',
      ],
      [
        'fast-transition',
        {from: 'Kitchen', to: 'Garage'},
        'Kitchen → Garage · Fast transition',
        'from Kitchen to Garage · Fast transition',
      ],
    ] as const,
  )('shows a %s entry on a phone as two lines', async (eventType, ends, secondLine, spoken) => {
    const fixture = renderWith([entry({eventType, client: 'Laptop', ...ends})], {compact: true});
    const table = await settledTable(fixture);
    const cell = [...table.querySelectorAll('div')].find((line) => line.textContent === 'Laptop');
    const second = cell?.nextElementSibling;

    expect(cell?.parentElement).not.toBeNull();
    expect(second?.children[0]?.textContent).toBe(secondLine);
    expect(second?.children[1]?.textContent).toBe(spoken ?? '');
    expect(second?.children[0]?.getAttribute('aria-hidden')).toBe(spoken === undefined ? null : 'true');
  });

  it('speaks the arrow of a phone entry in Russian with the node names in quotes', async () => {
    catalog = ruCatalog as typeof enCatalog;

    await configure();

    const fixture = renderWith([entry({from: 'Кухня', to: 'Гараж'})], {compact: true});
    const table = await settledTable(fixture);
    const spoken = [...table.querySelectorAll('span')].find((span) => span.textContent?.startsWith('из'));

    expect(spoken?.textContent).toBe('из «Кухня» в «Гараж»');
  });

  it('shows the newest 200 matching entries on a phone, then more on request, and counts them all', () => {
    const many = Array.from(
      {length: PHONE_ENTRY_STEP * 2 + 50},
      (_, index) => entry({id: String(index), timestamp: index, client: `Client ${index}`}),
    );
    const fixture = renderWith(many, {compact: true});
    const component = fixture.componentInstance as unknown as {shownEntries: () => TransitionLogEntry[]};
    const more = (): HTMLElement | null => fixture.nativeElement.querySelector('[data-action="show-more"]');

    expect(component.shownEntries()).toHaveLength(PHONE_ENTRY_STEP);
    expect(component.shownEntries()[0]?.client).toBe(`Client ${many.length - 1}`);
    expect(component.shownEntries().at(-1)?.client).toBe(`Client ${many.length - PHONE_ENTRY_STEP}`);
    expect(more()?.textContent?.trim()).toBe('Show more');
    expect(query(fixture, '[data-role="count"]').textContent).toBe(`${many.length} of ${many.length}`);
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(many.length);

    more()?.click();
    fixture.detectChanges();
    expect(component.shownEntries()).toHaveLength(PHONE_ENTRY_STEP * 2);

    more()?.click();
    fixture.detectChanges();
    expect(component.shownEntries()).toHaveLength(many.length);
    expect(more()).toBeNull();
    expect(document.activeElement).toBe(query(fixture, '.more'));
  });

  it('ignores a sort by a column the phone layout does not have, and takes it up again on a wide screen', async () => {
    const fixture = renderWith([
      entry({id: '1', timestamp: 100, from: 'Zed'}),
      entry({id: '2', timestamp: 300, from: 'Abe'}),
      entry({id: '3', timestamp: 200, from: 'Mid'}),
    ]);
    const table = await settledTable(fixture);
    const order = (): (string | null)[] => fixture.componentInstance.visibleEntries().map((row) => row.from);

    table.dispatchEvent(new CustomEvent('mndwsortchange', {detail: {sort: {columnId: 'from', direction: 'desc'}}}));
    fixture.detectChanges();
    expect(order()).toEqual(['Zed', 'Mid', 'Abe']);

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();
    expect(order()).toEqual(['Abe', 'Mid', 'Zed']);
    expect((table as unknown as {sort: unknown}).sort).toBeNull();

    fixture.componentInstance.compact.set(false);
    fixture.detectChanges();
    expect(order()).toEqual(['Zed', 'Mid', 'Abe']);
  });

  it('keeps the rows on screen when more are shown under a sort', () => {
    const many = Array.from(
      {length: PHONE_ENTRY_STEP + 50},
      (_, index) => entry({id: String(index), timestamp: index, client: `Client ${String(index).padStart(3, '0')}`}),
    );
    const fixture = renderWith(many, {compact: true});
    const component = fixture.componentInstance as unknown as {
      shownEntries: () => TransitionLogEntry[];
      onSortChange: (event: Event) => void;
    };

    component.onSortChange(new CustomEvent('mndwsortchange', {detail: {sort: {columnId: 'client', direction: 'asc'}}}));
    fixture.detectChanges();

    const before = component.shownEntries().map((row) => row.id);

    expect(before).toHaveLength(PHONE_ENTRY_STEP);
    expect(before[0]).toBe('0');

    query(fixture, '[data-action="show-more"]').click();
    fixture.detectChanges();

    const after = component.shownEntries().map((row) => row.id);

    expect(after.slice(0, PHONE_ENTRY_STEP)).toEqual(before);
  });

  it('follows the width of the tab, and keeps its layout while the tab is hidden', () => {
    let report: (width: number) => void = () => undefined;

    vi.stubGlobal(
      'ResizeObserver',
      class {
        private target: Element | null = null;

        public constructor(callback: (entries: unknown[]) => void) {
          report = (width) => callback([{target: this.target, contentRect: {width}}]);
        }

        public observe(target: Element): void {
          this.target = target;
        }

        public disconnect(): void {}
      },
    );

    const fixture = TestBed.createComponent(TransitionLogTabComponent);

    fixture.detectChanges();

    for (const [width, compact] of [[1000, false], [0, false], [320, true], [0, true], [1000, false]] as const) {
      report(width);
      expect(fixture.componentInstance.compact()).toBe(compact);
    }

    vi.unstubAllGlobals();
  });

  it('shows every entry on a wide screen', () => {
    const many = Array.from({length: PHONE_ENTRY_STEP + 5}, (_, index) => entry({id: String(index), timestamp: index}));
    const fixture = renderWith(many);
    const component = fixture.componentInstance as unknown as {shownEntries: () => TransitionLogEntry[]};

    expect(component.shownEntries()).toHaveLength(many.length);
    expect(fixture.nativeElement.querySelector('[data-action="show-more"]')).toBeNull();
    expect(query(fixture, '[data-role="count"]').textContent).toBe(`Showing ${many.length} of ${many.length}`);
  });

  it('announces the count after a filter changes and not when a new entry arrives', () => {
    const fixture = renderWith([entry(), entry({id: '2', client: 'Phone'})]);
    const status = query(fixture, '[role="status"]');

    expect(status.textContent?.trim()).toBe('');

    openFilters(fixture);
    type(fixture, 'client', 'Phone');
    expect(status.textContent?.trim()).toBe('Showing 1 of 2');

    data$.next([entry({id: '3', client: 'Phone'})]);
    fixture.detectChanges();
    expect(query(fixture, '[data-role="count"]').textContent).toBe('Showing 2 of 3');
    expect(status.textContent?.trim()).toBe('Showing 1 of 2');
  });

  it('names the CSV button in full when a phone shows only CSV', () => {
    const wide = renderWith([entry()]);

    expect(query(wide, '[data-action="download-csv"]').textContent?.trim()).toBe('Download CSV');
    expect(query(wide, '[data-action="download-csv"]').getAttribute('aria-label')).toBeNull();

    const phone = renderWith([entry()], {compact: true});

    expect(query(phone, '[data-action="download-csv"]').textContent?.trim()).toBe('CSV');
    expect(query(phone, '[data-action="download-csv"]').getAttribute('aria-label')).toBe('Download CSV');
  });

  it('filters current entries and downloads visible CSV', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(250);

    const fixture = renderWith([
      entry({timestamp: 300}),
      entry({id: '2', timestamp: 100, client: 'Phone', from: null, to: 'A', eventType: 'connected'}),
    ]);

    openFilters(fixture);
    type(fixture, 'client', 'Laptop');
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(1);

    const csvButton = query<
      HTMLElement & {disabled: boolean; updateComplete: Promise<unknown>; shadowRoot: ShadowRoot}
    >(
      fixture,
      'mndw-button[data-action="download-csv"]',
    );

    await csvButton.updateComplete;
    expect(csvButton.disabled).toBe(false);
    expect(csvButton.shadowRoot.querySelector('button')?.disabled).toBe(false);

    type(fixture, 'client', '');
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(2);

    const timeSelect = query<ValueElement>(fixture, '[data-filter="time"]');

    timeSelect.value = 'current';

    timeSelect.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
    expect(fixture.componentInstance.visibleEntries()).toHaveLength(1);

    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    csvButton.click();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(click).toHaveBeenCalledOnce();

    const [csvBlob] = createObjectURL.mock.calls[0] ?? [];

    if (csvBlob === undefined) {
      throw new Error('CSV blob missing');
    }

    expect(await csvBlob.text()).toBe(
      'timestamp,client,source,target,band,segment,event type\n1970-01-01T00:00:00.300Z,Laptop,A,B,,,transition',
    );
    createObjectURL.mockRestore();
    click.mockRestore();
    vi.restoreAllMocks();
  });
});
