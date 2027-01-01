import type {OverlayService} from '@mndw/sdk';
import {type MgmtClient, createMgmtClient} from './services/mgmt-client.js';
import {type PaletteService, createPaletteService} from './services/palette.service.js';
import {type MenuStore, createMenuStore} from './layout/menu/menu-store.svelte.js';
import {
  type PluginCatalogService,
  createPluginCatalogService,
  getPluginListPresentation,
  getPluginManifestPresentation,
} from './services/plugin-catalog.service.js';
import {PluginSharedStorageService} from './services/plugin-shared-storage.js';
import {type LocaleService, createLocaleService} from './services/locale.service.svelte.js';
import {type OpkgClient, createOpkgClient} from './services/opkg-client.js';
import {type ServiceClient, createServiceClient} from './services/service-client.js';
import {type SelfUpdateClient, createSelfUpdateClient} from './services/self-update-client.js';
import {type PluginRegistry, createPluginRegistry} from './runtime/plugin-registry.js';
import {
  type PersistentRciSessionService,
  createPersistentRciSessionService,
} from './services/persistent-rci-session.service.js';
import {type RciService, createRciService} from './services/rci.service.js';
import {type InterfacesService, createInterfacesService} from './services/interfaces/interfaces.service.js';
import {type PoliciesService, createPoliciesService} from './services/domain/policies/policies.service.js';
import {createClientLinksClient} from './services/domain/clients/client-links-client.js';
import {type ClientsService, createClientsService} from './services/domain/clients/clients.service.js';
import {type MwsService, createMwsService} from './services/domain/mws/mws.service.js';
import {type HistoryService, createHistoryService} from './services/history.service.js';
import {type TelemetryService, createTelemetryService} from './services/telemetry.service.js';
import {
  type EventStreamService,
  type LiveUpdatesStatus,
  createEventStreamService,
} from './services/event-stream.service.js';
import {type HostRuntimeEventsService, createHostRuntimeEventsService} from './services/host-runtime-events.service.js';
import {
  type TelemetryGatheringService,
  createTelemetryGatheringService,
} from './services/telemetry-gathering.service.js';
import {type ThemeService, createThemeService} from './services/theme.service.js';
import {type TickerPool, createTickerPool} from './runtime/ticker-pool.js';
import {PluginStylesheets} from './runtime/plugin-stylesheets.js';
import {
  type OverlayRuntime,
  createOverlayRuntime,
  createPluginOverlayService,
} from './services/overlay/overlay-manager.svelte.js';
import {createUiOverlayService} from './services/overlay/ui-overlay.js';
import {type AppRouterService, createAppRouterService} from './router/create-app-router.js';
import {type SessionExpiry, createSessionExpiry} from './services/session-expiry.js';
import type {RestClientOptions} from './services/rest.js';
import {syncPlugins} from './runtime/plugin-loader.js';
import {onResetToLogin} from './state/app.svelte.js';
import {getPluginListSnapshot} from './runtime/plugin-load-state.svelte.js';
import {dismissPluginReloadHint, showOlderBuildsHint} from './runtime/plugin-reload-hint.js';
import {HOST_VERSION} from './services/host-version.js';
import {ToastStore} from './services/toast/toast.svelte.js';
import {type LeaveGuardService, createLeaveGuardService} from './services/leave-guard/leave-guard.service.js';
import {createLeaveHooks} from './router/leave-hooks.js';
import {confirmHost} from './services/overlay/host-overlay.js';
import {hostT} from './services/host-i18n.svelte.js';

export interface HostEnv {
  fetch?: typeof globalThis.fetch;
  document?: Document;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
  setUiLocale?: (locale: string) => void;
  now?: () => number;
}

export interface HostServices {
  mgmtClient: MgmtClient;
  sessionExpiry: SessionExpiry;
  palette: PaletteService;
  menu: MenuStore;
  catalog: PluginCatalogService;
  locale: LocaleService;
  registry: PluginRegistry;
  router: AppRouterService;
  leaveGuards: LeaveGuardService;
  opkgClient: OpkgClient;
  serviceClient: ServiceClient;
  selfUpdateClient: SelfUpdateClient;
  persistentRci: PersistentRciSessionService;
  rci: RciService;
  interfaces: InterfacesService;
  policies: PoliciesService;
  clients: ClientsService;
  mws: MwsService;
  telemetry: TelemetryService;
  /** The reads of the plugin history (`ctx.history`); the plugin's own id is bound per context. */
  history: HistoryService;
  telemetryGathering: TelemetryGatheringService;
  eventStream: EventStreamService;
  liveUpdates: LiveUpdatesStatus;
  runtimeEvents: HostRuntimeEventsService;
  theme: ThemeService;
  tickerPool: TickerPool;
  pluginStylesheets: PluginStylesheets;
  overlayRuntime: OverlayRuntime;
  overlay: OverlayService;
  hostOverlay: OverlayService;
  toast: ToastStore;
  /** The shared data of plugins (`ctx.storage.shared`), kept on the device. */
  sharedStorage: PluginSharedStorageService;
}

