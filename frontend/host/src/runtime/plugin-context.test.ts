// @vitest-environment happy-dom
import {
  MNDW_TOKENS,
  type PageNavigation,
  PageRouteError,
  type PaletteTokenMap,
  type TelemetryClient,
  type TelemetryGathering,
  type TileAction,
  type TileSize,
} from '@mndw/sdk';
import {PLUGIN_RCI_MANAGER_METHODS} from '@mndw/sdk-internal';
import {EMPTY, of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, expectTypeOf, it, vi} from 'vitest';
import {
  type CreatePluginContextOptions,
  type PluginContextServices,
  createPluginContext as createPluginContextImpl,
  createPluginContextServices as createPluginContextServicesImpl,
} from './plugin-context.js';
import {manifestToListEntry} from './sandbox-loader.js';
import type {PluginNavigationRouter} from './plugin-navigation.js';
import {EventStreamManager} from '../services/event-stream.service.js';
import type {HistoryService} from '../services/history.service.js';
import {createPluginCatalogService} from '../services/plugin-catalog.service.js';
import {createHostServices} from '../host-services.js';
import {createLeaveGuardService} from '../services/leave-guard/leave-guard.service.js';
import {FakeWebSocket} from '../testing/fake-web-socket.js';
import type {PageListEntry, PluginBackendDescriptor, WidgetListEntry} from './plugin-types.js';

vi.mock('../services/rci.service.js', () => ({
  createRciService: () => ({
    driver: {
      execute: vi.fn(() => 'exec-result'),
      queue: vi.fn(),
      initBackgroundProcess: vi.fn(),
      queueBackgroundProcess: vi.fn(),
    },
  }),
}));
vi.mock('../services/storage.service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/storage.service.js')>(),
  ScopedPluginStorage: class {
    constructor(_prefix: string) {}
  },
}));

vi.mock('../services/overlay/overlay-manager.svelte.js', () => ({
  createOverlayRuntime: vi.fn(() => ({})),
  createPluginOverlayService: vi.fn(() => ({
    service: {createLayer: vi.fn(), open: vi.fn(), closeAll: vi.fn()},
    dispose: vi.fn(),
  })),
}));

const hostInfo = {locale: 'en', theme: 'dark'} as const;
const hostServices = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});
const toast = hostServices.toast;
const pluginPageRoutes = new Map([['mws-page', '/mws'], ['demo', '/demo']]);
const routerNavigate = vi.fn((_pathname: string): Promise<void> => Promise.resolve());
let gatheringValue: TelemetryGathering | null = null;
const gatheringListeners = new Set<() => void>();
const pluginContextServices: PluginContextServices = {
  ...createPluginContextServicesImpl(hostServices),
  telemetryGathering: {
    get: () => gatheringValue,
    subscribe: (listener) => {
      gatheringListeners.add(listener);

      return () => gatheringListeners.delete(listener);
    },
    report: (enabled) => {
      gatheringValue = {enabled};

      for (const listener of gatheringListeners) {
        listener();
      }
    },
  },
  eventStream: hostServices.eventStream,
  navigation: () => ({
    pageTable: {
      baseRouteOf: (pluginName: string): string | undefined => pluginPageRoutes.get(pluginName),
      pluginNameOf: (baseRoute: string): string | undefined =>
        [...pluginPageRoutes].find(([, route]) => route === baseRoute)?.[0],
    },
    navigate: routerNavigate,
  }),
};

describe('createPluginContextServices', () => {
  it('keeps router navigation bound and reads its current value when called', () => {
    const router = {
      currentNavigation: undefined as PluginNavigationRouter | undefined,
      navigation(): PluginNavigationRouter | undefined {
        return this.currentNavigation;
      },
    };
    const services = {...hostServices, router: router as unknown as typeof hostServices.router};
    const projected: PluginContextServices = createPluginContextServicesImpl(services);
    const currentNavigation: PluginNavigationRouter = {
      pageTable: {
        baseRouteOf: (pluginName: string): string | undefined => pluginPageRoutes.get(pluginName),
        pluginNameOf: (baseRoute: string): string | undefined =>
          [...pluginPageRoutes].find(([, route]) => route === baseRoute)?.[0],
      },
      navigate: routerNavigate,
    };

    expect(projected.navigation()).toBeUndefined();

    router.currentNavigation = currentNavigation;

    expect(projected.navigation()).toBe(currentNavigation);
  });
});

type TestPluginContextOptions = Omit<CreatePluginContextOptions, 'kind' | 'services'> & {
  kind?: CreatePluginContextOptions['kind'];
  services?: Partial<PluginContextServices>;
};
type IsRequired<T, K extends keyof T> = T extends Required<Pick<T, K>> ? true : false;

function createPluginContext(options: TestPluginContextOptions): ReturnType<typeof createPluginContextImpl> {
  return createPluginContextImpl({
    ...options,
    kind: options.kind ?? (options.entry.type === 'page' ? 'page' : 'widget'),
    leaveGuards: Object.hasOwn(options, 'leaveGuards') ? options.leaveGuards : hostServices.leaveGuards,
    services: {...pluginContextServices, ...options.services},
  });
}

class ContextTickerWorker {
  public static readonly instances: ContextTickerWorker[] = [];
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public readonly messages: unknown[] = [];
  public terminated = false;

  constructor() {
    ContextTickerWorker.instances.push(this);
  }

  public postMessage(message: unknown): void {
    this.messages.push(message);
  }

  public terminate(): void {
    this.terminated = true;
  }
}

beforeEach(() => {
  hostServices.theme.setTheme('dark');

  ContextTickerWorker.instances.length = 0;
  gatheringValue = null;

  gatheringListeners.clear();
});

