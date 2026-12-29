import {
  type BackendClient,
  type DeviceInfoData,
  type LeaveGuard,
  type PageAction,
  type PageHeaderPlacement,
  type PageRoute,
  type PluginContext,
  type PluginToastOptions,
  type PluginToasts,
  type TelemetryGathering,
  type TileAction,
  type TileSize,
  type WidgetTile,
} from '@mndw/sdk';
import {createPluginTimers} from '@mndw/sdk/internal/timers';
import {
  type BackendDescriptor,
  PLUGIN_RCI_MANAGER_METHODS,
  assertLeaveGuard,
  assertTileActions,
  createBackendClient,
  createPluginRci,
} from '@mndw/sdk-internal';
import {filter} from 'rxjs';
import {PLUGIN_STORAGE_PREFIX} from '../constants.js';
import {
  type PluginCatalogCell,
  createPluginI18n,
  getPluginManifestPresentation,
} from '../services/plugin-catalog.service.js';
import {createPluginOverlayService} from '../services/overlay/overlay-manager.svelte.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';
import {ScopedPluginStorage} from '../services/storage.service.js';
import {DeviceSharedStorage} from '../services/plugin-shared-storage.js';
import type {HostServices} from '../host-services.js';
import type {LeaveGuardService} from '../services/leave-guard/leave-guard.service.js';
import type {PluginListEntry} from './plugin-types.js';
import {createServiceFacade} from './service-facade.js';
import {type HostInfo, createDeviceInfoContext} from './device-info-context.js';
import {createPluginLifetime, hostValue$} from './plugin-lifetime.js';
import {createInterfacesFacade} from '../services/interfaces/interfaces-facade.js';
import {createPoliciesFacade} from '../services/domain/policies/policies-facade.js';
import {createClientsFacade} from '../services/domain/clients/clients-facade.js';
import {createMwsFacade} from '../services/domain/mws/mws-facade.js';
import {createHistoryFacade} from '../services/history-facade.js';
import {type PluginNavigationRouter, createPluginNavigation} from './plugin-navigation.js';

export type OverlayDispose = (reason?: 'plugin-unmount' | 'host-navigation') => void;

export interface PluginContextHandle {
  context: PluginContext;
  dispose: OverlayDispose;
}

/** The size a widget context reports when the host gave it no tile to measure. */
const UNMEASURED_TILE_SIZE: TileSize = Object.freeze({
  layout: 'grid',
  width: 0,
  height: 0,
  widthClass: 'narrow',
  heightClass: 'short',
  grid: null,
});

export interface TileContextHost {
  setActions(actions: readonly TileAction[]): void;
  useHeaderSlot(): HTMLElement;
  fitHeight(): void;
  /** The tile's current size; the host keeps it up to date while the tile exists. */
  getSize(): TileSize;
  /** Calls the listener with each later size change; returns the unsubscribe. */
  subscribeSize(listener: (size: TileSize) => void): () => void;
  clear(): void;
}

export interface PageContextHost {
  setTitle(title: string): void;
  setActions(actions: readonly PageAction[]): void;
  useHeaderSlot(placement: PageHeaderPlacement): HTMLElement;
  clear(): void;
}

export type PluginContextServices =
  & Pick<
    HostServices,
    | 'locale'
    | 'palette'
    | 'telemetry'
    | 'telemetryGathering'
    | 'history'
    | 'eventStream'
    | 'rci'
    | 'interfaces'
    | 'policies'
    | 'clients'
    | 'mws'
    | 'sessionExpiry'
    | 'theme'
    | 'tickerPool'
    | 'overlayRuntime'
    | 'toast'
    | 'sharedStorage'
  >
  & {
    navigation(): PluginNavigationRouter | undefined;
  };

export function createPluginContextServices(services: HostServices): PluginContextServices {
  return {
    locale: services.locale,
    palette: services.palette,
    telemetry: services.telemetry,
    telemetryGathering: services.telemetryGathering,
    history: services.history,
    eventStream: services.eventStream,
    rci: services.rci,
    interfaces: services.interfaces,
    policies: services.policies,
    clients: services.clients,
    mws: services.mws,
    sessionExpiry: services.sessionExpiry,
    theme: services.theme,
    tickerPool: services.tickerPool,
    overlayRuntime: services.overlayRuntime,
    toast: services.toast,
    sharedStorage: services.sharedStorage,
    navigation: () => services.router.navigation(),
  };
}