function createRouterWithLeaveGuards(hostOverlay: OverlayService): {
  router: AppRouterService;
  leaveGuards: LeaveGuardService;
} {
  const routerRef: {current?: AppRouterService} = {};
  const leaveGuards = createLeaveGuardService({
    hasRoute: (owner) => routerRef.current?.current?.pluginPages.baseRouteOf(owner) !== undefined,
    confirmOnError: (signal) =>
      confirmHost(
        hostOverlay,
        {
          title: hostT('leave.error-title'),
          message: hostT('leave.error-message'),
          confirmLabel: hostT('leave.leave'),
          cancelLabel: hostT('leave.stay'),
          danger: true,
          signal,
        },
      ),
    logError: (error) => console.error('[mndw] Plugin leave guard failed:', error),
  });
  const leaveHooks = createLeaveHooks({
    request: (target, proceed) => leaveGuards.request(target, proceed),
    getPageTable: () =>
      routerRef.current?.current?.pluginPages ?? {
        baseRouteOf: () => undefined,
        pluginNameOf: () => undefined,
      },
    takeRawLink: (target) => leaveGuards.takeRawLink(target),
    takeTraversal: () => leaveGuards.takeTraversal(),
    navigate: (pathname, options) => routerRef.current?.current?.navigate(pathname as `/${string}`, options),
    logError: (error) => console.error('[mndw] Router navigation failed:', error),
  });
  const router = createAppRouterService({leaveHooks});

  routerRef.current = router;

  return {router, leaveGuards};
}

export function createHostServices(env: HostEnv = {}): HostServices {
  const fetchImpl = env.fetch ?? globalThis.fetch;
  const sessionExpiry = createSessionExpiry();
  const restOptions: RestClientOptions = {sessionGuard: sessionExpiry.guard};
  const mgmtClient = createMgmtClient(fetchImpl, undefined, restOptions);
  const catalog = createPluginCatalogService({now: env.now});
  const palette = createPaletteService({mgmtClient, document: env.document});
  const locale = createLocaleService({
    catalog,
    storage: env.storage,
    document: env.document,
    setUiLocale: env.setUiLocale,
  });
  const registry = createPluginRegistry({catalog});
  const eventStream = createEventStreamService();
  const overlayRuntime = createOverlayRuntime();
  const uiOverlay = createUiOverlayService(overlayRuntime);
  const hostOverlay = createPluginOverlayService('@host', '@host', overlayRuntime).service;
  const {router, leaveGuards} = createRouterWithLeaveGuards(hostOverlay);

  const toast = new ToastStore();
  const menu = createMenuStore({mgmtClient, registry, toast, storage: env.storage});
  const rci = createRciService();
  const interfaces = createInterfacesService({rci: rci.driver});
  const mws = createMwsService({rci: rci.driver, document: env.document});
  const clients = createClientsService({
    rci: rci.driver,
    mws,
    links: createClientLinksClient(fetchImpl, restOptions),
    document: env.document,
  });
  // Both services write a client's `ip hotspot host` row; the saved configuration can lag behind either.
  const policies = createPoliciesService({
    rci: rci.driver,
    interfaces,
    onHostBound: (mac, choice) => clients.accessWrittenElsewhere(mac, choice),
  });

  const sharedStorage = new PluginSharedStorageService({
    mgmtClient,
    toast,
    labelOf: (name) => {
      const loaded = registry.get(name);

      if (loaded !== undefined) {
        return getPluginManifestPresentation(loaded.entry, loaded.catalog, locale.getLocale()).label;
      }

      // A plugin that is off is not loaded, but the list carries its translated names.
      const listed = getPluginListSnapshot()?.find((entry) => entry.name === name);

      return listed === undefined ? name : getPluginListPresentation(listed, locale.getLocale()).label;
    },
  });

  // The data of the next login starts from the device, whichever way the app went back to the login form.
  onResetToLogin(() => sharedStorage.reset());

  const runtimeEvents = createHostRuntimeEventsService({
    eventStream,
    listPlugins: () => mgmtClient.listPlugins(),
    currentPlugins: getPluginListSnapshot,
    syncPlugins,
    showReloadHint: () => showOlderBuildsHint(toast, (name) => registry.get(name), () => locale.getLocale()),
    dismissReloadHint: () => dismissPluginReloadHint(toast),
    bundleVersion: HOST_VERSION,
  });

  return Object.freeze({
    mgmtClient,
    sessionExpiry,
    palette,
    catalog,
    locale,
    registry,
    router,
    leaveGuards,
    opkgClient: createOpkgClient(fetchImpl, restOptions),
    serviceClient: createServiceClient(fetchImpl, restOptions),
    selfUpdateClient: createSelfUpdateClient(fetchImpl, restOptions),
    // Reading the capability can teach the daemon the device facts, which decide whether the MWS page may load.
    persistentRci: createPersistentRciSessionService(sessionExpiry.guard, () => runtimeEvents.refreshPlugins()),
    rci,
    interfaces,
    policies,
    clients,
    mws,
    telemetry: createTelemetryService(fetchImpl),
    history: createHistoryService(fetchImpl, sessionExpiry.guard),
    telemetryGathering: createTelemetryGatheringService({
      getTelemetry: () => mgmtClient.getTelemetry(),
      eventStream,
    }),
    eventStream,
    liveUpdates: eventStream,
    runtimeEvents,
    menu,
    theme: createThemeService({storage: env.storage, document: env.document}),
    tickerPool: createTickerPool(),
    pluginStylesheets: new PluginStylesheets(),
    overlayRuntime,
    overlay: uiOverlay,
    hostOverlay,
    toast,
    sharedStorage,
  });
}