afterEach(() => {
  toast.clear();
  toast.setMaxToasts(4);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const deviceInfo = {
  deviceName: 'Device',
  vendor: 'Vendor',
  manufacturer: 'Vendor',
  model: 'Model',
  series: 'Series',
  region: 'WW',
  hwId: 'id',
  hwVersion: '1',
  firmwareVersion: '1.0',
  firmwareRelease: '1.0',
  features: [],
  components: [],
  switchports: {list: [], layout: [], hasPortStats: false},
  usb: {ports: []},
} as const;

const emptyBackend: PluginBackendDescriptor = {
  routes: {},
};

function widgetEntry(backend: PluginBackendDescriptor = emptyBackend): WidgetListEntry {
  return {
    name: 'demo',
    type: 'widget',
    version: '1.0.0',
    label: 'Demo',
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend,
  };
}

function pageEntry(): PageListEntry {
  return {
    ...widgetEntry(),
    type: 'page',
    route: '/demo',
  };
}

const measuredSize = (width: number): TileSize => ({
  layout: 'grid',
  width,
  height: 240,
  widthClass: width < 360 ? 'narrow' : 'medium',
  heightClass: 'medium',
  grid: {w: 4, h: 4},
});

/** The size half of a tile host: a current value and a way to publish a new one. */
function createSizeHost(initial: TileSize): {
  getSize: () => TileSize;
  subscribeSize: (listener: (size: TileSize) => void) => () => void;
  publish: (size: TileSize) => void;
} {
  let current = initial;
  const listeners = new Set<(size: TileSize) => void>();

  return {
    getSize: () => current,
    subscribeSize: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    publish: (size) => {
      current = size;

      for (const listener of listeners) {
        listener(size);
      }
    },
  };
}

// Rules: AC #2, and the only coverage of `createFacade(…, entry.capabilities ?? [], …)` in plugin-context.ts.
describe('sandbox plugin event capabilities', () => {
  const sandboxWidgetManifest = {
    manifestVersion: 1,
    name: 'sandbox-widget',
    version: '0.0.0',
    type: 'widget',
    label: 'Sandbox Widget',
    entry: 'index.js',
    size: {w: 4, h: 3, minW: 2, minH: 2},
  };
  let sockets: FakeWebSocket[];
  let manager: EventStreamManager;

  beforeEach(() => {
    sockets = [];
    manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
  });

  function mountSandbox(manifest: object): ReturnType<typeof createPluginContext> {
    return createPluginContext({
      entry: manifestToListEntry(manifest as never),
      instanceId: 'sandbox-widget:1',
      hostInfo,
      deviceInfo,
      services: {eventStream: manager},
    });
  }

  it('subscribes to a topic in a declared events namespace', () => {
    const {context: ctx, dispose} = mountSandbox({...sandboxWidgetManifest, capabilities: ['events:wan']});
    const error = vi.fn();

    ctx.events.select$('wan.connected').subscribe({error});
    sockets[0]?.open();

    expect(error).not.toHaveBeenCalled();
    expect(JSON.parse(sockets[0]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['wan.connected']});
    dispose();
  });

  it('still refuses a sandbox plugin that declares no events capability', () => {
    const {context: ctx, dispose} = mountSandbox(sandboxWidgetManifest);
    const error = vi.fn();

    ctx.events.select$('wan.connected').subscribe({error});

    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('manifest capability "events:wan"'),
    }));
    expect(sockets).toHaveLength(0);
    dispose();
  });
});

