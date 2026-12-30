import {BehaviorSubject, NEVER, Observable, ReplaySubject, Subject, filter, of, takeUntil} from 'rxjs';
import {type BackendClient, createBackendClient} from '../backend-client.js';
import type {
  DeviceInfo,
  HostNavigation,
  HostTarget,
  LeaveGuard,
  PageNavigation,
  PagePluginContext,
  PageRoute,
  PluginContext,
  WidgetPluginContext,
} from '../context.js';
import type {MndwEvent, PluginEventFacade} from '../event-schema.js';
import {askCanLeave, askCanUnload, assertLeaveGuard} from '../leave-guard.js';
import type {PluginI18n} from '../i18n.js';
import type {DurationFormatOptions} from '../translator.js';
import {MNDW_TOKENS, type MndwThemeName} from '../tokens.js';
import type {PaletteTokenMap} from '../palette.js';
import {type PluginRciManager, type PluginRciManagerMethod, createPluginRci} from '../rci.js';
import type {PluginTelemetry} from '../telemetry-client.js';
import type {PluginToastOptions, PluginToastShortcutOptions, PluginToasts} from '../toast.js';
import type {PluginStorage} from '../storage.js';
import {createTestPluginStorage} from './storage.js';
import {
  type TileAction,
  type TileGridSize,
  type TileLayout,
  type TileSize,
  type WidgetTile,
  assertTileActions,
  classifyTileSize,
} from '../tile.js';
import {type PageAction, type PageHeaderPlacement, type PluginPage} from '../page.js';
import type {Ticker, TickerTick} from '../ticker.js';
import {createPluginTimers} from '../timers.js';
import {createTestI18n} from './i18n.js';
import {type TestInterfaces, type TestInterfacesOptions, createTestInterfaces} from './interfaces.js';
import {type TestClients, type TestClientsOptions, createTestClients} from './clients.js';
import {type TestHistory, type TestHistoryOptions, createTestHistory} from './history.js';
import {type TestMws, type TestMwsOptions, createTestMws} from './mws.js';
import {type TestPolicies, type TestPoliciesOptions, createTestPolicies} from './policies.js';
import {type TestOverlay, type TestOverlayOptions, createTestOverlay} from './overlay.js';

/** A tile size the fixture accepts; what is not given keeps its current value. */
export interface TestTileSize {
  /** Defaults to `'grid'`. */
  layout?: TileLayout;
  /** Content-box width in CSS px. Defaults to 480. */
  width?: number;
  /** Content-box height in CSS px; ignored in the mobile layout. Defaults to 240. */
  height?: number;
  /** Size in grid units; ignored in the mobile layout. Defaults to 4×4. */
  grid?: TileGridSize | null;
}

// jsdom and happy-dom report no root font size, so the fixture classifies at the browser default.
const TEST_ROOT_FONT_PX = 16;
const DEFAULT_TILE_WIDTH = 480;
const DEFAULT_TILE_HEIGHT = 240;
const DEFAULT_TILE_GRID: TileGridSize = {w: 4, h: 4};

function assertTileMeasure(name: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new TypeError(`Tile size ${name} must be a finite number of at least 0.`);
  }
}

function buildTileSize(next: TestTileSize, current: TileSize | undefined): TileSize {
  assertTileMeasure('width', next.width);
  assertTileMeasure('height', next.height);

  const layout = next.layout ?? current?.layout ?? 'grid';
  const width = Math.round(next.width ?? current?.width ?? DEFAULT_TILE_WIDTH);
  const mobile = layout === 'mobile';
  const height = mobile ? null : Math.round(next.height ?? current?.height ?? DEFAULT_TILE_HEIGHT);
  // An explicit null stays null; the default comes back only when there is no desktop size to keep.
  const keptGrid = current === undefined || current.layout === 'mobile' ? DEFAULT_TILE_GRID : current.grid;
  const gridInput = next.grid === undefined ? keptGrid : next.grid;
  const grid = mobile || gridInput === null ? null : Object.freeze({w: gridInput.w, h: gridInput.h});

  return Object.freeze({
    layout,
    width,
    height,
    ...classifyTileSize({width, height}, TEST_ROOT_FONT_PX),
    grid,
  });
}

