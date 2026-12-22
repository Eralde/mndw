import '@angular/compiler';
import {DestroyRef, inject, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {createTranslatorSignals} from '@mndw/sdk/angular';
import {createTestI18n, createTestInterfaceReplies, createTestPluginContext} from '@mndw/sdk/testing';
import {type ComponentFixture, TestBed} from '@angular/core/testing';
import type {InterfaceReplies, PluginRciManager, PluginStorage, RciQuery, WidgetTile} from '@mndw/sdk';
import {createInterfaces} from '@mndw/sdk/interfaces';
import type {RrdResponse} from '@mndw/sdk/rrd';
import {type Observable, Subject, type Subscription, map, of, throwError, timer} from 'rxjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {OpenSettingsFn} from '../open-settings-dialog';
import {PLUGIN_INTERFACES, PLUGIN_STORAGE, RCI_MANAGER, TRANSLATOR} from '../tokens';
import type {ClockDate} from '../types/rci.types';
import appStyles from './app.component.scss?raw';
import appTemplate from './app.component.html?raw';
import {AppComponent as AppComponentType} from './app.component';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';

const showEntry = (id: string): Record<string, unknown> => ({id, type: 'GigabitEthernet', traits: ['Ip']});

function interfaceReplies(
  descriptions: Record<string, string> = {eth0: 'LAN', eth1: 'WAN'},
  ids: string[] = Object.keys(descriptions),
): InterfaceReplies {
  return createTestInterfaceReplies({
    show: Object.fromEntries(ids.map((id) => [id, showEntry(id)])),
    sc: Object.fromEntries(Object.entries(descriptions).map(([id, description]) => [id, {description}])),
  });
}

const clockDate: ClockDate = {weekday: 1, day: 1, month: 1, year: 2026, hour: 12, min: 0, sec: 0, msec: 0};
const rrdPair = (t: number, txValue: number, rxValue: number): [RrdResponse, RrdResponse] => [
  {data: [{t, v: txValue}]},
  {data: [{t, v: rxValue}]},
];

let fixtures: ComponentFixture<AppComponentType>[] = [];
let unmounts: Array<() => void> = [];

function fakeManager(rrdResponses?: Subject<[RrdResponse, RrdResponse]>): PluginRciManager {
  return {
    queue: (query: RciQuery | RciQuery[]) => {
      const path = Array.isArray(query) ? query[0]?.path : query.path;

      if (path === 'show.clock.date') {
        return of({weekday: 1, day: 1, month: 1, year: 2026, hour: 12, min: 0, sec: 0, msec: 0});
      }

      if (path === 'show.interface.rrd' && rrdResponses !== undefined) {
        return rrdResponses.asObservable();
      }

      return of([{data: []}, {data: []}]);
    },
  } as unknown as PluginRciManager;
}

function fakeStorage(savedInterface: string | null, savedRefresh: string | null): PluginStorage {
  return {
    get: vi.fn((key: string) =>
      Promise.resolve(
        key === 'tx-rx-rrd-chart-interface' ? savedInterface : savedRefresh,
      )
    ),
    set: vi.fn(() => Promise.resolve()),
    delete: vi.fn(() => Promise.resolve()),
  } as unknown as PluginStorage;
}

function sequencedManager(
  rrd: (call: number) => Observable<[RrdResponse, RrdResponse]> = () => of([{data: []}, {data: []}]),
  deviceTime: (call: number) => Observable<ClockDate> = () => of(clockDate),
): {
  manager: PluginRciManager;
  paths: string[];
  rrdCalls: () => number;
  deviceTimeCalls: () => number;
} {
  const paths: string[] = [];
  let rrdCount = 0;
  let deviceTimeCount = 0;

  const manager = {
    queue: (query: RciQuery | RciQuery[]) => {
      const first = Array.isArray(query) ? query[0] : query;
      const path = first?.path ?? '';

      paths.push(path);

      if (path === 'show.clock.date') {
        deviceTimeCount += 1;

        return deviceTime(deviceTimeCount);
      }

      if (path === 'show.interface.rrd') {
        rrdCount += 1;

        return rrd(rrdCount);
      }

      return of([{data: []}, {data: []}]);
    },
  } as unknown as PluginRciManager;

  return {manager, paths, rrdCalls: () => rrdCount, deviceTimeCalls: () => deviceTimeCount};
}

function manualRrdManager(): {
  manager: PluginRciManager;
  requests: Array<{interfaceId: string; response: Subject<[RrdResponse, RrdResponse]>}>;
} {
  const requests: Array<{interfaceId: string; response: Subject<[RrdResponse, RrdResponse]>}> = [];

  const manager = {
    queue: (query: RciQuery | RciQuery[]) => {
      const first = Array.isArray(query) ? query[0] : query;

      if (first?.path === 'show.clock.date') {
        return of(clockDate);
      }

      if (first?.path === 'show.interface.rrd') {
        const interfaceId = String((first.data as {name?: string} | undefined)?.name ?? '');
        const response = new Subject<[RrdResponse, RrdResponse]>();

        requests.push({interfaceId, response});

        return response.asObservable();
      }

      return of([{data: []}, {data: []}]);
    },
  } as unknown as PluginRciManager;

  return {manager, requests};
}

function queryElement<T extends Element>(root: Element, selector: string): T {
  const element = root.querySelector<T>(selector);

  if (element === null) {
    throw new Error(`Missing element: ${selector}`);
  }

  return element;
}

async function flushFirstPoll(fixture: ComponentFixture<AppComponentType>): Promise<void> {
  await vi.waitFor(() => {
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mndw-line-chart')).not.toBeNull();
  });
}

async function createFixture(
  savedInterface: string | null,
  savedRefresh: string | null,
  setTileTitle: (title: string) => void = vi.fn<(title: string) => void>(),
  i18n = createTestI18n(enCatalog),
  manager = fakeManager(),
  storage?: PluginStorage,
  replies: InterfaceReplies | null = interfaceReplies(),
): Promise<
  {
    fixture: ComponentFixture<AppComponentType>;
    openSettings: ReturnType<typeof vi.fn>;
    tile: ReturnType<typeof createTestPluginContext>['tile'];
    setTileTitle: (title: string) => void;
    interfaces: ReturnType<typeof createTestPluginContext>['interfaces'];
  }
> {
  await resolveComponentResources((url: string) => {
    if (url.endsWith('app.component.html')) {
      return Promise.resolve(appTemplate);
    }

    if (url.endsWith('app.component.scss')) {
      return Promise.resolve(appStyles);
    }

    throw new Error(`resource URL: ${url}`);
  });

  const openSettings = vi.fn<OpenSettingsFn>();
  const setTileTitleInput = setTileTitle;

  const testContext = createTestPluginContext({device: {interfaces: {replies: replies ?? undefined}}});
  const tile: WidgetTile = {...testContext.context.tile, setTitle: setTileTitleInput};

  unmounts.push(() => testContext.unmount());

  await TestBed.configureTestingModule({
    imports: [AppComponentType],
    providers: [
      {provide: RCI_MANAGER, useValue: manager},
      {provide: PLUGIN_INTERFACES, useValue: createInterfaces(testContext.context)},
      {provide: PLUGIN_STORAGE, useValue: storage ?? fakeStorage(savedInterface, savedRefresh)},
      {provide: TRANSLATOR, useFactory: () => createTranslatorSignals(i18n, inject(DestroyRef))},
    ],
  }).compileComponents();

  const fixture = TestBed.createComponent(AppComponentType);
  const instance = fixture.componentInstance as unknown as {
    openSettings: () => OpenSettingsFn;
    tile: () => WidgetTile;
  };

  instance.openSettings = () => openSettings;
  instance.tile = () => tile;
  fixtures.push(fixture);

  return {fixture, openSettings, tile: testContext.tile, setTileTitle: setTileTitleInput,
    interfaces: testContext.interfaces};
}

afterEach(() => {
  for (const fixture of fixtures) {
    fixture.destroy();
  }

  fixtures = [];

  for (const unmount of unmounts) {
    unmount();
  }

  unmounts = [];
  TestBed.resetTestingModule();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('AppComponent', () => {
  it('uses the manifest name as the widget root class', async () => {
    const {fixture} = await createFixture(null, null);

    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.tx-rx-chart-widget')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('.tx-rx-widget')).toBeNull();
  });

  it('updates the selected interface from a native change event', async () => {
    const setTileTitle = vi.fn<(title: string) => void>();
    const {fixture} = await createFixture(null, '3000', setTileTitle);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    const select = queryElement<HTMLElement & {value: string}>(fixture.nativeElement, 'mndw-select');

    select.value = 'eth1';
    select.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();

    expect(setTileTitle).toHaveBeenLastCalledWith('WAN');
  });

  it('takes a description changed on the device when the settings open', async () => {
    const setTileTitle = vi.fn<(title: string) => void>();
    const {fixture, openSettings, interfaces} = await createFixture('eth1', '3000', setTileTitle);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    interfaces.setReplies(interfaceReplies({eth0: 'LAN', eth1: 'Uplink'}));

    await (fixture.componentInstance as unknown as {openSettingsDialog: () => Promise<void>}).openSettingsDialog();
    fixture.detectChanges();

    expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({
      interfaces: [{id: 'eth0', description: 'LAN'}, {id: 'eth1', description: 'Uplink'}],
    }));
    expect(setTileTitle).toHaveBeenLastCalledWith('Uplink');
  });

  it('shows the error and recovers on Retry when the interface list cannot be read', async () => {
    const {fixture, interfaces} = await createFixture(
      null,
      null,
      undefined,
      createTestI18n(enCatalog),
      fakeManager(),
      undefined,
      null,
    );

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent)
      .toContain('Failed to load interfaces');

    interfaces.setReplies(interfaceReplies());
    queryElement<HTMLElement>(fixture.nativeElement, '.notice__retry').click();
    await vi.waitFor(() => {
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();
      expect(fixture.nativeElement.querySelectorAll('mndw-option')).toHaveLength(2);
    });
  });

  it('keeps a saved interface that is gone from the device and says so instead of drawing a traffic error', async () => {
    const remove = vi.fn(() => Promise.resolve());
    const storage = {...fakeStorage('eth9', '3000'), delete: remove} as unknown as PluginStorage;
    const {manager, rrdCalls} = sequencedManager();
    const {fixture, setTileTitle} = await createFixture(
      'eth9',
      '3000',
      undefined,
      createTestI18n(enCatalog),
      manager,
      storage,
    );

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent)
      .toContain(enCatalog.error['interface-missing']);
    expect(rrdCalls()).toBe(0);
    expect(remove).not.toHaveBeenCalled();
    expect(setTileTitle).toHaveBeenLastCalledWith(enCatalog.title);
  });

  it('says the interface is gone when a failed traffic read finds it missing from a current list', async () => {
    vi.useFakeTimers();

    const {manager} = sequencedManager((call) =>
      call === 1 ? of(rrdPair(100, 1000, 500)) : throwError(() => new Error('no such interface'))
    );
    const {fixture, interfaces} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);
    interfaces.setReplies(interfaceReplies({eth0: 'LAN'}));
    await vi.advanceTimersByTimeAsync(3000);
    fixture.detectChanges();

    const alert = queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent;

    expect(alert).toContain(enCatalog.error['interface-missing']);
    expect(alert).not.toContain('Failed to load traffic data');
    expect(interfaces.refreshCalls.at(-1)).toEqual({maxAgeMs: 10000, signal: expect.any(AbortSignal)});
  });

  it('rechecks the interface list at most once per window while traffic reads keep failing', async () => {
    vi.useFakeTimers();

    const {manager} = sequencedManager(() => throwError(() => new Error('timeout')));
    const {fixture, interfaces} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);
    const rechecks = (): number => interfaces.refreshCalls.filter((call) => call?.maxAgeMs === 10000).length;

    await fixture.componentInstance.ngOnInit();
    await vi.advanceTimersByTimeAsync(9100);

    expect(rechecks()).toBe(1);

    await vi.advanceTimersByTimeAsync(3000);

    expect(rechecks()).toBe(2);
  });

  it('updates the host tile title after a locale switch without drawing an internal title', async () => {
    const i18n = createTestI18n(enCatalog);
    const {fixture, setTileTitle} = await createFixture(
      null,
      null,
      vi.fn(),
      i18n,
      fakeManager(),
      undefined,
      interfaceReplies({}),
    );

    await vi.waitFor(() => {
      fixture.detectChanges();

      expect(setTileTitle).toHaveBeenLastCalledWith(enCatalog.title);
    });
    await vi.waitFor(() => {
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('.empty-state__subtitle')).not.toBeNull();
    });
    expect(fixture.nativeElement.querySelector('.empty-state__heading')).toBeNull();

    expect(queryElement<HTMLElement>(fixture.nativeElement, '.empty-state__subtitle').textContent)
      .toBe(enCatalog.status['select-interface']);
    i18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect(setTileTitle).toHaveBeenLastCalledWith(ruCatalog.title);
    expect(fixture.nativeElement.querySelector('.empty-state__heading')).toBeNull();
    expect(queryElement<HTMLElement>(fixture.nativeElement, '.empty-state__subtitle').textContent)
      .toBe(ruCatalog.status['select-interface']);
  });
  it('offers the settings as a tile header action in the chart view only, and none in the body', async () => {
    const i18n = createTestI18n(enCatalog);
    const {fixture, openSettings, tile} = await createFixture(
      'eth1',
      '6000',
      vi.fn(),
      i18n,
    );

    fixture.detectChanges();

    expect(tile.actions).toEqual([]);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(tile.actions).toMatchObject([{id: 'settings', icon: 'settings', label: enCatalog.action.settings}]);
    expect(fixture.nativeElement.querySelector('mndw-button, button')).toBeNull();

    i18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect(tile.actions).toMatchObject([{id: 'settings', label: ruCatalog.action.settings}]);

    tile.click('settings');
    await vi.waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));
  });

  it('passes normalized persisted refresh to settings opener', async () => {
    const {fixture, openSettings} = await createFixture('eth1', '6000');

    await fixture.componentInstance.ngOnInit();

    await (fixture.componentInstance as unknown as {openSettingsDialog: () => Promise<void>}).openSettingsDialog();

    expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Widget settings',
      selectedInterface: 'eth1',
      refresh: 5000,
    }));
  });

  it('rounds persisted refresh values to the nearest half second', async () => {
    const {fixture, openSettings} = await createFixture('eth1', '2750');

    await fixture.componentInstance.ngOnInit();

    await (fixture.componentInstance as unknown as {openSettingsDialog: () => Promise<void>}).openSettingsDialog();

    expect(openSettings).toHaveBeenCalledWith(expect.objectContaining({refresh: 3000}));
  });

  it('keeps a fresh widget on the empty interface state', async () => {
    const {fixture} = await createFixture(null, '3000');

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    const select = queryElement<HTMLElement>(fixture.nativeElement, 'mndw-select');

    expect(select.getAttribute('placeholder')).toBe('Select interface…');
  });

  it('calls setTileTitle with the active interface name when provided', async () => {
    const {fixture, setTileTitle} = await createFixture('eth1', '3000');

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(setTileTitle).toHaveBeenCalledWith('WAN');
  });

  it('calls setTileTitle with the translated plugin title when no interface is selected', async () => {
    const {fixture, setTileTitle} = await createFixture(null, '3000');

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(setTileTitle).toHaveBeenCalledWith(enCatalog.title);
  });

  it('does not draw an internal interface label when the host title is provided', async () => {
    const {fixture} = await createFixture('eth1', '3000');

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    const label = fixture.nativeElement.querySelector('.chart-header__label');

    expect(label).toBeNull();
  });

  it('renders the shared line chart with normalized properties', async () => {
    const {fixture} = await createFixture('eth1', '3000');

    await fixture.componentInstance.ngOnInit();
    await flushFirstPoll(fixture);

    const chart = queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart') as HTMLElement & {
      series?: Array<{label?: string; color?: string}>;
      domain?: {start: number; end: number};
      valueFormatter?: (value: number) => string;
      valueDomain?: {min: number; max: number};
    };

    expect(chart.series?.map((series) => [series.label, series.color])).toEqual([
      ['TX', 'accent'],
      ['RX', 'success'],
    ]);
    expect(chart.domain?.end).toBe(new Date(2026, 0, 1, 12).getTime());
    expect(chart.valueFormatter?.(1500)).toBe('1.5 Kb/s');
    expect(chart.valueDomain?.min).toBe(0);
    expect(chart.valueDomain?.max).toBeGreaterThanOrEqual(5000);
    expect(chart.getAttribute('aria-label')).toBe('Interface traffic for WAN');
  });

  it('uses the framed chart only when the tile is too narrow for the value axis', async () => {
    const observers: Array<{callback: ResizeObserverCallback; targets: Element[]}> = [];

    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly observer: {callback: ResizeObserverCallback; targets: Element[]};

        public constructor(callback: ResizeObserverCallback) {
          this.observer = {callback, targets: []};

          observers.push(this.observer);
        }

        public observe(target: Element): void {
          this.observer.targets.push(target);
        }

        public disconnect(): void {}
      },
    );

    const {fixture} = await createFixture('eth1', '3000');

    await fixture.componentInstance.ngOnInit();
    await flushFirstPoll(fixture);

    const chart = queryElement<HTMLElement & {frame: boolean}>(fixture.nativeElement, 'mndw-line-chart');
    const hostObserver = observers.find((observer) => observer.targets.includes(fixture.nativeElement));
    const resize = (width: number): void => {
      hostObserver?.callback(
        [{target: fixture.nativeElement, contentRect: {width}} as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      fixture.detectChanges();
    };

    expect(chart.frame).toBe(false);

    resize(200);
    expect(chart.frame).toBe(true);

    resize(300);
    expect(chart.frame).toBe(false);
  });

  it('advances chart timestamps when newer RRD data arrives', async () => {
    vi.useFakeTimers();

    const rrdResponses = new Subject<[RrdResponse, RrdResponse]>();
    const {fixture} = await createFixture(
      'eth1',
      '3000',
      undefined,
      createTestI18n(enCatalog),
      fakeManager(rrdResponses),
    );

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);

    rrdResponses.next([{data: [{t: 100, v: 100}]}, {data: [{t: 100, v: 50}]}]);
    fixture.detectChanges();

    const chart = queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart') as HTMLElement & {
      domain?: {start: number; end: number};
    };
    const firstEnd = new Date(2026, 0, 1, 12).getTime();

    expect(chart.domain?.end).toBe(firstEnd);

    rrdResponses.next([{data: [{t: 103, v: 200}]}, {data: [{t: 103, v: 75}]}]);
    fixture.detectChanges();

    expect(chart.domain?.end).toBe(firstEnd + 3_000);
  });

  it('localizes the chart aria-label after a locale switch', async () => {
    const i18n = createTestI18n(enCatalog);
    const {fixture} = await createFixture('eth1', '3000', undefined, i18n);

    await fixture.componentInstance.ngOnInit();
    await flushFirstPoll(fixture);

    const chart = queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart');

    expect(chart.getAttribute('aria-label')).toBe('Interface traffic for WAN');

    const chartProps = chart as HTMLElement & {valueFormatter?: (value: number) => string};

    expect(chartProps.valueFormatter?.(1500)).toBe('1.5 Kb/s');

    // The chart redraws its labels only when the property changes, so the switch must hand it a new function.
    const formatterBefore = chartProps.valueFormatter;

    i18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect(chartProps.valueFormatter).not.toBe(formatterBefore);

    expect(chart.getAttribute('aria-label')).toBe('Трафик интерфейса WAN');
    expect(chartProps.valueFormatter?.(1500)).toBe('1,5 кбит/с');
  });

  it('shows a loading state until the first poll returns', async () => {
    const {fixture} = await createFixture('eth1', '3000');

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(queryElement<HTMLElement>(fixture.nativeElement, '.loading').textContent).toBe('Loading traffic data…');
    expect(fixture.nativeElement.querySelector('mndw-line-chart')).toBeNull();
  });

  it('shows the legend as soon as an interface is selected', async () => {
    const {fixture} = await createFixture('eth1', '3000');

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.chart-header__legend')).not.toBeNull();
  });

  it('keeps polling traffic after a transient request error and clears the error on success', async () => {
    vi.useFakeTimers();

    const {manager, rrdCalls} = sequencedManager(
      (call) =>
        call === 1
          ? throwError(() => new Error('temporary'))
          : of(rrdPair(100, 1000, 500)),
    );
    const {fixture} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);
    fixture.detectChanges();

    expect(rrdCalls()).toBe(1);
    expect(queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent)
      .toContain('Failed to load traffic data');

    await vi.advanceTimersByTimeAsync(3000);
    fixture.detectChanges();

    expect(rrdCalls()).toBe(2);
    expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();
    expect(queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart')).not.toBeNull();

    const pollingSub = (fixture.componentInstance as unknown as {pollingSub: Subscription | null}).pollingSub;

    expect(pollingSub?.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(3000);

    expect(rrdCalls()).toBe(3);
  });

  it('waits for a slow response that outlasts the refresh interval instead of cancelling it', async () => {
    vi.useFakeTimers();

    const {manager, rrdCalls} = sequencedManager(
      () => timer(5000).pipe(map(() => rrdPair(100, 1000, 500))),
    );
    const {fixture} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);

    expect(rrdCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(5000);
    fixture.detectChanges();

    expect(rrdCalls()).toBe(1);
    expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();
    expect(queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart')).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1000);

    expect(rrdCalls()).toBe(2);
  });

  it('times out a hung traffic request, reports the error, and retries on the next tick', async () => {
    vi.useFakeTimers();

    const {manager, requests} = manualRrdManager();
    const {fixture} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);

    expect(requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(10000);
    fixture.detectChanges();

    expect(requests).toHaveLength(1);
    expect(queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent)
      .toContain('Failed to load traffic data');

    await vi.advanceTimersByTimeAsync(2000);

    expect(requests).toHaveLength(2);

    requests[1]?.response.next(rrdPair(100, 1000, 500));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();
    expect(queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart')).not.toBeNull();
  });

  it('keeps polling device time after a transient request error and clears the error on success', async () => {
    vi.useFakeTimers();

    const {manager, deviceTimeCalls} = sequencedManager(
      undefined,
      (call) =>
        call === 3
          ? throwError(() => new Error('temporary'))
          : of(clockDate),
    );
    const {fixture} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);
    fixture.detectChanges();

    expect(deviceTimeCalls()).toBe(3);
    expect(queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent)
      .toContain('Failed to load device time');

    await vi.advanceTimersByTimeAsync(30000);
    fixture.detectChanges();

    expect(deviceTimeCalls()).toBe(4);
    expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();

    const deviceTimeSub = (fixture.componentInstance as unknown as {deviceTimeSub: Subscription | null}).deviceTimeSub;

    expect(deviceTimeSub?.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(30000);

    expect(deviceTimeCalls()).toBe(5);
  });

  it('loads interfaces when settings storage fails and shows a non-blocking warning', async () => {
    const storage = {
      get: vi.fn(() => Promise.reject(new Error('read failed'))),
      set: vi.fn(() => Promise.resolve()),
      delete: vi.fn(() => Promise.resolve()),
    } as unknown as PluginStorage;

    const {manager, paths} = sequencedManager(() => of(rrdPair(100, 1000, 500)));
    const {fixture, interfaces} = await createFixture(
      null,
      null,
      undefined,
      createTestI18n(enCatalog),
      manager,
      storage,
    );

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();

    expect(paths).not.toContain('show.interface');
    expect(interfaces.refreshCalls.length).toBeGreaterThan(0);
    expect(interfaces.refreshCalls).toEqual(
      interfaces.refreshCalls.map(() => ({maxAgeMs: 60000, signal: expect.any(AbortSignal)})),
    );
    expect(fixture.nativeElement.querySelectorAll('mndw-option')).toHaveLength(2);
    expect(queryElement<HTMLElement>(fixture.nativeElement, '[data-testid="storage-warning"]').textContent)
      .toContain('Settings could not be loaded or saved');
    expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();

    (fixture.componentInstance as unknown as {onSettingsInterfaceChange: (id: string) => void})
      .onSettingsInterfaceChange('eth1');
    await flushFirstPoll(fixture);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.mndw-alert--danger')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-testid="storage-warning"]')).not.toBeNull();
    expect(queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart')).not.toBeNull();
  });

  it('resets chart data when switching interfaces and ignores the previous interface response', async () => {
    vi.useFakeTimers();

    const {manager, requests} = manualRrdManager();
    const {fixture} = await createFixture('eth1', '3000', undefined, createTestI18n(enCatalog), manager);

    await fixture.componentInstance.ngOnInit();
    fixture.detectChanges();
    await vi.advanceTimersByTimeAsync(1);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.interfaceId).toBe('eth1');

    requests[0]?.response.next(rrdPair(100, 1000, 500));
    fixture.detectChanges();

    expect(queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart')).not.toBeNull();

    (fixture.componentInstance as unknown as {onSettingsInterfaceChange: (id: string) => void})
      .onSettingsInterfaceChange('eth0');
    fixture.detectChanges();

    expect(queryElement<HTMLElement>(fixture.nativeElement, '.loading').textContent).toBe('Loading traffic data…');
    expect(fixture.nativeElement.querySelector('mndw-line-chart')).toBeNull();

    requests[0]?.response.next(rrdPair(200, 9000, 8000));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mndw-line-chart')).toBeNull();

    await vi.advanceTimersByTimeAsync(1);

    expect(requests).toHaveLength(2);
    expect(requests[1]?.interfaceId).toBe('eth0');

    requests[1]?.response.error(new Error('temporary'));
    fixture.detectChanges();

    expect(queryElement<HTMLElement>(fixture.nativeElement, '.mndw-alert--danger').textContent)
      .toContain('Failed to load traffic data');

    const chart = queryElement<HTMLElement>(fixture.nativeElement, 'mndw-line-chart') as HTMLElement & {
      series?: Array<{data?: unknown[]}>;
    };

    expect(chart.series?.every((series) => (series.data?.length ?? 0) === 0)).toBe(true);
  });
});