describe('createPluginContext', () => {
  it('exposes a frozen synchronous translator backed by the host catalog cell', () => {
    const cell = createPluginCatalogService().createPluginCatalogCell(
      {
        name: 'demo',
        revision: '1.0.0',
        baseUrl: '/plugins/demo',
        defaultLocale: 'en',
        locales: {en: 'i18n/en.json'},
      },
      'en',
    );

    cell.commit({
      hostLocale: 'en',
      resolvedCatalogLocale: 'en',
      primaryCatalog: {title: 'Hello {name}'},
      defaultCatalog: {fallback: 'Fallback'},
      fallbackStatus: 'primary',
    });

    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
      catalogCell: cell});

    expect(ctx.kind).toBe('widget');
    expect(ctx.i18n.t('title', {name: 'Ada'})).toBe('Hello Ada');
    expect(ctx.i18n.t('missing')).toBe('missing');
    expect(Object.isFrozen(ctx.i18n)).toBe(true);
  });

  it('exposes stable page-route errors', () => {
    const error = new PageRouteError('INVALID_PATH', 'invalid child path');

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('PageRouteError');
    expect(error.code).toBe('INVALID_PATH');
  });

  it('attaches the overlay service', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(ctx.overlay).toBeDefined();
    expect(typeof ctx.overlay.createLayer).toBe('function');
    expect(typeof ctx.overlay.open).toBe('function');
    expect(typeof ctx.overlay.closeAll).toBe('function');
  });

  it('provides a rejecting backend client when the plugin declares no backend', async () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const pending = ctx.backend.fetch('stats');

    await expect(pending).rejects.toMatchObject({
      name: 'BackendError',
      code: 'BACKEND_NOT_DECLARED',
      message: expect.stringContaining('manifest backend field'),
    });
  });

  it('wires a backend client when HTTP routes are declared', () => {
    const {context: ctx} = createPluginContext({
      entry: widgetEntry({
        routes: {e1: {transport: 'http', method: 'GET', path: 'run'}},
      }),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
    });

    expect(ctx.backend).toBeDefined();
    expect(typeof ctx.backend.fetch).toBe('function');
    expect(typeof ctx.backend.socket).toBe('function');
    expect(typeof ctx.backend.status).toBe('function');
  });

  it('reports a gateway 401 to session expiry and still rejects the plugin call', async () => {
    const report = vi.fn();
    const guard = vi.fn(() => report);

    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({error: {code: 'UNAUTHORIZED', message: 'no session'}}),
          {
            status: 401,
            headers: {'X-Mndw-Error': '1'},
          },
        ),
      ),
    );

    const {context: ctx} = createPluginContext({
      entry: widgetEntry({routes: {e1: {transport: 'http', method: 'GET', path: 'run'}}}),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {sessionExpiry: {expired$: EMPTY, guard}},
    });

    expect(guard).toHaveBeenCalledTimes(1);
    await expect(ctx.backend.call('e1')).rejects.toMatchObject({name: 'BackendError', code: 'UNAUTHORIZED'});
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('wires a backend client when only WebSocket routes are declared', () => {
    const {context: ctx} = createPluginContext({
      entry: widgetEntry({
        routes: {w1: {transport: 'websocket', path: 'stream'}},
      }),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
    });

    expect(ctx.backend).toBeDefined();
  });

  it('forwards setTileTitle when provided', () => {
    const setTileTitle = vi.fn();
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
      setTileTitle});

    if (ctx.kind !== 'widget') {
      throw new Error('expected a widget context');
    }

    // eslint-disable-next-line @typescript-eslint/unbound-method -- alias identity is the contract under test
    expect(ctx.setTileTitle).toBe(ctx.tile?.setTitle);

    ctx.setTileTitle('router');

    expect(setTileTitle).toHaveBeenCalledWith('router');
  });

  it('provides a widget title setter even when the host callback is omitted', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(ctx.kind).toBe('widget');
    expect(typeof ctx.setTileTitle).toBe('function');
  });

  it('enforces one tile header mode, including an empty action set', () => {
    const makeTileHost = (): NonNullable<CreatePluginContextOptions['tile']> => ({
      setActions: vi.fn(),
      useHeaderSlot: vi.fn(() => document.createElement('div')),
      fitHeight: vi.fn(),
      clear: vi.fn(),
      ...createSizeHost(measuredSize(480)),
    });
    const actionsHost = makeTileHost();
    const actionsHandle = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:actions',
      hostInfo,
      deviceInfo,
      tile: actionsHost,
    });
    const actionsContext = actionsHandle.context;

    if (actionsContext.kind !== 'widget') {
      throw new Error('expected a widget context');
    }

    actionsContext.tile.setActions([]);

    expect(() => actionsContext.tile.useHeaderSlot()).toThrow('Plugin "demo"');

    const slotHost = makeTileHost();
    const slotHandle = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:slot',
      hostInfo,
      deviceInfo,
      tile: slotHost,
    });
    const slotContext = slotHandle.context;

    if (slotContext.kind !== 'widget') {
      throw new Error('expected a widget context');
    }

    slotContext.tile.useHeaderSlot();

    expect(() => slotContext.tile.setActions([])).toThrow('Plugin "demo"');

    actionsHandle.dispose();
    slotHandle.dispose();
  });

  it('clears tile content once and ignores tile calls after disposal', () => {
    const setTitle = vi.fn();
    const setActions = vi.fn<NonNullable<CreatePluginContextOptions['tile']>['setActions']>();
    const useHeaderSlot = vi.fn(() => document.createElement('div'));
    const fitHeight = vi.fn();
    const clear = vi.fn();
    const tileHost: NonNullable<CreatePluginContextOptions['tile']> = {
      setActions,
      useHeaderSlot,
      fitHeight,
      clear,
      ...createSizeHost(measuredSize(480)),
    };
    const handle = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:lifetime',
      hostInfo,
      deviceInfo,
      setTileTitle: setTitle,
      tile: tileHost,
    });
    const context = handle.context;

    if (context.kind !== 'widget') {
      throw new Error('expected a widget context');
    }

    const {tile} = context;
    const action: TileAction = {id: 'settings', icon: 'settings', label: 'Settings', onClick: vi.fn()};

    tile.setTitle('before');
    tile.setActions([action]);
    tile.fitHeight();
    handle.dispose();
    handle.dispose();
    tile.setActions([action]);
    tile.fitHeight();
    tile.setTitle('after');
    context.setTileTitle('legacy after');

    const detachedSlot = tile.useHeaderSlot();

    expect(setActions).toHaveBeenCalledOnce();
    expect(fitHeight).toHaveBeenCalledOnce();
    expect(useHeaderSlot).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledOnce();
    expect(setTitle).toHaveBeenCalledOnce();
    expect(setTitle).toHaveBeenCalledWith('before');
    expect(detachedSlot.isConnected).toBe(false);
  });

  it('gives a widget the tile size, follows changes, and freezes it when the context ends', () => {
    const sizeHost = createSizeHost(measuredSize(480));
    const handle = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:size',
      hostInfo,
      deviceInfo,
      tile: {
        setActions: vi.fn(),
        useHeaderSlot: vi.fn(() => document.createElement('div')),
        fitHeight: vi.fn(),
        clear: vi.fn(),
        ...sizeHost,
      },
    });
    const context = handle.context;

    if (context.kind !== 'widget') {
      throw new Error('expected a widget context');
    }

    const seen: number[] = [];
    const complete = vi.fn();

    context.tile.size$.subscribe({next: (size) => seen.push(size.width), complete});

    expect(context.tile.size.width).toBe(480);

    sizeHost.publish(measuredSize(300));

    expect(context.tile.size.widthClass).toBe('narrow');
    expect(seen).toEqual([480, 300]);

    handle.dispose();
    sizeHost.publish(measuredSize(900));

    expect(complete).toHaveBeenCalledOnce();
    expect(seen).toEqual([480, 300]);
    expect(context.tile.size.width).toBe(300);
  });

  it('copies action objects before passing them to the host', () => {
    const setActions = vi.fn<NonNullable<CreatePluginContextOptions['tile']>['setActions']>();
    const tileHost: NonNullable<CreatePluginContextOptions['tile']> = {
      setActions,
      useHeaderSlot: vi.fn(() => document.createElement('div')),
      fitHeight: vi.fn(),
      clear: vi.fn(),
      ...createSizeHost(measuredSize(480)),
    };
    const handle = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:copy',
      hostInfo,
      deviceInfo,
      tile: tileHost,
    });
    const context = handle.context;

    if (context.kind !== 'widget') {
      throw new Error('expected a widget context');
    }

    const action = {id: 'settings', icon: 'settings', label: 'Original', onClick: vi.fn()};
    const actions = [action];

    context.tile.setActions(actions);

    action.label = 'Changed';

    const received = setActions.mock.calls[0]?.[0];

    expect(received).not.toBe(actions);
    expect(received[0]).not.toBe(action);
    expect(received[0]?.label).toBe('Original');

    handle.dispose();
  });

  it('creates a page plugin tile context when the caller selects widget kind', () => {
    const setTileTitle = vi.fn();
    const entry = {...pageEntry(), widget: {size: {w: 3, h: 2}}};
    const {context: ctx} = createPluginContext({
      entry,
      kind: 'widget',
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      setTileTitle,
    });

    expect(ctx.kind).toBe('widget');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- alias identity is the contract under test
    expect(ctx.setTileTitle).toBe(ctx.tile?.setTitle);
    expect(ctx.pageRoute).toBeUndefined();
  });

  it('rejects a page kind for a widget entry', () => {
    expect(() =>
      createPluginContext({
        entry: widgetEntry(),
        kind: 'page',
        instanceId: 'demo:1',
        hostInfo,
        deviceInfo,
        pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())},
      })
    ).toThrow('requires a page entry');
  });

  it('forwards pageRoute to page plugins and omits it for widgets', () => {
    const pageRoute = {childPath$: of(''), navigate: vi.fn(() => Promise.resolve(undefined))};

    const {context: pageContext} = createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
      pageRoute});
    const {context: widgetContext} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo,
      deviceInfo, pageRoute});

    expect(pageContext.pageRoute).toBe(pageRoute);
    expect(pageContext.kind).toBe('page');
    expect(widgetContext.pageRoute).toBeUndefined();
    expect(widgetContext.kind).toBe('widget');
  });

  it('forwards page titles, copied actions, and memoized slots to the mounted frame', () => {
    const pageHost = {
      setTitle: vi.fn(),
      setActions: vi.fn(),
      useHeaderSlot: vi.fn(() => document.createElement('div')),
      clear: vi.fn(),
    };
    const handle = createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo, page: pageHost,
      pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}});

    if (handle.context.kind !== 'page') {
      throw new Error('expected a page context');
    }

    const page = handle.context.page;

    if (page === undefined) {
      throw new Error('expected page API');
    }

    page.setTitle('Demo title');

    const action = {id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: vi.fn()};
    const actions = [action];

    page.setActions(actions);

    action.label = 'Changed';

    const afterTitleSlot = page.useHeaderSlot('after-title');

    expect(page.frame).toBe(true);
    expect(page.useHeaderSlot('after-title')).toBe(afterTitleSlot);
    expect(pageHost.setTitle).toHaveBeenCalledWith('Demo title');
    expect(pageHost.setActions).toHaveBeenCalledOnce();

    const received = pageHost.setActions.mock.calls[0]?.[0] as readonly typeof actions[number][] | undefined;

    expect(received).not.toBe(actions);
    expect(received?.[0]).not.toBe(action);
    expect(received?.[0]?.label).toBe('Refresh');
    expect(pageHost.useHeaderSlot).toHaveBeenCalledOnce();

    expect(() => page.useHeaderSlot()).toThrow('cannot use the page end slot after setActions()');

    handle.dispose();
    expect(pageHost.clear).toHaveBeenCalledOnce();
  });

  it('allows the after-title slot with the end slot and rejects actions after the end slot', () => {
    const pageHost = {
      setTitle: vi.fn(),
      setActions: vi.fn(),
      useHeaderSlot: vi.fn((placement: string) => {
        const slot = document.createElement('div');

        slot.dataset.placement = placement;

        return slot;
      }),
      clear: vi.fn(),
    };
    const handle = createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo, page: pageHost,
      pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}});

    if (handle.context.kind !== 'page') {
      throw new Error('expected a page context');
    }

    const page = handle.context.page;

    if (page === undefined) {
      throw new Error('expected page API');
    }

    const endSlot = page.useHeaderSlot();

    expect(page.useHeaderSlot('end')).toBe(endSlot);
    page.useHeaderSlot('after-title');
    expect(() => page.setActions([])).toThrow('cannot use page actions after useHeaderSlot(\'end\')');

    handle.dispose();
  });

  it('validates header placement and rejects page actions and slots when the frame is disabled', () => {
    const pageHost = {
      setTitle: vi.fn(),
      setActions: vi.fn(),
      useHeaderSlot: vi.fn(() => document.createElement('div')),
      clear: vi.fn(),
    };
    const handle = createPluginContext({entry: {...pageEntry(), frame: false}, instanceId: 'demo:1', hostInfo,
      deviceInfo, page: pageHost, pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}});

    if (handle.context.kind !== 'page') {
      throw new Error('expected a page context');
    }

    const page = handle.context.page;

    if (page === undefined) {
      throw new Error('expected page API');
    }

    expect(page.frame).toBe(false);
    expect(() => page.useHeaderSlot('invalid' as never)).toThrow(
      'page.useHeaderSlot() placement must be "end" or "after-title".',
    );
    expect(() => page.setActions([])).toThrow('has no page frame ("frame": false)');
    expect(() => page.setActions(null as never)).toThrow('has no page frame ("frame": false)');
    expect(() => page.useHeaderSlot()).toThrow('has no page frame ("frame": false)');
    expect(pageHost.setActions).not.toHaveBeenCalled();
    expect(pageHost.useHeaderSlot).not.toHaveBeenCalled();

    handle.dispose();
  });

  it('checks disposal before placement and action validation, then clears the page host', () => {
    const pageHost = {
      setTitle: vi.fn(),
      setActions: vi.fn(),
      useHeaderSlot: vi.fn(() => document.createElement('div')),
      clear: vi.fn(),
    };
    const handle = createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo, page: pageHost,
      pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}});

    if (handle.context.kind !== 'page') {
      throw new Error('expected a page context');
    }

    const page = handle.context.page;

    if (page === undefined) {
      throw new Error('expected page API');
    }

    handle.dispose();
    page.setTitle('Ignored');
    page.setActions(null as never);

    const staleSlot = page.useHeaderSlot('after-title');
    const staleEndSlot = page.useHeaderSlot();

    expect(staleSlot.isConnected).toBe(false);
    expect(page.useHeaderSlot('after-title')).toBe(staleSlot);
    expect(page.useHeaderSlot('end')).toBe(staleEndSlot);
    expect(pageHost.setTitle).not.toHaveBeenCalled();
    expect(pageHost.setActions).not.toHaveBeenCalled();
    expect(pageHost.useHeaderSlot).not.toHaveBeenCalled();
    expect(pageHost.clear).toHaveBeenCalledOnce();
  });

  it('adds page guard registration only to page navigation and disposes its scope', () => {
    const leaveGuards = createLeaveGuardService({
      hasRoute: () => true,
      confirmOnError: () => Promise.resolve(false),
      logError: vi.fn(),
    });
    const guard = {canLeave: vi.fn(() => true)};
    const pageHandle = createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
      pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}, leaveGuards});
    const widgetHandle = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo, deviceInfo,
      leaveGuards});
    const pageNavigation = pageHandle.context.navigation as PageNavigation;

    expect('guard' in pageNavigation).toBe(true);
    expect('guard' in widgetHandle.context.navigation).toBe(false);

    const removeGuard = pageNavigation.guard(guard);

    removeGuard();
    pageHandle.dispose();
    widgetHandle.dispose();

    expect(leaveGuards.request({key: 'push:/settings', plugin: null}, vi.fn())).toBe('pass');
    expect(guard.canLeave).not.toHaveBeenCalled();
  });

  it('wires host navigation for this plugin and disables navigation after disposal', () => {
    const handle = createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
      pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}});

    expect(handle.context.navigation.href({kind: 'plugin-page', plugin: 'demo'})).toBe('/demo');
    expect(handle.context.navigation.navigate({kind: 'settings', tab: 'general'})).toBe(true);
    expect(routerNavigate).toHaveBeenCalledWith('/settings/general');

    handle.dispose();

    expect(handle.context.navigation.navigate({kind: 'dashboard'})).toBe(false);
    expect(routerNavigate).toHaveBeenCalledTimes(1);
  });

  it('resolves the navigation router lazily when it becomes ready', () => {
    const routerState: {router?: PluginNavigationRouter} = {};
    const navigationProvider = vi.fn(() => routerState.router);
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
      services: {navigation: navigationProvider}});

    expect(navigationProvider).not.toHaveBeenCalled();
    expect(handle.context.navigation.href({kind: 'plugin-page', plugin: 'demo'})).toBeUndefined();
    expect(navigationProvider).toHaveBeenCalledTimes(1);

    const previousNavigateCalls = routerNavigate.mock.calls.length;

    expect(handle.context.navigation.navigate({kind: 'dashboard'})).toBe(false);
    expect(routerNavigate).toHaveBeenCalledTimes(previousNavigateCalls);

    routerState.router = {
      pageTable: {
        baseRouteOf: (pluginName: string): string | undefined => pluginPageRoutes.get(pluginName),
        pluginNameOf: (baseRoute: string): string | undefined =>
          [...pluginPageRoutes].find(([, route]) => route === baseRoute)?.[0],
      },
      navigate: routerNavigate,
    };

    expect(handle.context.navigation.href({kind: 'plugin-page', plugin: 'demo'})).toBe('/demo');
    expect(navigationProvider).toHaveBeenCalledTimes(3);
  });

  it('rejects page contexts without a host-created route', () => {
    expect(() => createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo})).toThrow(
      'Page plugin "demo" requires a page route',
    );
  });

  it('rejects page contexts without leave guard service', () => {
    expect(() =>
      createPluginContext({entry: pageEntry(), instanceId: 'demo:1', hostInfo, deviceInfo,
        pageRoute: {childPath$: of(''), navigate: vi.fn(() => Promise.resolve())}, leaveGuards: undefined})
    ).toThrow(
      'Page plugin "demo" requires leave guards',
    );
  });
});