function sameTileSize(a: TileSize, b: TileSize): boolean {
  return a.layout === b.layout && a.width === b.width && a.height === b.height && a.grid?.w === b.grid?.w
    && a.grid?.h === b.grid?.h;
}

export interface TestPluginContextOptions {
  kind?: 'widget' | 'page';
  /** Page kind only: the manifest's `frame` value. Defaults to true; ignored for widgets. */
  frame?: boolean;
  appearance?: {
    theme?: MndwThemeName;
    palette?: PaletteTokenMap;
  };
  /**
   * Replaces a storage scope. By default `shared` refuses what the device refuses (see `createTestPluginStorage`)
   * and `instance` has no limits.
   */
  storage?: {
    instance?: PluginStorage;
    shared?: PluginStorage;
  };
  device?: {
    info?: DeviceInfo;
    rci?: Partial<Pick<PluginRciManager, PluginRciManagerMethod>>;
    /** Replies and `apply()` answer for `device.interfaces`; see {@link TestInterfacesOptions}. */
    interfaces?: TestInterfacesOptions;
    /** Test sources for `device.domain` services. Use `false` to model a host without `device.domain`. */
    domain?: false | {policies?: TestPoliciesOptions; clients?: TestClientsOptions; mws?: TestMwsOptions};
  };
  timers?: {
    createTicker?: () => Ticker;
  };
  i18n?: PluginI18n;
  backend?: BackendClient;
  telemetry?: Partial<PluginTelemetry>;
  /** The history the plugin's backend recorded; see {@link TestHistoryOptions}. Omitted: the plugin has no `history`. */
  history?: TestHistoryOptions;
  /** Presets the answer returned by `context.overlay.confirm()`; see {@link TestOverlayOptions}. */
  overlay?: TestOverlayOptions;
  pageRoute?: PageRoute;
  instanceId?: string;
  events?: boolean;
  /** Widget kind only: the initial `context.tile.size`. Defaults to a 480×240 px tile in the desktop grid. */
  tile?: {size?: TestTileSize};
}

export type TestPluginToastCall =
  | {readonly type: 'show'; readonly options: PluginToastOptions; readonly handleId: number}
  | {
    readonly type: 'success' | 'info' | 'warning' | 'error';
    readonly message: string;
    readonly options?: PluginToastShortcutOptions;
    readonly handleId: number;
  }
  | {readonly type: 'dismiss'; readonly key: string}
  | {readonly type: 'handle.dismiss'; readonly handleId: number};