let eventFacadeSequence = 0;
const TOAST_RATE_LIMIT = 8;
const TOAST_RATE_WINDOW_MS = 10_000;

const createEventFacadeId = (): string => {
  const cryptoApi = globalThis.crypto;

  return cryptoApi?.randomUUID !== undefined
    ? cryptoApi.randomUUID()
    : `event-context-${++eventFacadeSequence}`;
};

function createPluginToastFacade(
  toastStore: ToastStore,
  entry: Pick<PluginListEntry, 'name' | 'label' | 'description'>,
  instanceId: string,
  catalogCell: PluginCatalogCell | undefined,
  getHostLocale: () => string,
  isDisposed: () => boolean,
): {facade: PluginToasts; dispose: () => void} {
  const pluginName = entry.name;
  const scope = Symbol(`toast:${pluginName}:${instanceId}`);
  const acceptedAt: number[] = [];
  let warnedDisposed = false;
  let warnedRateLimit = false;
  const keyFor = (key: string): string => `plugin:${pluginName}:${instanceId}:${key}`;
  const warnDisposed = (): void => {
    if (warnedDisposed) {
      return;
    }

    warnedDisposed = true;

    console.warn(
      `[mndw] Toast service for "${pluginName}" (${instanceId}) is disposed; the plugin instance was unmounted.`,
    );
  };
  const inertHandle = Object.freeze({dismiss: (): void => {}});
  const show = (options: PluginToastOptions) => {
    if (isDisposed()) {
      warnDisposed();

      return inertHandle;
    }

    const now = Date.now();
    const key = options.key === undefined ? undefined : keyFor(options.key);
    const replacing = key !== undefined && toastStore.toasts.some(
      (current) => current.key === key && current.scope === scope,
    );

    for (let index = acceptedAt.length - 1; index >= 0; index -= 1) {
      if (now - (acceptedAt[index] ?? now) >= TOAST_RATE_WINDOW_MS) {
        acceptedAt.splice(index, 1);
      }
    }

    if (acceptedAt.length < TOAST_RATE_LIMIT) {
      warnedRateLimit = false;
    }

    if (!replacing && acceptedAt.length >= TOAST_RATE_LIMIT) {
      if (!warnedRateLimit) {
        warnedRateLimit = true;

        console.warn(`[mndw] Toast rate limit exceeded for plugin "${pluginName}"; dropping toast.`);
      }

      return inertHandle;
    }

    if (!replacing) {
      acceptedAt.push(now);
    }

    const pluginLabel = getPluginManifestPresentation(
      entry,
      catalogCell,
      getHostLocale(),
    ).label;
    const id = toastStore.show({
      message: options.message,
      variant: options.variant,
      duration: options.duration,
      key,
      scope,
      pluginLabel,
      ...(options.action === undefined
        ? {}
        : {
          action: {
            label: options.action.label,
            onAction: (): void | Promise<void> => {
              try {
                const result = options.action?.onAction();

                if (result === undefined) {
                  return;
                }

                return Promise.resolve(result).catch((error: unknown): void => {
                  console.error(`[mndw] Toast action failed for plugin "${pluginName}" (${pluginLabel}):`, error);
                });
              } catch (error) {
                console.error(`[mndw] Toast action failed for plugin "${pluginName}" (${pluginLabel}):`, error);
              }
            },
          },
        }),
    });

    return {dismiss: (): void => {
      if (isDisposed()) {
        warnDisposed();

        return;
      }

      toastStore.dismiss(id);
    }};
  };
  const shortcut = (
    variant: NonNullable<PluginToastOptions['variant']>,
    message: string,
    options?: Omit<PluginToastOptions, 'message' | 'variant'>,
  ) => show({...options, message, variant});
  const facade: PluginToasts = Object.freeze({
    show,
    success: (message: string, options?: Omit<PluginToastOptions, 'message' | 'variant'>) =>
      shortcut('success', message, options),
    info: (message: string, options?: Omit<PluginToastOptions, 'message' | 'variant'>) =>
      shortcut('info', message, options),
    warning: (message: string, options?: Omit<PluginToastOptions, 'message' | 'variant'>) =>
      shortcut('warning', message, options),
    error: (message: string, options?: Omit<PluginToastOptions, 'message' | 'variant'>) =>
      shortcut('error', message, options),
    dismiss: (key: string): void => {
      if (isDisposed()) {
        warnDisposed();

        return;
      }

      toastStore.dismissKey(keyFor(key), scope);
    },
  });

  return {
    facade,
    dispose: (): void => {
      for (const current of [...toastStore.toasts]) {
        if (current.scope === scope && current.action !== undefined) {
          toastStore.dismiss(current.id);
        }
      }
    },
  };
}