describe('createPluginContext service boundaries', () => {
  it('requires host services', () => {
    expectTypeOf<IsRequired<Parameters<typeof createPluginContextImpl>[0], 'services'>>().toEqualTypeOf<true>();
    expectTypeOf<IsRequired<Parameters<typeof createPluginContextImpl>[0], 'kind'>>().toEqualTypeOf<true>();
  });

  it('reads live theme, locale and palette through getters', () => {
    let locale = 'en';
    let palette: PaletteTokenMap = MNDW_TOKENS;
    const localeListeners = new Set<(value: string) => void>();
    const paletteListeners = new Set<(value: PaletteTokenMap) => void>();
    const injectedLocale = {
      ...hostServices.locale,
      getLocale: () => locale,
      subscribeLocale: (callback: (value: string) => void): () => void => {
        localeListeners.add(callback);

        return () => localeListeners.delete(callback);
      },
    };
    const injectedPalette = {
      ...hostServices.palette,
      getTokens: () => palette,
      subscribePalette: (callback: (value: PaletteTokenMap) => void): () => void => {
        paletteListeners.add(callback);

        return () => paletteListeners.delete(callback);
      },
    };
    const {context: ctx} = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {locale: injectedLocale, palette: injectedPalette},
    });

    const subscriptions = [
      ctx.appearance.theme$.subscribe(),
      ctx.i18n.locale$.subscribe(),
      ctx.appearance.palette$.subscribe(),
    ];

    hostServices.theme.setTheme('light');

    locale = 'ru';

    for (const listener of localeListeners) {
      listener(locale);
    }

    const nextPalette = {...MNDW_TOKENS, dark: {...MNDW_TOKENS.dark, accent: '#ff0000'}};

    palette = nextPalette;

    for (const listener of paletteListeners) {
      listener(palette);
    }

    expect(ctx.appearance.theme).toBe('light');
    expect(ctx.i18n.locale).toBe('ru');
    expect(ctx.appearance.palette).toBe(nextPalette);
    expect(typeof ctx.telemetry.fetchProjected).toBe('function');
    expect(ctx.telemetry.gathering$).toBeDefined();

    subscriptions.forEach((subscription) => subscription.unsubscribe());
  });

  it('completes theme$ on dispose', () => {
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    let completeCount = 0;

    handle.context.appearance.theme$.subscribe({complete: () => completeCount += 1});
    handle.dispose('plugin-unmount');

    expect(completeCount).toBe(1);
  });

  it('emits known gathering state changes and completes on dispose', () => {
    const {context, dispose} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const values: TelemetryGathering[] = [];
    let completeCount = 0;

    context.telemetry.gathering$.subscribe({
      next: (value) => values.push(value),
      complete: () => completeCount += 1,
    });

    expect(values).toEqual([]);
    pluginContextServices.telemetryGathering.report(true);
    pluginContextServices.telemetryGathering.report(false);

    expect(values).toEqual([{enabled: true}, {enabled: false}]);

    dispose('plugin-unmount');

    expect(completeCount).toBe(1);
  });

  it('emits the latest known gathering state immediately to each context', () => {
    pluginContextServices.telemetryGathering.report(true);

    const first = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const second = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo, deviceInfo});
    const firstValues: TelemetryGathering[] = [];
    const secondValues: TelemetryGathering[] = [];

    first.context.telemetry.gathering$.subscribe((value) => firstValues.push(value));
    second.context.telemetry.gathering$.subscribe((value) => secondValues.push(value));

    expect(firstValues).toEqual([{enabled: true}]);
    expect(secondValues).toEqual([{enabled: true}]);

    pluginContextServices.telemetryGathering.report(false);

    expect(firstValues).toEqual([{enabled: true}, {enabled: false}]);
    expect(secondValues).toEqual([{enabled: true}, {enabled: false}]);

    first.dispose('plugin-unmount');
    second.dispose('plugin-unmount');
  });

  it('delegates projected telemetry fetches through the per-context telemetry object', async () => {
    const snapshot = {} as Awaited<ReturnType<TelemetryClient['fetchProjected']>>;
    const fetchProjected = vi.fn<TelemetryClient['fetchProjected']>().mockResolvedValue(snapshot);
    const {context} = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {telemetry: {fetchProjected}},
    });

    await expect(context.telemetry.fetchProjected('1h')).resolves.toBe(snapshot);
    expect(fetchProjected).toHaveBeenCalledWith('1h');
  });

  it('reads the history of the plugin of the context and no other', async () => {
    const status = vi.fn<HistoryService['status']>().mockResolvedValue(
      {} as Awaited<ReturnType<HistoryService['status']>>,
    );
    const {context} = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {history: {query: vi.fn(), events: vi.fn(), status}},
    });

    await context.history.status();

    expect(status).toHaveBeenCalledWith('demo', expect.objectContaining({}));
  });

  it('hands out Observables, never Subjects', () => {
    const pageRoute = {childPath$: of(''), navigate: vi.fn(() => Promise.resolve(undefined))};
    const {context: ctx} = createPluginContext({
      entry: pageEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      pageRoute,
    });

    expect('next' in ctx.appearance.theme$).toBe(false);
    expect('next' in ctx.i18n.locale$).toBe(false);
    expect('next' in ctx.appearance.palette$).toBe(false);
    expect('next' in (ctx.kind === 'page' ? ctx.pageRoute.childPath$ : of(''))).toBe(false);
  });

  it('uses injected locale and palette services for plugin-facing getters', () => {
    const localeSpy = vi.fn(() => 'ru');
    const paletteSpy = vi.fn(() => MNDW_TOKENS);
    const injectedLocale = {...hostServices.locale, getLocale: localeSpy};
    const injectedPalette = {...hostServices.palette, getTokens: paletteSpy};
    const {context: ctx} = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {locale: injectedLocale, palette: injectedPalette},
    });

    expect(ctx.i18n.locale).toBe('ru');
    expect(ctx.appearance.palette).toBe(MNDW_TOKENS);
    expect(localeSpy).toHaveBeenCalled();
    expect(paletteSpy).toHaveBeenCalled();
  });

  it('hands out a facade, not the shared rciManager singleton', () => {
    const driver = hostServices.rci.driver as unknown as Record<string, unknown>;
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const facade = ctx.device.rci as unknown as Record<string, unknown>;

    expect(ctx.device.rci).not.toBe(driver);
    expect(facade.execute).toBeInstanceOf(Function);
  });

  it('forwards facade calls to the shared rciManager and returns its result', () => {
    const driver = hostServices.rci.driver as unknown as Record<string, unknown>;
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    const result = ctx.device.rci.execute({path: 'x'});

    const execute = driver.execute as ReturnType<typeof vi.fn>;

    expect(execute).toHaveBeenCalledWith({path: 'x'});
    expect(result).toBe('exec-result');
  });
});