export interface TestPluginContext<C extends PluginContext = PluginContext> {
  readonly context: C;
  readonly navigationCalls: HostTarget[];
  /** Titles passed to the default widget `setTileTitle` recorder. */
  readonly tileTitles: string[];
  readonly tile: {
    /** Latest action set, copied from the plugin's input. */
    readonly actions: readonly TileAction[];
    /** Header slot after first use, attached to `document.body` until `unmount()`. */
    readonly slot: HTMLElement | null;
    /** Number of `fitHeight()` calls made before `unmount()`. */
    readonly fitHeightCalls: number;
    /** Runs an enabled action with a button anchor. Throws when its id is missing or disabled. */
    click(id: string): void;
  };
  readonly page: {
    /** Titles passed to `page.setTitle` before `unmount()`. */
    readonly titles: string[];
    /** Latest action set, copied from the plugin's input. */
    readonly actions: readonly PageAction[];
    /** Header slots after first use, attached to `document.body` until `unmount()`. */
    readonly slots: {readonly end: HTMLElement | null; readonly afterTitle: HTMLElement | null};
    /** Runs an enabled action with a button anchor. Throws when its id is missing or disabled. */
    click(id: string): void;
  };
  /** Toast calls and returned-handle dismissals in invocation order. */
  readonly toastCalls: TestPluginToastCall[];
  /** The fake behind `context.device.interfaces`: set the replies it serves and read the calls the plugin made. */
  readonly interfaces: TestInterfaces;
  /** The fake behind `context.device.domain.policies`, when the fixture includes that service. */
  readonly policies: TestPolicies | undefined;
  /** The fake behind `context.device.domain.clients`, when the fixture includes that service. */
  readonly clients: TestClients | undefined;
  /** The fake behind `context.device.domain.mws`, when the fixture includes that service. */
  readonly mws: TestMws | undefined;
  /** The fake behind `context.history`: its seeded series, the calls the plugin made, and an open/closed switch. */
  readonly history: TestHistory;
  /** The `context.overlay` service: layers are mounted into the test DOM; list, close or cancel them from here. */
  readonly overlay: TestOverlay;
  /**
   * Plays "the user tries to leave": asks the guards registered with `navigation.guard` the way the host does, in
   * registration order, until one does not answer `true`. Resolves `true` when the user would leave and `false` when
   * the page keeps them, including when a newer call or `unmount()` dropped this check. A second call while one is
   * pending aborts the first one's `signal`. An error from `canLeave` rejects with it; the host would show its own
   * "Leave / Stay" dialog there.
   */
  requestLeave(): Promise<boolean>;
  /** Plays "the tab closes": `true` means it closes without the browser's prompt, `false` means the prompt shows. */
  requestUnload(): boolean;
  setTheme(theme: MndwThemeName): void;
  setLocale(locale: string): void;
  setPalette(palette: PaletteTokenMap): void;
  /**
   * Widget fixtures only: changes `context.tile.size`. The classes follow the pixels at a 16px root font, as the host
   * classifies them, and `size$` emits once when the result differs from the current size. The mobile layout has no
   * height and no grid. Throws for a page fixture. Does nothing after `unmount()`.
   */
  setTileSize(size: TestTileSize): void;
  /** Emits a tick from each default fixture ticker; defaults to the current time. */
  tick(timestamp?: number): void;
  emitEvent(event: MndwEvent): void;
  resync(): void;
  /**
   * Releases the fixture: closes overlay layers and removes their DOM from `document.body`, stops the tickers and
   * aborts `context.signal`. Call it after each test; a fixture left mounted keeps its overlay DOM alive.
   */
  unmount(): void;
}

function eventMatchesTopics(topics: string | readonly string[], topic: string): boolean {
  const filters = (typeof topics === 'string' ? [topics] : [...topics]).flatMap((value) => value.split(','));

  return filters.some((filterValue) => {
    return filterValue === '*' || topic === filterValue || topic.startsWith(`${filterValue}.`);
  });
}

function deepFreezeEvent(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreezeEvent(item);
    }

    Object.freeze(value);

    return;
  }

  if (value === null || typeof value !== 'object') {
    return;
  }

  const prototype = Object.getPrototypeOf(value);

  // Test events follow the SDK schema; non-plain instances are outside the contract.
  if (prototype !== Object.prototype && prototype !== null) {
    return;
  }

  for (const property of Object.values(value)) {
    deepFreezeEvent(property);
  }

  Object.freeze(value);
}

function createToastRecorder(calls: TestPluginToastCall[]): PluginToasts {
  let nextHandleId = 1;
  const createHandle = (handleId: number): {dismiss: () => void} => ({
    dismiss: (): void => {
      calls.push({type: 'handle.dismiss', handleId});
    },
  });
  const show = (toastOptions: PluginToastOptions): {dismiss: () => void} => {
    const handleId = nextHandleId++;

    calls.push({type: 'show', options: toastOptions, handleId});

    return createHandle(handleId);
  };
  const shortcut = (
    type: 'success' | 'info' | 'warning' | 'error',
    message: string,
    options?: PluginToastShortcutOptions,
  ): {dismiss: () => void} => {
    const handleId = nextHandleId++;

    calls.push({
      type,
      message,
      ...(options === undefined ? {} : {options}),
      handleId,
    });

    return createHandle(handleId);
  };

  return {
    show,
    success: (message, options) => shortcut('success', message, options),
    info: (message, options) => shortcut('info', message, options),
    warning: (message, options) => shortcut('warning', message, options),
    error: (message, options) => shortcut('error', message, options),
    dismiss: (key): void => {
      calls.push({type: 'dismiss', key});
    },
  };
}

