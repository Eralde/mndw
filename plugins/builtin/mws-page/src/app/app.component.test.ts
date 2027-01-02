import {
  DestroyRef,
  type Signal,
  type WritableSignal,
  inject,
  signal,
  ɵresolveComponentResources as resolveComponentResources,
} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {By} from '@angular/platform-browser';
import type {HostNavigation, PageRoute} from '@mndw/sdk';
import {createTranslatorSignals} from '@mndw/sdk/angular';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {BehaviorSubject, type Observable, Subject, of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MwsApiService} from '../api/mws-api.service';
import type {ParentHistory} from '../api/parent-history-api';
import {buildMap} from '../domain/mws/map-builder';
import type {MwsNode, MwsOfflineClient} from '../domain/mws/mws.types';
import {ExtraFeaturesBannerStore} from '../services/extra-features-banner.store';
import {
  type ExtraFeaturesAvailability,
  type ExtraFeaturesPresentation,
  type ExtraFeaturesSetupReason,
  MwsDataService,
  type MwsViewPhase,
} from '../services/mws-data.service';
import {MwsdStatusService} from '../services/mwsd-status.service';
import type {WlanSecurity} from '../domain/mws/node-alerts';
import {FakePluginStorage} from '../test-support/plugin-storage.fake';
import {HOST, fixtureMwsNodes} from '../test-support/mws-data-test-support';
import {ClientsViewStore} from '../services/clients-view.store';
import {NodeTableColumnsStore} from '../services/node-table-columns.store';
import {RssiThresholdsStore} from '../services/rssi-thresholds.store';
import {LoadThresholdsStore} from '../services/load-thresholds.store';
import {NodeLoadService} from '../services/node-load.service';
import {ParentHistoryService} from '../services/parent-history.service';
import {WlanConfigStore} from '../services/wlan-config.store';
import {ClientZonesStore} from '../services/client-zones.store';
import {MwsWriteService} from '../services/mws-write.service';
import {
  DEVICE_CLIENTS,
  DEVICE_INFO,
  DEVICE_MWS,
  HOST_NAVIGATION,
  MWSD_BACKEND,
  MWS_MOCK_OPTIONS,
  MWS_PAGE_ROUTE,
  OVERLAY,
  PLUGIN_STORAGE,
  PLUGIN_TIMERS,
  SHARED_PLUGIN_STORAGE,
  TRANSLATOR,
} from '../tokens';
import {NodePositionStore} from '../services/node-position.store';
import graphStyles from '../components/mws-graph/mws-graph.component.scss?raw';
import clientsTableStyles from '../components/clients-table/clients-table.component.scss?raw';
import clientsTableTemplate from '../components/clients-table/clients-table.component.html?raw';
import nodesTableStyles from '../components/nodes-table/nodes-table.component.scss?raw';
import nodesTableTemplate from '../components/nodes-table/nodes-table.component.html?raw';
import settingsTabStyles from '../components/settings-tab/settings-tab.component.scss?raw';
import settingsTabTemplate from '../components/settings-tab/settings-tab.component.html?raw';
import transitionLogTabStyles from '../components/transition-log-tab/transition-log-tab.component.scss?raw';
import transitionLogTabTemplate from '../components/transition-log-tab/transition-log-tab.component.html?raw';
import appStyles from './app.component.scss?raw';
import appTemplate from './app.component.html?raw';
import {MwsNodesTableComponent} from '../components/nodes-table/nodes-table.component';
import {AppComponent} from './app.component';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';

interface FakeData {
  statusService: WritableStatusServiceDouble;
  phase: ReturnType<typeof signal<MwsViewPhase>>;
  roots: ReturnType<typeof signal<MwsNode[]>>;
  offlineClients: ReturnType<typeof signal<MwsOfflineClient[]>>;
  pollError: ReturnType<typeof signal<boolean>>;
  extraFeaturesAvailability: Signal<ExtraFeaturesAvailability>;
  extraFeaturesPresentation: Signal<ExtraFeaturesPresentation>;
  extraFeaturesSetupReasons: Signal<ExtraFeaturesSetupReason[]>;
  lastUpdatedAt: ReturnType<typeof signal<number | null>>;
  freshnessNow: ReturnType<typeof signal<number>>;
  start: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
}

type WritableStatusServiceDouble =
  & Pick<
    MwsdStatusService,
    'resetForStart' | 'start' | 'stop' | 'setExtraFeaturesAvailability' | 'retainForNodes' | 'mergeInto'
  >
  & {
    extraFeaturesAvailability: WritableSignal<ExtraFeaturesAvailability>;
    extraFeaturesPresentation: WritableSignal<ExtraFeaturesPresentation>;
    extraFeaturesSetupReasons: WritableSignal<ExtraFeaturesSetupReason[]>;
    projectionChanges$: Observable<void>;
  };