describe('plugin RCI facade', () => {
  it('exposes exactly the plugin RCI methods', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(Object.keys(ctx.device.rci).sort()).toEqual([...PLUGIN_RCI_MANAGER_METHODS, 'query'].sort());
    expect('destroy' in ctx.device.rci).toBe(false);
    expect('replaceBatchScheduler' in ctx.device.rci).toBe(false);
    expect('toggleStats' in ctx.device.rci).toBe(false);
    expect('stats$' in ctx.device.rci).toBe(false);
    expect(Object.isFrozen(ctx.device.rci)).toBe(true);
  });

  it('implements query through the shared manager queue', async () => {
    const driver = hostServices.rci.driver as unknown as {queue: ReturnType<typeof vi.fn>};
    const response = {version: '1'};

    driver.queue.mockReturnValueOnce(of(response));

    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    await expect(ctx.device.rci.query({path: 'show.version'})).resolves.toBe(response);

    expect(driver.queue).toHaveBeenCalledWith({path: 'show.version'}, undefined);
  });
});

describe('plugin storage', () => {
  it('serves shared storage from the device service under the plugin name, and keeps instance storage separate', async () => {
    const get = vi.fn(() => Promise.resolve('stored'));
    const set = vi.fn(() => Promise.resolve());
    const remove = vi.fn(() => Promise.resolve());
    const sharedStorage = {
      get,
      set,
      delete: remove,
      keys: vi.fn(() => Promise.resolve(['k'])),
      noteFailure: vi.fn(),
    } as unknown as PluginContextServices['sharedStorage'];
    const {context: ctx} = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {sharedStorage},
    });

    await expect(ctx.storage.shared.get('k')).resolves.toBe('stored');
    await ctx.storage.shared.set('k', 'v');
    await ctx.storage.shared.delete('k');
    await expect(ctx.storage.shared.keys()).resolves.toEqual(['k']);

    expect(get).toHaveBeenCalledWith('demo', 'k');
    expect(set).toHaveBeenCalledWith('demo', 'k', 'v');
    expect(remove).toHaveBeenCalledWith('demo', 'k');
    expect(ctx.storage.instance).not.toBe(ctx.storage.shared);
  });
});