function createDeviceInfo(): DeviceInfo {
  return Object.freeze({
    deviceName: '',
    vendor: '',
    manufacturer: '',
    model: '',
    series: '',
    region: '',
    hwId: '',
    hwVersion: '',
    firmwareVersion: '',
    firmwareRelease: '',
    features: [],
    components: [],
    switchports: {list: [], layout: [], hasPortStats: false},
    usb: {ports: []},
    hasFeature: (): boolean => false,
    hasComponent: (): boolean => false,
  });
}

function createRciManager(
  overrides: Partial<Pick<PluginRciManager, PluginRciManagerMethod>> | undefined,
): PluginRciManager {
  const methods: Pick<PluginRciManager, PluginRciManagerMethod> = {
    execute: () => {
      throw new Error('test device.rci.execute not configured');
    },
    queue: () => {
      throw new Error('test device.rci.queue not configured');
    },
    initBackgroundProcess: () => {
      throw new Error('test device.rci.initBackgroundProcess not configured');
    },
    queueBackgroundProcess: () => {
      throw new Error('test device.rci.queueBackgroundProcess not configured');
    },
  };

  const manager = Object.assign(methods, overrides);

  return createPluginRci(manager);
}

function createTelemetry(ended: ReplaySubject<void>, overrides: Partial<PluginTelemetry> = {}): PluginTelemetry {
  return {
    fetchProjected: () => Promise.reject(new Error('test telemetry.fetchProjected not configured')),
    ...overrides,
    gathering$: (overrides.gathering$ ?? NEVER).pipe(takeUntil(ended.asObservable())),
  };
}