let testI18n = createTestI18n(enCatalog);
let testPluginContext = createTestPluginContext();
const refreshClientZones = vi.fn();

const confirmationContexts: ReturnType<typeof createTestPluginContext>[] = [];

function presetConfirm(confirmed: boolean): {
  confirm: ReturnType<typeof vi.fn>;
  overlay: ReturnType<typeof createTestPluginContext>['context']['overlay'];
} {
  const confirm = vi.fn(() => Promise.resolve(confirmed));
  const fixture = createTestPluginContext({overlay: {confirm}});

  confirmationContexts.push(fixture);

  return {confirm, overlay: fixture.context.overlay};
}

function writableStatusServiceDouble(): WritableStatusServiceDouble {
  return {
    extraFeaturesAvailability: signal<ExtraFeaturesAvailability>('active'),
    extraFeaturesPresentation: signal<ExtraFeaturesPresentation>('active'),
    extraFeaturesSetupReasons: signal<ExtraFeaturesSetupReason[]>([]),
    projectionChanges$: new Subject<void>().asObservable(),
    resetForStart: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    setExtraFeaturesAvailability: vi.fn(),
    retainForNodes: vi.fn(),
    mergeInto: vi.fn((roots: MwsNode[]) => roots),
  };
}

function fakeData(phase: MwsViewPhase, roots: MwsNode[] = []): FakeData {
  const statusService = writableStatusServiceDouble();

  return {
    statusService,
    phase: signal<MwsViewPhase>(phase),
    roots: signal<MwsNode[]>(roots),
    offlineClients: signal<MwsOfflineClient[]>([]),
    pollError: signal(false),
    extraFeaturesAvailability: statusService.extraFeaturesAvailability.asReadonly(),
    extraFeaturesPresentation: statusService.extraFeaturesPresentation.asReadonly(),
    extraFeaturesSetupReasons: statusService.extraFeaturesSetupReasons.asReadonly(),
    lastUpdatedAt: signal<number | null>(null),
    freshnessNow: signal(Date.now()),
    start: vi.fn(),
    retry: vi.fn(),
  };
}

function render(
  data: FakeData,
  pageRoute?: PageRoute,
  openNodeDrawer: ReturnType<typeof vi.fn> = vi.fn(),
  navigation?: HostNavigation,
  openClientDrawer: ReturnType<typeof vi.fn> = vi.fn(),
): ReturnType<typeof TestBed.createComponent<AppComponent>> {
  TestBed.overrideProvider(MwsDataService, {useValue: data});
  TestBed.overrideProvider(MwsdStatusService, {useValue: data.statusService});

  if (pageRoute !== undefined) {
    TestBed.overrideProvider(MWS_PAGE_ROUTE, {useValue: pageRoute});
  }

  if (navigation !== undefined) {
    TestBed.overrideProvider(HOST_NAVIGATION, {useValue: navigation});
  }

  const fixture = TestBed.createComponent(AppComponent);

  fixture.componentRef.setInput('openNodeDrawer', openNodeDrawer);
  fixture.componentRef.setInput('openClientDrawer', openClientDrawer);
  fixture.detectChanges();

  return fixture;
}

function fixtureRoots(): MwsNode[] {
  return buildMap(
    fixtureMwsNodes(),
    [],
    {
      mac: '02:7d:4a:91:c3:10',
      ip: null,
      name: 'Router',
      model: null,
      firmware: null,
      interfaceUptime: null,
      isOnline: true,
    },
  );
}