describe('palette access', () => {
  it('exposes the applied palette and notifies on change', () => {
    const service = hostServices.palette;
    const handle = createPluginContext({
      entry: widgetEntry(),
      instanceId: 'demo:1',
      hostInfo,
      deviceInfo,
      services: {palette: service},
    });
    const {context: ctx} = handle;

    expect(ctx.appearance.palette).toEqual(service.getTokens());

    const seen: PaletteTokenMap[] = [];
    const subscription = ctx.appearance.palette$.subscribe((tokens) => seen.push(tokens));
    const next = JSON.parse(JSON.stringify(MNDW_TOKENS)) as PaletteTokenMap;

    next.dark.accent = '#ff0000';

    service.previewOverride(next);

    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(MNDW_TOKENS);
    expect(seen[1]).toEqual(next);
    expect(ctx.appearance.palette).toEqual(MNDW_TOKENS);

    subscription.unsubscribe();
    service.discardPreview();
    expect(seen).toHaveLength(2);
    handle.dispose('plugin-unmount');
  });
});

describe('createPluginContext security boundaries', () => {
  it('freezes grouped context objects and omits replaced top-level members', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(Object.getPrototypeOf(ctx)).toBeNull();
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.storage)).toBe(true);
    expect(Object.isFrozen(ctx.appearance)).toBe(true);
    expect(Object.isFrozen(ctx.device)).toBe(true);
    expect(Object.isFrozen(ctx.timers)).toBe(true);
    expect('sharedStorage' in ctx).toBe(false);
    expect('deviceInfo' in ctx).toBe(false);
    expect('rciManager' in ctx).toBe(false);
    expect('createTicker' in ctx).toBe(false);
    expect('theme' in ctx).toBe(false);
    expect('palette' in ctx).toBe(false);
    expect('locale' in ctx).toBe(false);
  });

  it('does not expose host session lifecycle or legacy context members to plugins', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect('sessionManager' in ctx).toBe(false);
  });

  it('does not expose a service injector to plugins', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect('injector' in ctx).toBe(false);
  });

  it('freezes the context and every security-boundary object on it', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.storage)).toBe(true);
    expect(Object.isFrozen(ctx.appearance)).toBe(true);
    expect(Object.isFrozen(ctx.device)).toBe(true);
    expect(Object.isFrozen(ctx.timers)).toBe(true);
    expect(Object.isFrozen(ctx.device.rci)).toBe(true);
    expect(Object.isFrozen(ctx.device.interfaces)).toBe(true);
  });

  it('gives every security-boundary object a null prototype', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(Object.getPrototypeOf(ctx)).toBeNull();
    expect(Object.getPrototypeOf(ctx.storage)).toBeNull();
    expect(Object.getPrototypeOf(ctx.appearance)).toBeNull();
    expect(Object.getPrototypeOf(ctx.device)).toBeNull();
    expect(Object.getPrototypeOf(ctx.timers)).toBeNull();
    expect(Object.getPrototypeOf(ctx.device.rci)).toBeNull();
    expect(Object.getPrototypeOf(ctx.device.interfaces)).toBeNull();
  });

  it('gives separate instances their own facade objects', () => {
    const {context: a} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const {context: b} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo, deviceInfo});

    expect(a.device.rci).not.toBe(b.device.rci);
    expect(a.device.interfaces).not.toBe(b.device.interfaces);
  });

  it('exposes the device members info, rci, interfaces and domain', () => {
    const {context: ctx} = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    expect(Object.keys(ctx.device).sort()).toEqual(['domain', 'info', 'interfaces', 'rci']);
    expect(ctx.device.interfaces.replies).toBeNull();
    expect(ctx.device.domain.policies.snapshot).toBeNull();
  });
});