/** Constructs a backend client from the list descriptor, using a rejecting stub when no routes exist. */
function backendClientFor(entry: PluginListEntry, onUnauthorized: () => void): BackendClient {
  const {routes} = entry.backend;

  if (Object.keys(routes ?? {}).length === 0) {
    return createBackendClient(entry.name, undefined, {onUnauthorized});
  }

  const descriptor: BackendDescriptor = {
    routes: routes ?? {},
    approval: entry.approval,
    enabled: entry.enabled,
  };

  return createBackendClient(entry.name, descriptor, {onUnauthorized});
}

/**
 * Builds the {@link PluginContext} handed to a plugin's `createInstance`.
 * The typed backend client is derived from the daemon list entry's descriptor,
 * so the daemon is authoritative for approval/enabled state and the client maps
 * its error envelope to typed errors.
 */
export interface CreatePluginContextOptions {
  entry: PluginListEntry;
  kind: 'widget' | 'page';
  instanceId: string;
  hostInfo: HostInfo;
  deviceInfo: DeviceInfoData;
  setTileTitle?: (title: string) => void;
  tile?: TileContextHost;
  page?: PageContextHost;
  pageRoute?: PageRoute;
  leaveGuards?: LeaveGuardService;
  catalogCell?: PluginCatalogCell;
  services: PluginContextServices;
}