describe('AppComponent', () => {
  it('updates the visible graph controls after a locale switch', () => {
    const fixture = render(fakeData('ready', fixtureRoots()));
    const controls = fixture.nativeElement.querySelector<HTMLElement>('mws-map-graph .graph-view-controls');

    expect(controls?.getAttribute('aria-label')).toBe('View controls');
    testI18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect(controls?.getAttribute('aria-label')).toBe('Управление видом');
  });

  beforeEach(async () => {
    TestBed.resetTestingModule();

    testI18n = createTestI18n(enCatalog);
    testPluginContext = createTestPluginContext();

    await resolveComponentResources((url: string) => {
      if (url.endsWith('app.component.html')) {
        return Promise.resolve(appTemplate);
      }

      if (url.endsWith('app.component.scss')) {
        return Promise.resolve(appStyles);
      }

      if (url.endsWith('mws-graph.component.scss')) {
        return Promise.resolve(graphStyles);
      }

      if (url.endsWith('clients-table.component.html')) {
        return Promise.resolve(clientsTableTemplate);
      }

      if (url.endsWith('clients-table.component.scss')) {
        return Promise.resolve(clientsTableStyles);
      }

      if (url.endsWith('nodes-table.component.html')) {
        return Promise.resolve(nodesTableTemplate);
      }

      if (url.endsWith('nodes-table.component.scss')) {
        return Promise.resolve(nodesTableStyles);
      }

      if (url.endsWith('settings-tab.component.html')) {
        return Promise.resolve(settingsTabTemplate);
      }

      if (url.endsWith('settings-tab.component.scss')) {
        return Promise.resolve(settingsTabStyles);
      }

      if (url.endsWith('transition-log-tab.component.html')) {
        return Promise.resolve(transitionLogTabTemplate);
      }

      if (url.endsWith('transition-log-tab.component.scss')) {
        return Promise.resolve(transitionLogTabStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [AppComponent],
      providers: [
        {
          provide: MwsDataService,
          useValue: undefined,
        },
        {
          provide: MwsdStatusService,
          useValue: undefined,
        },
        {
          provide: DEVICE_INFO,
          useValue: HOST,
        },
        {
          provide: DEVICE_CLIENTS,
          useValue: testPluginContext.clients?.source,
        },
        {
          provide: DEVICE_MWS,
          useValue: testPluginContext.mws?.source,
        },
        {
          provide: HOST_NAVIGATION,
          useValue: {href: () => undefined, navigate: () => false},
        },
        {
          provide: MWSD_BACKEND,
          useValue: null,
        },
        {
          provide: PLUGIN_TIMERS,
          useValue: testPluginContext.context.timers,
        },
        ExtraFeaturesBannerStore,
        ParentHistoryService,
        {
          provide: PLUGIN_STORAGE,
          useValue: new FakePluginStorage(),
        },
        {
          provide: SHARED_PLUGIN_STORAGE,
          useValue: new FakePluginStorage(),
        },
        {
          provide: OVERLAY,
          useValue: {open: vi.fn(), closeAll: vi.fn()},
        },
        {
          provide: TRANSLATOR,
          useFactory: () => createTranslatorSignals(testI18n, inject(DestroyRef)),
        },
        NodePositionStore,
        NodeTableColumnsStore,
        ClientsViewStore,
        RssiThresholdsStore,
        LoadThresholdsStore,
        {
          provide: WlanConfigStore,
          useValue: {security: signal(null), state: signal('ready'), start: vi.fn()},
        },
        {
          provide: ClientZonesStore,
          useValue: {zones: signal({entries: new Map(), controllerCid: null}), refresh: refreshClientZones},
        },
        {
          provide: NodeLoadService,
          useValue: {
            results: signal(new Map()),
            forNode: () => ({wifi24: {kind: 'no-data'}, wifi5: {kind: 'no-data'}, worst: {kind: 'no-data'},
              highlighted: false}),
          },
        },
        {
          provide: MwsApiService,
          useValue: {
            showSystemSettings: () =>
              of({
                backhaulEnabled: true,
                autoApShutdownEnabled: true,
                autoUpdateEnabled: true,
                autoUpdateSchedule: null,
                schedules: {},
              }),
          },
        },
        {
          provide: MwsWriteService,
          useValue: {
            setBackhaul: () => Promise.resolve({ok: true, steps: []}),
            setAutoApShutdown: () => Promise.resolve({ok: true, steps: []}),
            setAutoUpdate: () => Promise.resolve({ok: true, steps: []}),
            setAutoUpdateSchedule: () => Promise.resolve({ok: true, steps: []}),
          },
        },
      ],
    }).compileComponents();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    testPluginContext.unmount();

    for (const context of confirmationContexts) {
      context.unmount();
    }

    confirmationContexts.length = 0;
  });

  it('forwards status-service Signals through the real read-only data facade', () => {
    const statusService = writableStatusServiceDouble();

    TestBed.overrideProvider(MwsdStatusService, {useValue: statusService});
    TestBed.overrideProvider(MwsDataService, {useClass: MwsDataService});

    const data = TestBed.inject(MwsDataService);

    expect(data.extraFeaturesAvailability).toBe(statusService.extraFeaturesAvailability);
    expect(data.extraFeaturesPresentation).toBe(statusService.extraFeaturesPresentation);
    expect(data.extraFeaturesSetupReasons).toBe(statusService.extraFeaturesSetupReasons);

    statusService.extraFeaturesAvailability.set('active');
    statusService.extraFeaturesPresentation.set('taking-longer');
    statusService.extraFeaturesSetupReasons.set(['capability']);

    expect(data.extraFeaturesAvailability()).toBe('active');
    expect(data.extraFeaturesPresentation()).toBe('taking-longer');
    expect(data.extraFeaturesSetupReasons()).toEqual(['capability']);
  });

  it('starts the data service and shows the loading state', () => {
    const data = fakeData('loading');
    const fixture = render(data);

    expect(data.start).toHaveBeenCalledOnce();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Loading');
  });

  describe('connection hints', () => {
    const historyService = (
      history: ParentHistory | null,
    ): {
      history: WritableSignal<ParentHistory | null>;
      watch: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    } => {
      const release = vi.fn();

      return {history: signal(history), watch: vi.fn(() => release), release};
    };
    const extenderOf = (roots: MwsNode[]): MwsNode => {
      const extender = roots[0]?.children[0]?.node;

      if (extender === undefined) {
        throw new Error('fixture roots missing an extender');
      }

      return extender;
    };
    const flappingHistory = (extender: MwsNode): ParentHistory => {
      const now = Math.floor(Date.now() / 1000);
      const link = {type: 'wireless' as const, rssi: -60, txrate: null, speed: null, cost: null};

      return {
        state: 'ok',
        since: now - 86_400,
        events: [10, 20, 30].map((minutes) => ({
          t: now - minutes * 60,
          mac: extender.mac,
          kind: 'parent' as const,
          from: null,
          to: '02:7d:4a:91:c3:10',
          link,
          late: false,
        })),
        nodes: new Map([[extender.mac, {
          parent: '02:7d:4a:91:c3:10',
          linkType: 'wireless' as const,
          since: now - 3600,
          recent: {rssiMedian: -60, txrateMedian: null, samples: 10},
          parents: [],
        }]]),
      };
    };

    it('reads the history for the table while the page is open and stops when it closes', () => {
      const service = historyService(null);

      TestBed.overrideProvider(ParentHistoryService, {useValue: service});

      const fixture = render(fakeData('ready', fixtureRoots()));

      expect(service.watch).toHaveBeenCalledExactlyOnceWith('table');
      expect(service.release).not.toHaveBeenCalled();

      fixture.destroy();

      expect(service.release).toHaveBeenCalledOnce();
    });

    it('gives the nodes table the hints worked out from the history', () => {
      const roots = fixtureRoots();
      const extender = extenderOf(roots);

      TestBed.overrideProvider(ParentHistoryService, {useValue: historyService(flappingHistory(extender))});

      const fixture = render(fakeData('ready', roots));
      const table = fixture.debugElement.query(By.directive(MwsNodesTableComponent));
      const given = (table.componentInstance as MwsNodesTableComponent).hints();

      expect([...given.keys()]).toEqual([extender.mac]);
      expect(given.get(extender.mac)?.map((hint) => hint.kind)).toEqual(['flapping']);
    });

    it('gives no hints without a history', () => {
      const fixture = render(fakeData('ready', fixtureRoots()));
      const table = fixture.debugElement.query(By.directive(MwsNodesTableComponent));

      expect((table.componentInstance as MwsNodesTableComponent).hints().size).toBe(0);
    });
  });

  describe('alerts', () => {
    const wlanStore = (): {
      security: WritableSignal<WlanSecurity | null>;
      state: Signal<string>;
      start: ReturnType<typeof vi.fn>;
    } => ({
      security: signal<WlanSecurity | null>(null),
      state: signal('ready'),
      start: vi.fn(),
    });
    const alertIcons = (fixture: {nativeElement: HTMLElement}): number =>
      fixture.nativeElement.querySelectorAll('mws-map-graph svg.node-icon[data-icon="circle-alert"]').length;

    it('starts the Wi-Fi network store with the page', () => {
      const store = wlanStore();

      TestBed.overrideProvider(WlanConfigStore, {useValue: store});
      render(fakeData('ready', fixtureRoots()));

      expect(store.start).toHaveBeenCalledOnce();
    });

    it('draws the alerts of the nodes on the map', () => {
      const roots = fixtureRoots();
      const extender = roots[0]?.children[0]?.node;

      if (extender === undefined) {
        throw new Error('fixture roots missing an extender');
      }

      extender.deviceErrors = ['boom'];

      const fixture = render(fakeData('ready', roots));

      expect(alertIcons(fixture)).toBe(1);
    });

    it('gives the same alerts to the nodes table', () => {
      const roots = fixtureRoots();
      const extender = roots[0]?.children[0]?.node;

      if (extender === undefined) {
        throw new Error('fixture roots missing an extender');
      }

      extender.deviceErrors = ['boom'];

      const fixture = render(fakeData('ready', roots));
      const table = fixture.debugElement.query(By.directive(MwsNodesTableComponent));
      const given = (table.componentInstance as MwsNodesTableComponent).alerts();

      expect([...given.keys()]).toEqual([extender.id]);
      expect(given.get(extender.id)?.map((alert) => alert.kind)).toEqual(['device-error']);
    });

    it('works out the Wi-Fi security alerts once the store has the networks', () => {
      const roots = fixtureRoots();
      const extender = roots[0]?.children[0]?.node;

      if (extender === undefined) {
        throw new Error('fixture roots missing an extender');
      }

      extender.capabilities = {wpa3: false};

      const store = wlanStore();

      TestBed.overrideProvider(WlanConfigStore, {useValue: store});

      const fixture = render(fakeData('ready', roots));

      expect(alertIcons(fixture)).toBe(0);

      store.security.set({
        networks: [{
          id: 'DEFAULT__',
          ssid: 'Home',
          enabled: true,
          bands: ['0'],
          segment: 'Bridge0',
          encryption: 'wpa3',
          hasPsk: true,
          saeExtKey: false,
          gcmp256: false,
        }],
        radiusSegments: new Set(),
      });
      fixture.detectChanges();

      expect(alertIcons(fixture)).toBe(1);
    });
  });

  it('shows the retry button in the error state and wires it to retry()', () => {
    const data = fakeData('error');
    const fixture = render(data);
    const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('.state mndw-button');

    button?.click();
    expect(data.retry).toHaveBeenCalledOnce();
  });

  it('shows the unsupported state', () => {
    const unsupported = fakeData('unsupported');

    expect((render(unsupported).nativeElement as HTMLElement).textContent).toContain('not an MWS controller');
  });

  it('renders a controller-only map when no extenders are ready', () => {
    const controllerOnly = fakeData(
      'ready',
      buildMap(
        [],
        [],
        {
          mac: '02:7d:4a:91:c3:10',
          ip: null,
          name: 'Router',
          model: null,
          firmware: null,
          interfaceUptime: null,
          isOnline: true,
        },
      ),
    );
    const element = render(controllerOnly).nativeElement as HTMLElement;

    expect(element.querySelector('mws-map-graph')).not.toBeNull();
    expect(element.textContent).not.toContain('No extenders found');
  });

  it('renders the graph when ready and opens the drawer on node selection', () => {
    const data = fakeData('ready', fixtureRoots());
    const open = vi.fn();
    const fixture = render(data, undefined, open);
    const node = (fixture.nativeElement as HTMLElement).querySelector<SVGGElement>('g.node');

    expect(node).not.toBeNull();
    node?.dispatchEvent(new MouseEvent('click', {bubbles: true}));
    expect(open).toHaveBeenCalledWith(expect.any(String), 'Mesh node', expect.any(Function));
  });

  it('opens the drawer with the translated generic title', () => {
    const open = vi.fn();
    const fixture = render(fakeData('ready', fixtureRoots()), undefined, open);
    const node = (fixture.nativeElement as HTMLElement).querySelector<SVGGElement>('g.node');

    testI18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();
    node?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    expect(open).toHaveBeenCalledWith(expect.any(String), 'Узел сети', expect.any(Function));
  });

  it('opens a device drawer from the clients table by MAC', async () => {
    const roots = fixtureRoots();
    const root = roots[0];

    if (root === undefined) {
      throw new Error('test root not found');
    }

    roots[0] = {
      ...root,
      clients: [{
        mac: '02:7d:4a:91:c3:43',
        name: 'Phone Anna',
        registered: true,
        ip: '192.168.1.23',
        uptime: 192,
        lastSeen: 12,
        connection: 'wifi',
        port: null,
        speed: null,
        active: true,
      }],
    };

    const openClient = vi.fn();
    const fixture = render(fakeData('ready', roots), undefined, undefined, undefined, openClient);
    const table = fixture.nativeElement.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
      'mws-clients-table mndw-table',
    );

    if (table === null) {
      throw new Error('client table not found');
    }

    await table.updateComplete;

    const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      'mws-clients-table .client-name',
    );

    expect(button?.getAttribute('aria-label')).toBe('Open Phone Anna');
    button?.click();

    expect(openClient).toHaveBeenCalledWith('02:7d:4a:91:c3:43', 'Device');
  });

  it('gives the clients table the clients that are not online that the data service keeps', async () => {
    const data = fakeData('ready', fixtureRoots());

    data.offlineClients.set([{
      mac: '02:7d:4a:91:c3:77',
      name: 'Phone Boris',
      registered: true,
      ip: null,
      uptime: null,
      lastSeen: null,
      connection: 'unknown',
      port: null,
      speed: null,
      active: false,
      remembered: null,
    }]);

    const fixture = render(data);

    // They are drawn once the saved choice of the switch is read.
    await fixture.whenStable();
    fixture.detectChanges();

    const table = fixture.nativeElement.querySelector<HTMLElement & {updateComplete: Promise<unknown>}>(
      'mws-clients-table mndw-table',
    );

    await table?.updateComplete;

    const names = [...fixture.nativeElement.querySelectorAll<HTMLElement>('mws-clients-table .client-name')]
      .map((button) => button.getAttribute('aria-label'));

    expect(names).toContain('Open Phone Boris');
  });

  it('leaves the page title to the host frame', () => {
    const element = render(fakeData('ready', fixtureRoots())).nativeElement as HTMLElement;

    expect(element.querySelector('header')).toBeNull();
    expect(element.querySelector('h1')).toBeNull();
    expect(element.querySelector('.page-status')).toBeNull();
  });

  it('renders Map, Nodes, and Clients tabs when ready', () => {
    const fixture = render(fakeData('ready', fixtureRoots()));
    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('mndw-tabs.map-tabs')).not.toBeNull();
    expect(element.querySelectorAll('mndw-tab')).toHaveLength(5);
    expect(element.querySelector('mndw-tab#map')?.textContent).toContain('Map');
    expect(element.querySelector('mndw-tab#nodes')?.textContent).toContain('Nodes');
    expect(element.querySelector('mndw-tab#clients')?.textContent).toContain('Clients');
    expect(element.querySelector('mndw-tab#settings')?.textContent).toContain('Settings');
    expect(element.querySelector('mndw-tab#transition-log')?.textContent).toContain('Transition log');
    expect(element.querySelector('mndw-tab-panel[for="map"] mws-map-graph')).not.toBeNull();
    expect(element.querySelector('mndw-tab-panel[for="nodes"] mws-nodes-table')).not.toBeNull();
    expect(element.querySelector('mndw-tab-panel[for="clients"] mws-clients-table')).not.toBeNull();
    expect(element.querySelector('mndw-tab-panel[for="settings"] mws-settings-tab')).not.toBeNull();
    expect(element.querySelector('mndw-tab-panel[for="transition-log"] mws-transition-log-tab')).not.toBeNull();
  });

  it('clears positions only after auto-layout confirmation', async () => {
    const clear = vi.fn(() => Promise.resolve());
    const {confirm, overlay} = presetConfirm(true);

    TestBed.overrideProvider(OVERLAY, {useValue: overlay});

    const fixture = render(fakeData('ready', fixtureRoots()));
    const positions = fixture.componentInstance.positions;

    vi.spyOn(positions, 'clear').mockImplementation(clear);
    await (fixture.componentInstance as unknown as {autoLayout: () => Promise<void>}).autoLayout();

    expect(confirm).toHaveBeenCalledWith({
      title: 'Reset map layout?',
      message: 'This removes saved node positions for this session.',
      confirmLabel: 'Confirm',
      danger: true,
    });
    expect(clear).toHaveBeenCalledOnce();
  });

  it('does not clear positions after auto-layout cancellation', async () => {
    const clear = vi.fn(() => Promise.resolve());
    const {overlay} = presetConfirm(false);

    TestBed.overrideProvider(OVERLAY, {useValue: overlay});

    const fixture = render(fakeData('ready', fixtureRoots()));

    vi.spyOn(fixture.componentInstance.positions, 'clear').mockImplementation(clear);
    await (fixture.componentInstance as unknown as {autoLayout: () => Promise<void>}).autoLayout();

    expect(clear).not.toHaveBeenCalled();
  });

  it('maps the Nodes child path and tab change to /nodes', () => {
    const childPath$ = new BehaviorSubject('/nodes');
    const navigate = vi.fn(() => Promise.resolve(undefined));
    const pageRoute = {childPath$, navigate} as unknown as PageRoute;
    const fixture = render(fakeData('ready', fixtureRoots()), pageRoute);
    const tabs = fixture.nativeElement.querySelector('mndw-tabs') as HTMLElement & {value: string};

    expect(tabs.value).toBe('nodes');

    tabs.dispatchEvent(new CustomEvent('mndwtabchange', {detail: {value: 'nodes'}}));
    fixture.detectChanges();

    expect(navigate).toHaveBeenCalledWith('/nodes');
  });

  it('shares Nodes activation with map selection and the drawer', async () => {
    const open = vi.fn();
    const fixture = render(fakeData('ready', fixtureRoots()), undefined, open);
    const table = fixture.nativeElement.querySelector('mndw-table') as HTMLElement & {updateComplete: Promise<unknown>};

    await table.updateComplete;

    const button = fixture.nativeElement.querySelector<HTMLButtonElement>(
      'mws-nodes-table button.node-name[aria-label="Open Router"]',
    );

    button?.click();
    fixture.detectChanges();

    expect(open).toHaveBeenCalledWith('02:7d:4a:91:c3:10', 'Mesh node', expect.any(Function));
    expect(fixture.nativeElement.querySelector('mws-map-graph g.node.selected')).not.toBeNull();
  });

  it('maps page child paths to tabs and navigates tab changes', () => {
    const childPath$ = new BehaviorSubject('/clients');
    const navigate = vi.fn(() => Promise.resolve(undefined));
    const pageRoute = {childPath$, navigate} as unknown as PageRoute;
    const fixture = render(fakeData('ready', fixtureRoots()), pageRoute);
    const tabs = fixture.nativeElement.querySelector('mndw-tabs') as HTMLElement & {value: string};

    expect(tabs.value).toBe('clients');

    tabs.dispatchEvent(new CustomEvent('mndwtabchange', {detail: {value: 'map'}}));
    fixture.detectChanges();

    expect(navigate).toHaveBeenCalledWith('/topology');
    expect(tabs.value).toBe('map');
  });

  it('maps root and unknown child paths to Map', () => {
    const childPath$ = new BehaviorSubject('/unknown');
    const pageRoute = {childPath$, navigate: vi.fn(() => Promise.resolve(undefined))} as unknown as PageRoute;
    const fixture = render(fakeData('ready', fixtureRoots()), pageRoute);
    const tabs = fixture.nativeElement.querySelector('mndw-tabs') as HTMLElement & {value: string};

    expect(tabs.value).toBe('map');

    childPath$.next('');
    fixture.detectChanges();

    expect(tabs.value).toBe('map');
  });

  it('replaces the base route with the default topology child route', () => {
    const childPath$ = new BehaviorSubject('');
    const navigate = vi.fn(() => Promise.resolve(undefined));
    const pageRoute = {childPath$, navigate} as unknown as PageRoute;

    render(fakeData('ready', fixtureRoots()), pageRoute);

    expect(navigate).toHaveBeenCalledWith('/topology', {replace: true});
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it('does not subscribe or navigate when optional page route is absent', () => {
    const fixture = render(fakeData('ready', fixtureRoots()));
    const tabs = fixture.nativeElement.querySelector('mndw-tabs') as HTMLElement & {value: string};

    tabs.dispatchEvent(new CustomEvent('mndwtabchange', {detail: {value: 'clients'}}));
    fixture.detectChanges();

    expect(tabs.value).toBe('clients');
  });

  it('reads the client zones only while the Clients tab is shown', () => {
    refreshClientZones.mockClear();

    const fixture = render(fakeData('ready', fixtureRoots()));
    const tabs = fixture.nativeElement.querySelector('mndw-tabs') as HTMLElement;

    expect(refreshClientZones).not.toHaveBeenCalled();

    tabs.dispatchEvent(new CustomEvent('mndwtabchange', {detail: {value: 'clients'}}));
    fixture.detectChanges();

    expect(refreshClientZones).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes from page child paths during teardown', () => {
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => ({unsubscribe}));
    const pageRoute = {
      childPath$: {subscribe},
      navigate: vi.fn(() => Promise.resolve(undefined)),
    } as unknown as PageRoute;
    const fixture = render(fakeData('ready', fixtureRoots()), pageRoute);

    fixture.destroy();

    expect(subscribe).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('shows the non-blocking banner when pollError is set', () => {
    const data = fakeData('ready', fixtureRoots());

    data.pollError.set(true);

    const fixture = render(data);

    expect((fixture.nativeElement as HTMLElement).querySelector('[role="alert"]')).not.toBeNull();
  });

  it('offers retry when starting takes longer than expected', () => {
    const data = fakeData('ready', fixtureRoots());

    data.statusService.extraFeaturesPresentation.set('taking-longer');

    const fixture = render(data);
    const banner = fixture.nativeElement.querySelector<HTMLElement>('.extra-features-taking-longer');

    expect(banner?.textContent).toContain('taking longer than expected');
    banner?.querySelector('mndw-button')?.dispatchEvent(new Event('click', {bubbles: true}));
    expect(data.retry).toHaveBeenCalledOnce();
  });

  it('shows and dismisses the unavailable setup banner after storage load', async () => {
    const data = fakeData('ready', fixtureRoots());
    const target = {kind: 'settings', tab: 'plugins'} as const;
    const href = vi.fn(() => '/host/settings/plugins');
    const navigate = vi.fn(() => true);
    const navigation: HostNavigation = {
      href,
      navigate,
    };

    data.statusService.extraFeaturesPresentation.set('unavailable');
    data.statusService.extraFeaturesSetupReasons.set(['capability']);

    const fixture = render(data, undefined, vi.fn(), navigation);

    await vi.waitFor(() => {
      expect(fixture.nativeElement.querySelector('.extra-features-setup')).not.toBeNull();
    });

    const banner = fixture.nativeElement.querySelector<HTMLElement>('.extra-features-setup');

    expect(banner?.getAttribute('role')).toBe('status');

    const link = banner?.querySelector<HTMLAnchorElement>('a');

    expect(href).toHaveBeenCalledWith(target);
    expect(link?.getAttribute('href')).toBe('/host/settings/plugins');

    const click = new MouseEvent('click', {bubbles: true, cancelable: true});

    link?.dispatchEvent(click);

    expect(navigate).toHaveBeenCalledWith(target);
    expect(click.defaultPrevented).toBe(true);
    banner?.querySelector<HTMLButtonElement>('[data-action="dismiss-extra-features"]')?.click();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.extra-features-setup')).toBeNull();
  });

  it('omits the Settings action when host navigation has no href', async () => {
    const data = fakeData('ready', fixtureRoots());

    data.statusService.extraFeaturesPresentation.set('unavailable');

    const fixture = render(data);

    await vi.waitFor(() => {
      expect(fixture.nativeElement.querySelector('.extra-features-setup')).not.toBeNull();
    });

    expect(fixture.nativeElement.querySelector('.extra-features-setup a')).toBeNull();
  });

  it('does not show setup banner when unavailable state has no extenders', async () => {
    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    const data = fakeData('ready', [{...controller, children: []}]);

    data.statusService.extraFeaturesPresentation.set('unavailable');

    const fixture = render(data);

    await vi.waitFor(() =>
      expect(
        (fixture.componentInstance as unknown as {bannerStore: {loaded: () => boolean}}).bannerStore.loaded(),
      ).toBe(true)
    );

    expect(fixture.nativeElement.querySelector('.extra-features-setup')).toBeNull();
  });

  it('uses extender-session setup copy when extender authentication is missing', async () => {
    const data = fakeData('ready', fixtureRoots());

    data.statusService.extraFeaturesPresentation.set('unavailable');
    data.statusService.extraFeaturesSetupReasons.set(['extender-session']);

    const fixture = render(data);

    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.extra-features-setup')).not.toBeNull());

    expect((fixture.nativeElement.querySelector('.extra-features-setup') as HTMLElement).textContent)
      .toContain('Configure authenticated extender sessions');
  });

  it('replaces setup banner with non-dismissible limited status', async () => {
    const data = fakeData('ready', fixtureRoots());

    data.statusService.extraFeaturesPresentation.set('unavailable');

    const fixture = render(data);

    await vi.waitFor(() => expect(fixture.nativeElement.querySelector('.extra-features-setup')).not.toBeNull());
    data.statusService.extraFeaturesAvailability.set('limited');
    data.statusService.extraFeaturesPresentation.set('limited');
    fixture.detectChanges();

    const status = fixture.nativeElement.querySelector<HTMLElement>('.extra-features-limited');

    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.textContent).toContain('Extra features are temporarily unavailable. Retrying…');
    expect(status?.querySelector('button')).toBeNull();
    expect(fixture.nativeElement.querySelector('.extra-features-setup')).toBeNull();
  });

  it('does not show limited retry status when current availability is blocked', () => {
    const data = fakeData('ready', fixtureRoots());

    data.statusService.extraFeaturesAvailability.set('blocked');
    data.statusService.extraFeaturesPresentation.set('limited');

    const fixture = render(data);

    expect(fixture.nativeElement.querySelector('.extra-features-limited')).toBeNull();
  });

  it('labels large mock mode with its generated size', () => {
    const data = fakeData('ready', fixtureRoots());

    TestBed.overrideProvider(MWS_MOCK_OPTIONS, {useValue: {mode: 'large', extenders: 20, clients: 100}});

    const fixture = render(data);

    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Mock data: 20 extenders · 100 clients');

    testI18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect((fixture.nativeElement as HTMLElement).textContent)
      .toContain('Тестовые данные: ретрансляторов — 20, клиентов — 100');
  });
});