describe('createPluginContext device.interfaces', () => {
  it('ends device.interfaces with the context: replies$ completes, later calls reject', async () => {
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'interfaces:1', hostInfo, deviceInfo});
    const {interfaces} = handle.context.device;
    const complete = vi.fn();

    interfaces.replies$.subscribe({complete});
    expect(complete).not.toHaveBeenCalled();

    handle.dispose('plugin-unmount');

    expect(complete).toHaveBeenCalledOnce();

    const lateComplete = vi.fn();

    interfaces.replies$.subscribe({complete: lateComplete});

    expect(lateComplete).toHaveBeenCalledOnce();
    await expect(interfaces.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(interfaces.apply([{path: 'interface'}])).rejects.toMatchObject({name: 'AbortError'});
  });
});

describe('createPluginContext device.domain.policies', () => {
  it('ends the policy facade with the context and rejects later calls', async () => {
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'policies:1', hostInfo, deviceInfo});
    const {policies} = handle.context.device.domain;
    const complete = vi.fn();

    expect(Object.isFrozen(handle.context.device.domain)).toBe(true);
    expect(Object.getPrototypeOf(handle.context.device.domain)).toBeNull();
    expect(Object.isFrozen(policies)).toBe(true);
    expect(Object.getPrototypeOf(policies)).toBeNull();
    policies.snapshot$.subscribe({complete});
    expect(complete).not.toHaveBeenCalled();

    handle.dispose('plugin-unmount');

    expect(complete).toHaveBeenCalledOnce();

    const lateComplete = vi.fn();

    policies.snapshot$.subscribe({complete: lateComplete});

    expect(lateComplete).toHaveBeenCalledOnce();
    await expect(policies.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(policies.apply([{kind: 'delete', id: 'Policy0'}])).rejects.toMatchObject({name: 'AbortError'});
    await expect(policies.save()).rejects.toMatchObject({name: 'AbortError'});
  });
});

describe('createPluginContext device.domain.clients', () => {
  it('ends clients streams with the context and rejects later calls', async () => {
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'clients:1', hostInfo, deviceInfo});
    const {clients} = handle.context.device.domain;
    const complete = vi.fn();

    clients.snapshot$.subscribe({complete});
    expect(complete).not.toHaveBeenCalled();

    handle.dispose('plugin-unmount');

    expect(complete).toHaveBeenCalledOnce();
    await expect(clients.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(clients.wake('02:00:00:00:00:01')).rejects.toMatchObject({name: 'AbortError'});
  });
});

describe('createPluginContext device.domain.mws', () => {
  it('exposes a lifetime-bound read facade without host-only member MACs', async () => {
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'mws:1', hostInfo, deviceInfo});
    const {mws} = handle.context.device.domain;
    const complete = vi.fn();

    expect(Object.isFrozen(handle.context.device.domain)).toBe(true);
    expect(Object.isFrozen(mws)).toBe(true);
    expect('memberMacs' in mws).toBe(false);
    mws.snapshot$.subscribe({complete});
    expect(complete).not.toHaveBeenCalled();

    handle.dispose('plugin-unmount');

    expect(complete).toHaveBeenCalledOnce();
    await expect(mws.refresh()).rejects.toMatchObject({name: 'AbortError'});
  });
});

describe('createPluginContext ownership', () => {
  it('aborts the context signal on disposal with an AbortError reason', () => {
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'signal:1', hostInfo, deviceInfo});

    expect(handle.context.signal).toBeInstanceOf(AbortSignal);
    expect(handle.context.signal.aborted).toBe(false);

    handle.dispose('host-navigation');

    expect(handle.context.signal.aborted).toBe(true);
    expect(handle.context.signal.reason).toBeInstanceOf(DOMException);
    expect(handle.context.signal.reason).toMatchObject({name: 'AbortError'});
  });

  it('creates a ticker that is destroyed with the plugin lifetime', () => {
    vi.stubGlobal('Worker', ContextTickerWorker);

    try {
      const handle = createPluginContext({entry: widgetEntry(), instanceId: 'ticker:1', hostInfo, deviceInfo});
      const ticker = handle.context.timers.createTicker();
      const complete = vi.fn();

      ticker.tick$.subscribe({complete});
      ticker.start(1000);
      handle.dispose('plugin-unmount');

      expect(complete).toHaveBeenCalledOnce();
      expect(ContextTickerWorker.instances[0]?.messages).toEqual([
        expect.objectContaining({command: 'start', interval: 1000}),
        expect.objectContaining({command: 'stop'}),
      ]);
      expect(ContextTickerWorker.instances[0]?.terminated).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns a disposer that ends the context and disposes the overlay', async () => {
    const {createPluginOverlayService} = await import('../services/overlay/overlay-manager.svelte.js');
    const disposeSpy = vi.fn();

    vi.mocked(createPluginOverlayService).mockReturnValueOnce({
      service: {createLayer: vi.fn(), open: vi.fn(), closeAll: vi.fn()} as never,
      dispose: disposeSpy,
    });

    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});

    handle.dispose('plugin-unmount');

    expect(disposeSpy).toHaveBeenCalledWith('plugin-unmount');
  });

  it('gives each context an independent disposer for a shared instanceId', () => {
    const first = createPluginContext({entry: widgetEntry(), instanceId: 'dup:1', hostInfo, deviceInfo});
    const second = createPluginContext({entry: widgetEntry(), instanceId: 'dup:1', hostInfo, deviceInfo});

    expect(first.dispose).not.toBe(second.dispose);

    first.dispose('plugin-unmount');
    second.dispose('plugin-unmount');

    expect(first.dispose).toBeTypeOf('function');
    expect(second.dispose).toBeTypeOf('function');
  });

  it('exposes no global disposer side channel', async () => {
    const mod = await import('./plugin-context.js');

    expect((mod as Record<string, unknown>).consumeOverlayDispose).toBeUndefined();
  });
});