export function createTestPluginContext(
  options?: TestPluginContextOptions & {kind?: 'widget'},
): TestPluginContext<WidgetPluginContext>;
export function createTestPluginContext(
  options: TestPluginContextOptions & {kind: 'page'},
): TestPluginContext<PagePluginContext>;
export function createTestPluginContext(options: TestPluginContextOptions = {}): TestPluginContext<PluginContext> {
  const theme = new BehaviorSubject(options.appearance?.theme ?? 'light');
  const palette = new BehaviorSubject(options.appearance?.palette ?? MNDW_TOKENS);
  const ended = new ReplaySubject<void>(1);
  const fixtureI18n = createTestI18n({}, options.i18n?.locale ?? 'en');
  const i18nSource = options.i18n ?? fixtureI18n;
  const i18n: PluginI18n = Object.freeze({
    get locale(): string {
      return i18nSource.locale;
    },
    direction: i18nSource.direction,
    t: (key: string, values?: Record<string, unknown>) => i18nSource.t(key, values),
    formatNumber: (value: number, formatOptions?: Intl.NumberFormatOptions) =>
      i18nSource.formatNumber(value, formatOptions),
    formatDate: (value: Date, formatOptions?: Intl.DateTimeFormatOptions) =>
      i18nSource.formatDate(value, formatOptions),
    formatDuration: (seconds: number, durationOptions: DurationFormatOptions) =>
      i18nSource.formatDuration(seconds, durationOptions),
    formatBytes: (bytes: number) => i18nSource.formatBytes(bytes),
    formatSpeed: (bitsPerSecond: number) => i18nSource.formatSpeed(bitsPerSecond),
    locale$: i18nSource.locale$.pipe(takeUntil(ended.asObservable())),
  });
  const eventSubject = new Subject<MndwEvent>();
  const resyncSubject = new Subject<void>();
  const tickers = new Set<{tick(timestamp: number): void; destroy(): void}>();
  const injectedTickers = new Set<Ticker>();
  const navigationCalls: HostTarget[] = [];
  const tileTitles: string[] = [];
  const pageTitles: string[] = [];
  let tileActions: readonly TileAction[] = [];
  let tileSlot: HTMLElement | null = null;
  let tileMode: 'actions' | 'slot' | undefined;
  let pageActions: readonly PageAction[] = [];
  const pageSlots: {end: HTMLElement | null; afterTitle: HTMLElement | null} = {end: null, afterTitle: null};
  let pageMode: 'actions' | 'slot' | undefined;
  let fitHeightCalls = 0;
  const toastCalls: TestPluginToastCall[] = [];
  const overlay = createTestOverlay(options.overlay);
  const abortController = new AbortController();
  const leaveGuards: LeaveGuard[] = [];
  let pendingLeave: AbortController | undefined;
  let unmounted = false;
  const setTileTitle = (title: string): void => {
    if (!unmounted) {
      tileTitles.push(title);
    }
  };
  const tileSize = new BehaviorSubject(buildTileSize(options.tile?.size ?? {}, undefined));
  const tile: WidgetTile = {
    get size(): TileSize {
      return tileSize.value;
    },
    size$: tileSize.asObservable().pipe(takeUntil(ended.asObservable())),
    setTitle: setTileTitle,
    setActions: (actions): void => {
      if (unmounted) {
        return;
      }

      assertTileActions(actions);

      if (tileMode === 'slot') {
        throw new Error('Plugin "test" cannot use tile actions after useHeaderSlot().');
      }

      tileMode = 'actions';
      tileActions = actions.map((action) => ({...action}));
    },
    useHeaderSlot: (): HTMLElement => {
      if (unmounted) {
        tileSlot ??= document.createElement('div');

        return tileSlot;
      }

      if (tileMode === 'actions') {
        throw new Error('Plugin "test" cannot use the tile header slot after setActions().');
      }

      tileMode = 'slot';

      if (tileSlot === null) {
        tileSlot = document.createElement('div');
        tileSlot.className = 'mndw-grid-tile__slot';

        document.body.append(tileSlot);
      }

      return tileSlot;
    },
    fitHeight: (): void => {
      if (!unmounted) {
        fitHeightCalls += 1;
      }
    },
  };
  const pageFrame = options.frame ?? true;
  const getPageSlot = (placement: PageHeaderPlacement): HTMLElement => {
    const key = placement === 'after-title' ? 'afterTitle' : 'end';
    let slot = pageSlots[key];

    if (slot === null) {
      slot = document.createElement('div');
      slot.className = `mndw-page-frame__slot mndw-page-frame__slot--${placement}`;
      pageSlots[key] = slot;
    }

    return slot;
  };
  const page: PluginPage = {
    frame: pageFrame,
    setTitle: (title): void => {
      if (!unmounted) {
        pageTitles.push(title);
      }
    },
    setActions: (actions): void => {
      if (unmounted) {
        return;
      }

      if (!pageFrame) {
        throw new Error('Plugin "test" has no page frame ("frame": false).');
      }

      assertTileActions(actions, 'page.setActions()');

      if (pageMode === 'slot') {
        throw new Error('Plugin "test" cannot use page actions after useHeaderSlot(\'end\').');
      }

      pageMode = 'actions';
      pageActions = actions.map((action) => ({...action}));
    },
    useHeaderSlot: (placement = 'end'): HTMLElement => {
      if (unmounted) {
        return getPageSlot(placement === 'after-title' ? 'after-title' : 'end');
      }

      if (placement !== 'end' && placement !== 'after-title') {
        throw new Error('page.useHeaderSlot() placement must be "end" or "after-title".');
      }

      if (!pageFrame) {
        throw new Error('Plugin "test" has no page frame ("frame": false).');
      }

      if (placement === 'end' && pageMode === 'actions') {
        throw new Error('Plugin "test" cannot use the page end slot after setActions().');
      }

      const slot = getPageSlot(placement);

      if (placement === 'end') {
        pageMode = 'slot';
      }

      if (!slot.isConnected) {
        document.body.append(slot);
      }

      return slot;
    },
  };
  const createTicker = (): Ticker => {
    const subject = new Subject<TickerTick>();
    let running = false;
    let destroyed = unmounted;
    const ticker = {
      start: (_intervalMs: number): void => {
        if (!destroyed) {
          running = true;
        }
      },
      setInterval: (_intervalMs: number): void => {},
      stop: (): void => {
        running = false;
      },
      tick$: subject.asObservable(),
      tick: (timestamp: number): void => {
        if (running && !destroyed) {
          subject.next({timestamp, drift: 0});
        }
      },
      destroy: (): void => {
        if (destroyed) {
          return;
        }

        destroyed = true;
        running = false;

        tickers.delete(ticker);
        subject.complete();
      },
    };

    if (destroyed) {
      subject.complete();
    } else {
      tickers.add(ticker);
    }

    return ticker;
  };
  const storage = Object.freeze(Object.assign(
    Object.create(null) as PluginContext['storage'],
    {
      instance: options.storage?.instance ?? createTestPluginStorage(),
      shared: options.storage?.shared ?? createTestPluginStorage({limits: 'device'}),
    },
  ));
  const history = createTestHistory(options.history, abortController.signal);
  const interfaces = createTestInterfaces(options.device?.interfaces, abortController.signal, ended);
  const domainOption = options.device?.domain;
  const policies = domainOption === false || (domainOption !== undefined && domainOption.policies === undefined)
    ? undefined
    : createTestPolicies(domainOption?.policies, abortController.signal, ended);
  const clients = domainOption === false || (domainOption !== undefined && domainOption.clients === undefined)
    ? undefined
    : createTestClients(domainOption?.clients, abortController.signal, ended);
  const mws = domainOption === false || (domainOption !== undefined && domainOption.mws === undefined)
    ? undefined
    : createTestMws(domainOption?.mws, abortController.signal, ended);
  const domain = Object.freeze({
    ...(policies === undefined ? {} : {policies: policies.source}),
    ...(clients === undefined ? {} : {clients: clients.source}),
    ...(mws === undefined ? {} : {mws: mws.source}),
  });
  const device = Object.freeze(Object.assign(
    Object.create(null) as PluginContext['device'],
    {
      info: options.device?.info ?? createDeviceInfo(),
      rci: createRciManager(options.device?.rci),
      interfaces: interfaces.source,
      ...(domainOption === false ? {} : {domain}),
    },
  ));
  const appearance = Object.create(null) as PluginContext['appearance'];

  Object.defineProperties(
    appearance,
    {
      theme: {enumerable: true, get: () => theme.value},
      theme$: {enumerable: true, value: theme.asObservable()},
      palette: {enumerable: true, get: () => palette.value},
      palette$: {enumerable: true, value: palette.asObservable()},
    },
  );
  Object.freeze(appearance);

  const timers = createPluginTimers(
    abortController.signal,
    () => {
      if (options.timers?.createTicker === undefined) {
        return createTicker();
      }

      const ticker = options.timers.createTicker();

      if (unmounted) {
        ticker.destroy();
      } else {
        injectedTickers.add(ticker);
      }

      return ticker;
    },
  );
  const events: PluginEventFacade = {
    select$: (topics) =>
      options.events === true
        ? eventSubject.asObservable().pipe(
          filter((event) => eventMatchesTopics(topics, event.topic)),
          takeUntil(ended.asObservable()),
        )
        : new Observable<MndwEvent>((subscriber) => {
          const topic = typeof topics === 'string' ? topics.split(',')[0] : topics[0] ?? '*';
          const namespace = topic.split('.', 1)[0] ?? topic;

          subscriber.error(
            new Error(`Event topic "${topic}" is not granted; add manifest capability "events:${namespace}".`),
          );
        }),
    resync$: options.events === true
      ? resyncSubject.asObservable().pipe(takeUntil(ended.asObservable()))
      : new Observable<void>((subscriber) => subscriber.complete()),
  };
  const navigation: HostNavigation = {
    href: () => undefined,
    navigate: (target): boolean => {
      navigationCalls.push(target);

      return true;
    },
  };
  const pageNavigation: PageNavigation = {
    ...navigation,
    guard: (guard): () => void => {
      assertLeaveGuard(guard);

      // Every registration is its own entry, so one unregister call removes exactly its own.
      const entry = {...guard};

      if (!unmounted) {
        leaveGuards.push(entry);
      }

      return (): void => {
        const index = leaveGuards.indexOf(entry);

        if (index !== -1) {
          leaveGuards.splice(index, 1);
        }
      };
    },
  };
  const base = Object.assign(
    Object.create(null) as Record<string, unknown>,
    {
      signal: abortController.signal,
      navigation,
      telemetry: createTelemetry(ended, options.telemetry),
      history: history.source,
      storage,
      device,
      appearance,
      timers,
      i18n,
      instanceId: options.instanceId ?? 'test:1',
      events,
      backend: options.backend ?? createBackendClient('test', undefined),
      // Only the plugin-facing methods; the recording API stays on `fixture.overlay`.
      overlay: overlay.service,
      toast: createToastRecorder(toastCalls),
    },
  );

  let context: PluginContext;

  if (options.kind === 'page') {
    const route = options.pageRoute ?? {childPath$: of(''), navigate: async (): Promise<void> => {}};

    context = Object.assign(
      base,
      {
        kind: 'page' as const,
        navigation: pageNavigation,
        pageRoute: {...route, childPath$: route.childPath$.pipe(takeUntil(ended.asObservable()))},
        page,
      },
    ) as unknown as PagePluginContext;
  } else {
    context = Object.assign(
      base,
      {
        kind: 'widget' as const,
        setTileTitle,
        tile,
      },
    ) as unknown as WidgetPluginContext;
  }

  return {
    context: Object.freeze(context),
    navigationCalls,
    tileTitles,
    tile: {
      get actions(): readonly TileAction[] {
        return tileActions;
      },
      get slot(): HTMLElement | null {
        return tileSlot;
      },
      get fitHeightCalls(): number {
        return fitHeightCalls;
      },
      click: (id: string): void => {
        const action = tileActions.find((item) => item.id === id);

        if (action === undefined || action.disabled === true) {
          throw new Error(`Tile action "${id}" is missing or disabled.`);
        }

        action.onClick({anchor: document.createElement('button')});
      },
    },
    page: {
      get titles(): string[] {
        return pageTitles;
      },
      get actions(): readonly PageAction[] {
        return pageActions;
      },
      slots: {
        get end(): HTMLElement | null {
          return pageSlots.end;
        },
        get afterTitle(): HTMLElement | null {
          return pageSlots.afterTitle;
        },
      },
      click: (id): void => {
        const action = pageActions.find((item) => item.id === id);

        if (action === undefined || action.disabled === true) {
          throw new Error(`Page action "${id}" is missing or disabled.`);
        }

        action.onClick({anchor: document.createElement('button')});
      },
    },
    toastCalls,
    interfaces: interfaces.fake,
    policies,
    clients,
    mws,
    history,
    overlay,
    requestLeave: async (): Promise<boolean> => {
      pendingLeave?.abort();

      const check = new AbortController();

      pendingLeave = check;

      try {
        const answer = await askCanLeave(leaveGuards, check.signal);

        if (typeof answer === 'object') {
          throw answer.error;
        }

        return answer === 'leave';
      } finally {
        if (pendingLeave === check) {
          pendingLeave = undefined;
        }
      }
    },
    requestUnload: (): boolean =>
      askCanUnload(leaveGuards, (error) => console.error('[mndw] canUnload threw; treated as true:', error)),
    setTheme: (next): void => theme.next(next),
    setLocale: (next): void => {
      if (options.i18n === undefined) {
        fixtureI18n.setLocale(next, {});
      }
    },
    setPalette: (next): void => palette.next(next),
    setTileSize: (next): void => {
      if (options.kind === 'page') {
        throw new Error('setTileSize() needs a widget fixture; a page has no tile.');
      }

      if (unmounted) {
        return;
      }

      const size = buildTileSize(next, tileSize.value);

      if (!sameTileSize(size, tileSize.value)) {
        tileSize.next(size);
      }
    },
    tick: (timestamp = Date.now()): void => {
      for (const ticker of tickers) {
        ticker.tick(timestamp);
      }
    },
    emitEvent: (event): void => {
      deepFreezeEvent(event);
      eventSubject.next(event);
    },
    resync: (): void => resyncSubject.next(),
    unmount: (): void => {
      if (unmounted) {
        return;
      }

      unmounted = true;
      tileActions = [];

      tileSlot?.remove();

      pageActions = [];

      pageSlots.end?.remove();
      pageSlots.afterTitle?.remove();
      abortController.abort();
      pendingLeave?.abort();

      leaveGuards.length = 0;

      overlay.dispose();

      for (const ticker of [...tickers]) {
        ticker.destroy();
      }

      for (const ticker of injectedTickers) {
        ticker.destroy();
      }

      injectedTickers.clear();
      ended.next();
      ended.complete();
      theme.complete();
      palette.complete();
      eventSubject.complete();
      resyncSubject.complete();
    },
  };
}