export function createPluginContext(options: CreatePluginContextOptions): PluginContextHandle {
  const {entry, kind, instanceId, deviceInfo, setTileTitle, tile: tileHost, page: pageHost, pageRoute, leaveGuards,
    catalogCell, services} = options;
  const getHostLocale = (): string => services.locale.getLocale();
  const subscribeHostLocaleValue = (callback: (locale: string) => void): () => void =>
    services.locale.subscribeLocale(callback);
  const getPaletteTokens = (): PluginContext['appearance']['palette'] => services.palette.getTokens();
  const eventStream = services.eventStream;
  const onUnauthorized = services.sessionExpiry.guard();

  if (kind === 'page' && entry.type !== 'page') {
    throw new Error(`Plugin "${entry.name}" requires a page entry for page context`);
  }

  if (kind === 'page' && pageRoute === undefined) {
    throw new Error(`Page plugin "${entry.name}" requires a page route`);
  }

  if (kind === 'page' && leaveGuards === undefined) {
    throw new Error(`Page plugin "${entry.name}" requires leave guards`);
  }

  const lifetime = createPluginLifetime();
  const abortController = new AbortController();
  const deviceDomain = Object.create(null) as PluginContext['device']['domain'];

  Object.defineProperty(
    deviceDomain,
    'policies',
    {
      enumerable: true,
      value: createPoliciesFacade(services.policies, lifetime, abortController.signal),
    },
  );

  Object.defineProperty(
    deviceDomain,
    'mws',
    {
      enumerable: true,
      value: createMwsFacade(services.mws, lifetime, abortController.signal),
    },
  );

  Object.defineProperty(
    deviceDomain,
    'clients',
    {
      enumerable: true,
      value: createClientsFacade(services.clients, lifetime, abortController.signal),
    },
  );
  Object.freeze(deviceDomain);

  const theme$ = hostValue$(
    () => services.theme.getTheme(),
    (listener) => services.theme.subscribeTheme(listener),
    lifetime,
  );
  const palette$ = hostValue$(getPaletteTokens, (callback) => services.palette.subscribePalette(callback), lifetime);
  const gathering$ = hostValue$(
    () => services.telemetryGathering.get(),
    (listener) => services.telemetryGathering.subscribe(() => listener(services.telemetryGathering.get())),
    lifetime,
  ).pipe(filter((value): value is TelemetryGathering => value !== null));
  const telemetry = {
    fetchProjected: (...args: Parameters<typeof services.telemetry.fetchProjected>) =>
      services.telemetry.fetchProjected(...args),
    gathering$,
  };
  const appearance = Object.create(null) as PluginContext['appearance'];

  Object.defineProperties(
    appearance,
    {
      theme: {enumerable: true, get: () => services.theme.getTheme()},
      theme$: {enumerable: true, value: theme$},
      palette: {enumerable: true, get: () => getPaletteTokens()},
      palette$: {enumerable: true, value: palette$},
    },
  );
  Object.freeze(appearance);

  const {service, dispose: disposeOverlay} = createPluginOverlayService(
    entry.name,
    instanceId,
    services.overlayRuntime,
  );
  const eventFacadeId = createEventFacadeId();
  const leaveScope = Symbol(`leave:${entry.name}:${instanceId}`);
  const events = eventStream.createFacade(eventFacadeId, entry.name, entry.capabilities ?? [], lifetime);
  let disposed = false;
  let endedSize: TileSize | undefined;
  const readTileSize = (): TileSize => tileHost?.getSize() ?? UNMEASURED_TILE_SIZE;
  const pluginToasts = createPluginToastFacade(
    services.toast,
    entry,
    instanceId,
    catalogCell,
    getHostLocale,
    () => disposed,
  );
  const navigation = createPluginNavigation({getRouter: () => services.navigation(), isDisposed: () => disposed});
  const dispose: OverlayDispose = (reason) => {
    if (disposed) {
      return;
    }

    disposed = true;
    endedSize = readTileSize();

    tileHost?.clear();
    pageHost?.clear();
    leaveGuards?.disposeScope(leaveScope);
    abortController.abort();
    lifetime.end();

    eventStream.disposeFacade(eventFacadeId);

    pluginToasts.dispose();
    disposeOverlay(reason);
  };

  const setTileTitleForContext = (title: string): void => {
    if (!disposed) {
      setTileTitle?.(title);
    }
  };

  const widgetTile: WidgetTile | undefined = kind === 'widget'
    ? (() => {
      let mode: 'actions' | 'slot' | undefined;
      let slot: HTMLElement | null = null;

      return {
        get size(): TileSize {
          return endedSize ?? readTileSize();
        },
        size$: hostValue$(
          readTileSize,
          (listener) => tileHost?.subscribeSize(listener) ?? ((): void => {}),
          lifetime,
        ),
        setTitle: setTileTitleForContext,
        setActions: (actions): void => {
          if (disposed) {
            return;
          }

          assertTileActions(actions);

          if (mode === 'slot') {
            throw new Error(`Plugin "${entry.name}" cannot use tile actions after useHeaderSlot().`);
          }

          mode = 'actions';

          tileHost?.setActions(actions.map((action) => ({...action})));
        },
        useHeaderSlot: (): HTMLElement => {
          if (disposed) {
            slot ??= document.createElement('div');

            return slot;
          }

          if (mode === 'actions') {
            throw new Error(`Plugin "${entry.name}" cannot use the tile header slot after setActions().`);
          }

          mode = 'slot';
          slot ??= tileHost?.useHeaderSlot() ?? document.createElement('div');

          return slot;
        },
        fitHeight: (): void => {
          if (!disposed) {
            tileHost?.fitHeight();
          }
        },
      };
    })()
    : undefined;

  const variant = kind === 'page'
    ? (() => {
      if (pageRoute === undefined) {
        throw new Error(`Page plugin "${entry.name}" requires a page route`);
      }

      const pageNavigation = Object.freeze({
        ...navigation,
        guard: (guard: LeaveGuard): () => void => {
          assertLeaveGuard(guard);

          if (disposed || leaveGuards === undefined) {
            return () => {};
          }

          return leaveGuards.register(entry.name, leaveScope, guard);
        },
      });

      const frame = entry.type === 'page' && entry.frame !== false;
      let endMode: 'actions' | 'slot' | undefined;
      const slots = new Map<PageHeaderPlacement, HTMLElement>();

      return {
        kind: 'page' as const,
        pageRoute,
        navigation: pageNavigation,
        page: {
          frame,
          setTitle: (title: string): void => {
            if (!disposed) {
              pageHost?.setTitle(title);
            }
          },
          setActions: (actions: readonly PageAction[]): void => {
            if (disposed) {
              return;
            }

            if (!frame) {
              throw new Error(`Plugin "${entry.name}" has no page frame ("frame": false).`);
            }

            assertTileActions(actions, 'page.setActions()');

            if (endMode === 'slot') {
              throw new Error(`Plugin "${entry.name}" cannot use page actions after useHeaderSlot('end').`);
            }

            endMode = 'actions';

            pageHost?.setActions(actions.map((action) => ({...action})));
          },
          useHeaderSlot: (placement?: PageHeaderPlacement): HTMLElement => {
            const resolvedPlacement = placement ?? 'end';

            if (disposed) {
              let slot = slots.get(resolvedPlacement);

              if (slot === undefined) {
                slot = document.createElement('div');

                slots.set(resolvedPlacement, slot);
              }

              return slot;
            }

            if (placement !== undefined && placement !== 'end' && placement !== 'after-title') {
              throw new Error('page.useHeaderSlot() placement must be "end" or "after-title".');
            }

            if (!frame) {
              throw new Error(`Plugin "${entry.name}" has no page frame ("frame": false).`);
            }

            if (resolvedPlacement === 'end' && endMode === 'actions') {
              throw new Error(`Plugin "${entry.name}" cannot use the page end slot after setActions().`);
            }

            if (resolvedPlacement === 'end') {
              endMode = 'slot';
            }

            let slot = slots.get(resolvedPlacement);

            if (slot === undefined) {
              slot = pageHost?.useHeaderSlot(resolvedPlacement) ?? document.createElement('div');

              slots.set(resolvedPlacement, slot);
            }

            return slot;
          },
        },
      };
    })()
    : {
      kind: 'widget' as const,
      setTileTitle: setTileTitleForContext,
      tile: widgetTile as WidgetTile,
    };
  const context = {
    signal: abortController.signal,
    navigation,
    telemetry,
    history: createHistoryFacade(services.history, entry.name, lifetime, abortController.signal),
    events,
    storage: Object.freeze(Object.assign(
      Object.create(null) as {
        instance: PluginContext['storage']['instance'];
        shared: PluginContext['storage']['shared'];
      },
      {
        instance: new ScopedPluginStorage(
          `${PLUGIN_STORAGE_PREFIX}:${entry.name}:instance:${instanceId}:`,
          entry.name,
        ),
        shared: new DeviceSharedStorage(services.sharedStorage, entry.name),
      },
    )),
    device: Object.freeze(Object.assign(
      Object.create(null) as {
        info: PluginContext['device']['info'];
        rci: PluginContext['device']['rci'];
        interfaces: PluginContext['device']['interfaces'];
        domain: PluginContext['device']['domain'];
      },
      {
        info: createDeviceInfoContext(deviceInfo),
        rci: createPluginRci(createServiceFacade(services.rci.driver, PLUGIN_RCI_MANAGER_METHODS)),
        interfaces: createInterfacesFacade(services.interfaces, lifetime, abortController.signal),
        domain: deviceDomain,
      },
    )),
    i18n: createPluginI18n(catalogCell, getHostLocale, subscribeHostLocaleValue, lifetime),
    instanceId,
    timers: createPluginTimers(abortController.signal, () => services.tickerPool.create(lifetime)),
    backend: backendClientFor(entry, onUnauthorized),
    overlay: service,
    toast: pluginToasts.facade,
    ...variant,
    appearance,
  } satisfies PluginContext;

  Object.setPrototypeOf(context, null);

  return {context: Object.freeze(context), dispose};
}
