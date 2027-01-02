import {Subject} from 'rxjs';
import {TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {TransitionLogStream} from '../../api/transition-log-api';
import {MwsApiService} from '../../api/mws-api.service';
import type {TransitionLogEntry} from '../../domain/transition-log/transition-log.types';
import {DEVICE_INTERFACES, OVERLAY, TRANSLATOR} from '../../tokens';
import {MwsDataService} from '../../services/mws-data.service';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {testClient, testNode} from '../../test-support/entry-card-test-support';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import tabTemplate from './transition-log-tab.component.html?raw';
import tabStyles from './transition-log-tab.component.scss?raw';
import {PHONE_ENTRY_STEP, TransitionLogTabComponent} from './transition-log-tab.component';
import {
  ApplicationRef,
  type Provider,
  signal,
  ɵresolveComponentResources as resolveComponentResources,
} from '@angular/core';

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

/** The host overlay: `open` mounts the content at once, as the host does, into `target`, and answers a new window. */
function fakeOverlay() {
  const target = document.createElement('div');
  const windows: {closed: Promise<{reason: string}>; close: ReturnType<typeof vi.fn>; end: (reason: string) => void}[] =
    [];
  const open = vi.fn((options: {mount: (target: HTMLElement, layer: unknown) => void}) => {
    let end: (reason: string) => void = () => undefined;
    const closed = new Promise<{reason: string}>((resolve) => {
      end = (reason) => resolve({reason});
    });
    const session = {closed, close: vi.fn(() => end('api')), end};

    windows.push(session);
    options.mount(target, {setCleanup: vi.fn()});

    return session;
  });

  return {open, windows, target, closeByPerson: () => windows.at(-1)?.end('escape')};
}

describe('TransitionLogTabComponent', () => {
  let data$: Subject<unknown>;
  let abort: ReturnType<typeof vi.fn>;
  let startTransitionLogStream: ReturnType<typeof vi.fn>;
  let catalog: typeof enCatalog = enCatalog;
  let overlay: ReturnType<typeof fakeOverlay>;

  async function configure(extraProviders: Provider[] = []): Promise<void> {
    TestBed.resetTestingModule();

    data$ = new Subject<unknown>();
    abort = vi.fn(() => true);
    overlay = fakeOverlay();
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
        {provide: OVERLAY, useValue: overlay},
        ...extraProviders,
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
    expect((query(fixture, 'mndw-table') as unknown as {sort: unknown}).sort).toBeNull();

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

  describe('on a phone, the filters in a window', () => {
    function drawWindow(): void {
      TestBed.inject(ApplicationRef).tick();
    }

    function typeInWindow(filter: string, value: string): void {
      const input = overlay.target.querySelector<ValueElement>(`[data-filter="${filter}"]`);

      if (input === null) {
        throw new Error(`The window has no ${filter} field`);
      }

      input.value = value;

      input.dispatchEvent(new Event('input', {bubbles: true}));
      drawWindow();
    }

    it('opens the host window from the button, with the fields in it and none in the page', () => {
      const fixture = renderWith([entry(), entry({id: '2', client: 'Phone'})], {compact: true});
      const toggle = query(fixture, '[data-action="toggle-filters"]');

      toggle.click();
      fixture.detectChanges();
      drawWindow();

      expect(overlay.open).toHaveBeenCalledOnce();
      expect(overlay.open.mock.calls[0]?.[0]).toMatchObject({
        kind: 'modal',
        title: 'Filters',
        closeOnEscape: true,
        restoreFocus: true,
        showCloseButton: true,
      });
      expect(toggle.getAttribute('aria-haspopup')).toBe('dialog');
      expect(toggle.hasAttribute('aria-expanded')).toBe(false);
      expect(fixture.nativeElement.querySelector('[data-filter]')).toBeNull();
      expect(overlay.target.querySelectorAll('[data-filter]')).toHaveLength(4);
      expect(overlay.target.querySelectorAll('[data-event-type]')).toHaveLength(5);

      toggle.click();
      expect(overlay.open).toHaveBeenCalledOnce();
    });

    it('applies a filter at once, counts the matches in the window, and resets from there', () => {
      const fixture = renderWith([entry(), entry({id: '2', client: 'Phone'})], {compact: true});

      query(fixture, '[data-action="toggle-filters"]').click();
      fixture.detectChanges();
      drawWindow();
      typeInWindow('client', 'Phone');
      fixture.detectChanges();

      const status = overlay.target.querySelector('[data-role="window-count"]');

      expect(fixture.componentInstance.visibleEntries()).toHaveLength(1);
      expect(query(fixture, '[data-action="toggle-filters"]').textContent?.trim()).toBe('Filters: 1');
      expect(status?.textContent?.trim()).toBe('1 of 2');
      expect(fixture.nativeElement.querySelector('[data-action="reset-filters"]')).toBeNull();

      overlay.target.querySelector<HTMLElement>('[data-action="reset-filters"]')?.click();
      fixture.detectChanges();
      drawWindow();

      expect(fixture.componentInstance.visibleEntries()).toHaveLength(2);
      expect(status?.textContent?.trim()).toBe('2 of 2');
    });

    it('closes when the tab is left, without taking the focus, and opens again from the button', async () => {
      const fixture = renderWith([entry(), entry({id: '2', client: 'Phone'})], {compact: true});

      query(fixture, '[data-action="toggle-filters"]').click();
      fixture.detectChanges();
      drawWindow();

      fixture.componentRef.setInput('active', false);
      fixture.detectChanges();
      expect(overlay.windows[0]?.close).toHaveBeenCalledOnce();

      await Promise.resolve();
      await Promise.resolve();
      expect(document.activeElement).toBe(document.body);

      fixture.componentRef.setInput('active', true);
      fixture.detectChanges();
      query(fixture, '[data-action="toggle-filters"]').click();
      fixture.detectChanges();
      expect(overlay.open).toHaveBeenCalledTimes(2);
    });

    it('speaks the announcement of the tab from a hidden region, and not the count that new entries change', () => {
      const fixture = renderWith([entry(), entry({id: '2', client: 'Phone'})], {compact: true});

      query(fixture, '[data-action="toggle-filters"]').click();
      fixture.detectChanges();
      drawWindow();
      typeInWindow('client', 'Phone');
      fixture.detectChanges();

      const count = overlay.target.querySelector('[data-role="window-count"]');
      const spoken = overlay.target.querySelector('[role="status"]');

      expect(count?.hasAttribute('role')).toBe(false);
      expect(spoken?.contains(count ?? null)).toBe(false);
      expect(spoken?.textContent?.trim()).toBe('Showing 1 of 2');

      data$.next([entry({id: '3', client: 'Phone'})]);
      fixture.detectChanges();
      drawWindow();
      expect(count?.textContent?.trim()).toBe('2 of 3');
      expect(spoken?.textContent?.trim()).toBe('Showing 1 of 2');
    });

    it('gives the focus back to the button when the window closes and nothing holds it', async () => {
      const fixture = renderWith([entry()], {compact: true});
      const toggle = query(fixture, '[data-action="toggle-filters"]');

      toggle.click();
      fixture.detectChanges();
      overlay.closeByPerson();
      await Promise.resolve();
      await Promise.resolve();

      expect(document.activeElement).toBe(toggle);
    });
  });

  it('ends the hold on the list when the person changes the filters or the sort, whatever became of the lift', () => {
    const fixture = renderWith([entry({id: '1', timestamp: 100})], {compact: true});
    const list = query(fixture, '.entries');
    const rows = (): number => (query(fixture, 'mndw-table') as unknown as {rows: unknown[]}).rows.length;

    list.dispatchEvent(new Event('touchstart'));
    data$.next([entry({id: '2', timestamp: 200})]);
    fixture.detectChanges();
    expect(rows()).toBe(1);

    query(fixture, '[data-action="toggle-filters"]').click();
    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();
    overlay.target.querySelector<HTMLElement>('[data-event-type="left"]')?.click();
    fixture.detectChanges();
    expect(rows()).toBe(2);

    list.dispatchEvent(new Event('touchstart'));
    data$.next([entry({id: '3', timestamp: 400})]);
    fixture.detectChanges();
    expect(rows()).toBe(2);

    query(fixture, 'mndw-table').dispatchEvent(
      new CustomEvent('mndwsortchange', {detail: {sort: {columnId: 'client', direction: 'asc'}}}),
    );
    fixture.detectChanges();
    expect(rows()).toBe(3);
  });

  it('starts at the newest entry again when the filters or the sort change', () => {
    const fixture = renderWith([entry({id: '1', client: 'Phone'}), entry({id: '2'})], {compact: true});
    const list = query(fixture, '.entries');

    list.scrollTop = 120;

    query(fixture, '[data-action="toggle-filters"]').click();
    fixture.detectChanges();
    TestBed.inject(ApplicationRef).tick();

    const input = overlay.target.querySelector<ValueElement>('[data-filter="client"]');

    if (input === null) {
      throw new Error('The window has no client field');
    }

    input.value = 'Phone';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    expect(list.scrollTop).toBe(0);

    list.scrollTop = 120;

    query(fixture, 'mndw-table').dispatchEvent(
      new CustomEvent('mndwsortchange', {detail: {sort: {columnId: 'client', direction: 'asc'}}}),
    );
    expect(list.scrollTop).toBe(0);
  });

  describe('names', () => {
    const CONTROLLER_MAC = 'aa:00:00:00:00:01';
    const EXTENDER_MAC = 'aa:00:00:00:00:02';
    const CLIENT_MAC = 'cc:00:00:00:00:01';
    const BAND_5_AP = 'aa:00:00:00:01:05';
    const GUEST_AP = 'aa:00:00:00:01:06';

    const tree = (controllerName = 'Main', clientName = 'Laptop'): MwsNode[] => [{
      ...testNode(CONTROLLER_MAC, controllerName, {isController: true, clients: [testClient(CLIENT_MAC, clientName)]}),
      children: [{type: 'wireless', node: testNode(EXTENDER_MAC, 'Hall')}],
    }];
    const accessPointReply = (): unknown => ({
      show: {
        'Bridge0': {id: 'Bridge0', mac: CONTROLLER_MAC},
        'WifiMaster1/AccessPoint0': {id: 'WifiMaster1/AccessPoint0', mac: BAND_5_AP.toUpperCase()},
        'WifiMaster0/AccessPoint1': {id: 'WifiMaster0/AccessPoint1', mac: GUEST_AP},
        'WifiMaster1/WifiStation0': {id: 'WifiMaster1/WifiStation0', mac: 'aa:00:00:00:09:09'},
      },
    });
    const log = [
      entry({id: '1', client: CLIENT_MAC, from: BAND_5_AP, to: EXTENDER_MAC, timestamp: 300}),
      entry({id: '2', client: CLIENT_MAC.toUpperCase(), from: EXTENDER_MAC, to: GUEST_AP, timestamp: 200}),
    ];

    async function openWith(
      roots: MwsNode[] | null,
      refresh: () => Promise<unknown>,
    ): Promise<{
      fixture: Fixture;
      roots: ReturnType<typeof signal<MwsNode[]>>;
      offline: ReturnType<typeof signal<MwsClient[]>>;
    }> {
      const nodes = signal(roots ?? []);
      const offline = signal<MwsClient[]>([]);

      await configure([
        {provide: MwsDataService, useValue: {roots: nodes, offlineClients: offline}},
        {provide: DEVICE_INTERFACES, useValue: {refresh: vi.fn(refresh)}},
      ]);

      return {fixture: renderWith(log), roots: nodes, offline};
    }

    const shown = (fixture: Fixture): string[][] =>
      fixture.componentInstance.visibleEntries().map((row) => [row.client, row.from ?? '', row.to ?? '']);

    it('names the controller by the address of each of its access points, in any case', async () => {
      const {fixture} = await openWith(tree(), () => Promise.resolve(accessPointReply()));

      await vi.waitFor(() => expect(shown(fixture)).toEqual([['Laptop', 'Main', 'Hall'], ['Laptop', 'Hall', 'Main']]));
    });

    it('names the nodes and the clients when the list of interfaces cannot be read', async () => {
      const {fixture} = await openWith(tree(), () => Promise.reject(new Error('offline')));

      await vi.waitFor(() =>
        expect(shown(fixture)).toEqual([['Laptop', BAND_5_AP, 'Hall'], ['Laptop', 'Hall', GUEST_AP]])
      );
    });

    it('changes the entries on the screen when the names come after them', async () => {
      let answer: (reply: unknown) => void = () => undefined;
      const {fixture, roots} = await openWith(
        [],
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );

      expect(shown(fixture)[0]).toEqual([CLIENT_MAC, BAND_5_AP, EXTENDER_MAC]);

      roots.set(tree());
      fixture.detectChanges();
      expect(shown(fixture)[0]).toEqual(['Laptop', BAND_5_AP, 'Hall']);

      answer(accessPointReply());

      await vi.waitFor(() => expect(shown(fixture)[0]).toEqual(['Laptop', 'Main', 'Hall']));
    });

    it('follows a node or a client that is renamed while the log is open', async () => {
      const {fixture, roots} = await openWith(tree(), () => Promise.resolve(accessPointReply()));

      await vi.waitFor(() => expect(shown(fixture)[0]).toEqual(['Laptop', 'Main', 'Hall']));

      roots.set(tree('Office', 'Phone'));
      fixture.detectChanges();
      expect(shown(fixture)[0]).toEqual(['Phone', 'Office', 'Hall']);
    });

    it('keeps the name of a client that goes offline while the log is open', async () => {
      const {fixture, roots, offline} = await openWith(tree(), () => Promise.resolve(accessPointReply()));

      await vi.waitFor(() => expect(shown(fixture)[0]).toEqual(['Laptop', 'Main', 'Hall']));

      offline.set([testClient(CLIENT_MAC, 'Laptop')]);
      roots.set([{...tree()[0], clients: []}]);
      fixture.detectChanges();
      expect(shown(fixture)[0]).toEqual(['Laptop', 'Main', 'Hall']);
    });

    it('filters and sorts by the names the screen shows', async () => {
      const {fixture} = await openWith(tree(), () => Promise.resolve(accessPointReply()));

      await vi.waitFor(() => expect(shown(fixture)[0]).toEqual(['Laptop', 'Main', 'Hall']));

      openFilters(fixture);
      type(fixture, 'source', 'main');
      expect(shown(fixture)).toEqual([['Laptop', 'Main', 'Hall']]);

      type(fixture, 'source', '');
      query(fixture, 'mndw-table').dispatchEvent(
        new CustomEvent('mndwsortchange', {detail: {sort: {columnId: 'from', direction: 'asc'}}}),
      );
      fixture.detectChanges();
      expect(shown(fixture).map((row) => row[1])).toEqual(['Hall', 'Main']);
    });
  });
});