describe('plugin toast facade', () => {
  it('labels plugin toasts and keeps same-key toasts isolated from other instances and the host', () => {
    const first = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const second = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo, deviceInfo});

    first.context.toast.show({message: 'first', key: 'shared', duration: 0});
    second.context.toast.show({message: 'second', key: 'shared', duration: 0});
    toast.show({message: 'host', key: 'shared', duration: 0});

    expect(toast.toasts.map(({message, pluginLabel}) => ({message, pluginLabel}))).toEqual([
      {message: 'first', pluginLabel: 'Demo'},
      {message: 'second', pluginLabel: 'Demo'},
      {message: 'host', pluginLabel: undefined},
    ]);

    first.dispose('plugin-unmount');
    second.dispose('plugin-unmount');
  });

  it('replaces a keyed toast only within the same plugin instance', () => {
    const first = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const second = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo, deviceInfo});

    first.context.toast.show({message: 'old first', key: 'shared', duration: 0});
    second.context.toast.show({message: 'second', key: 'shared', duration: 0});

    const priorId = toast.toasts.find(({message}) => message === 'old first')?.id;

    first.context.toast.info('new first', {key: 'shared', duration: 0});

    expect(toast.toasts).toHaveLength(2);
    expect(toast.toasts.find(({message}) => message === 'new first')?.id).toBe(priorId);
    expect(toast.toasts.some(({message}) => message === 'second')).toBe(true);

    first.dispose('plugin-unmount');
    second.dispose('plugin-unmount');
  });

  it('warns per instance again only after its rate-limit window drains', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-21T12:00:00Z'));
    toast.setMaxToasts(50);

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = createPluginContext({entry: widgetEntry(), instanceId: 'demo:limit:first', hostInfo, deviceInfo});
    const second = createPluginContext({entry: widgetEntry(), instanceId: 'demo:limit:second', hostInfo, deviceInfo});

    first.context.toast.show({message: 'keyed', key: 'replace', duration: 0});

    for (let index = 1; index < 8; index += 1) {
      first.context.toast.show({message: `first toast ${index}`, duration: 0});
    }

    first.context.toast.show({message: 'replacement', key: 'replace', duration: 0});

    const firstDrop = first.context.toast.show({message: 'first dropped', duration: 0});

    for (let index = 0; index < 8; index += 1) {
      second.context.toast.show({message: `second toast ${index}`, duration: 0});
    }

    const secondDrop = second.context.toast.show({message: 'second dropped', duration: 0});

    expect(toast.toasts).toHaveLength(16);
    expect(toast.toasts.some(({message}) => message === 'replacement')).toBe(true);
    expect(toast.toasts.some(({message}) => message === 'first dropped' || message === 'second dropped')).toBe(false);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('demo'));

    firstDrop.dismiss();
    secondDrop.dismiss();
    first.context.toast.show({message: 'first still dropped', duration: 0});
    second.context.toast.show({message: 'second still dropped', duration: 0});
    expect(warning).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(9_999);
    first.context.toast.show({message: 'first before reset', duration: 0});
    second.context.toast.show({message: 'second before reset', duration: 0});
    expect(warning).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1);

    for (let index = 0; index < 8; index += 1) {
      first.context.toast.show({message: `first reset ${index}`, duration: 0});
      second.context.toast.show({message: `second reset ${index}`, duration: 0});
    }

    first.context.toast.show({message: 'first dropped again', duration: 0});
    second.context.toast.show({message: 'second dropped again', duration: 0});

    expect(warning).toHaveBeenCalledTimes(4);
    expect(warning).toHaveBeenNthCalledWith(3, expect.stringContaining('demo'));
    expect(warning).toHaveBeenNthCalledWith(4, expect.stringContaining('demo'));
    expect(toast.toasts.some(({message}) => message === 'first dropped again' || message === 'second dropped again'))
      .toBe(false);

    first.dispose('plugin-unmount');
    second.dispose('plugin-unmount');
  });

  it('closes only this instance’s action toasts and warns once after unmount', () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const first = createPluginContext({entry: widgetEntry(), instanceId: 'demo:1', hostInfo, deviceInfo});
    const second = createPluginContext({entry: widgetEntry(), instanceId: 'demo:2', hostInfo, deviceInfo});

    first.context.toast.show({message: 'action first', duration: 0, action: {label: 'Go', onAction: () => {}}});
    first.context.toast.show({message: 'plain first', duration: 0});
    second.context.toast.show({message: 'action second', duration: 0, action: {label: 'Go', onAction: () => {}}});

    first.dispose('plugin-unmount');
    first.context.toast.info('after unmount');
    first.context.toast.dismiss('missing');

    expect(toast.toasts.map(({message}) => message)).toEqual(['plain first', 'action second']);
    expect(warning).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('demo'));

    second.dispose('plugin-unmount');
  });

  it('contains throwing and rejecting actions and logs the plugin name', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handle = createPluginContext({entry: widgetEntry(), instanceId: 'demo:actions', hostInfo, deviceInfo});
    const thrown = new Error('sync failure');
    const rejected = new Error('async failure');

    handle.context.toast.error(
      'sync',
      {
        duration: 0,
        action: {label: 'Retry', onAction: (): void => {
          throw thrown;
        }},
      },
    );
    handle.context.toast.error(
      'async',
      {
        duration: 0,
        action: {label: 'Retry', onAction: async (): Promise<void> => Promise.reject(rejected)},
      },
    );

    const actions = toast.toasts.map(({action}) => action?.onAction());

    expect(actions[0]).toBeUndefined();
    await expect(actions[1]).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(errorLog).toHaveBeenNthCalledWith(1, expect.stringContaining('demo'), thrown);
    expect(errorLog).toHaveBeenNthCalledWith(2, expect.stringContaining('demo'), rejected);

    handle.dispose('plugin-unmount');
  });
});
