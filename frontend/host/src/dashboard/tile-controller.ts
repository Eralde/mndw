import type {TileLayout} from '@mndw/sdk-internal';
import {type AttachedScrollbar, type MndwButton, attachScrollbar} from '@mndw/ui';
import {FALLBACK_HOST_INFO} from '../constants.js';
import type {PluginContextServices, TileContextHost} from '../runtime/plugin-context.js';
import type {OverlayTeardownReason} from '../runtime/plugin-lifecycle.js';
import {type LoadedPlugin, type LoadedWidget, type PluginRegistry} from '../runtime/plugin-registry.js';
import {hasTile} from '../runtime/plugin-surfaces.js';
import type {PluginStylesheets} from '../runtime/plugin-stylesheets.js';
import {getPluginLoadListOutcome, getPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import {retryPluginLoad} from '../runtime/plugin-loader.js';
import {retrySandboxPlugin} from '../runtime/sandbox-loader.js';
import {
  type PluginCatalogCell,
  getPluginListPresentation,
  getPluginManifestPresentation,
} from '../services/plugin-catalog.service.js';
import {appState} from '../state/app.svelte.js';
import {type TileHeader, createTileHeader} from './tile-header.js';
import {type TileSizeSource, createTileSizeSource} from './tile-size.js';
import {createWidgetContext} from './widget-context.js';
import {type WidgetTileHandle, mountWidgetTile} from './widget-mount.js';

/**
 * A renderer-agnostic dashboard tile: the host-owned frame (title, close control, the scrolling
 * body and the plugin container inside it) plus the mounted plugin handle. Desktop (GridStack) and
 * mobile (flow list) renderers reparent {@link TileController.frame} into their own shells; the
 * controller — and therefore the live plugin instance — survives breakpoint switches.
 */
export interface TileController {
  id: string;
  pluginName: string;
  instanceId: string;
  frame: HTMLElement;
  header: TileHeader;
  /** The tile's scroller. It draws the shared scrollbar in its own shadow root, so no plugin ever mounts here. */
  body: HTMLElement;
  /**
   * The plugin container: a plain host-made child of {@link body}, so a widget keeps `attachShadow` and `slot`
   * attributes. Host notices (load failure, unavailable plugin) render here too.
   */
  mount: HTMLElement;
  /** Stops the body's drawn scrollbar; called when the tile is destroyed. */
  detachScrollbar: AttachedScrollbar;
  handle: WidgetTileHandle;
  /**
   * The plugin container's size, published to each plugin context and mirrored in the container's
   * `data-mndw-tile-*` attributes. It belongs to the controller because the container outlives every plugin mount.
   */
  sizeSource: TileSizeSource;
  /** Latest desktop GridStack dimensions, absent while the mobile renderer is active. */
  gridSize?: {w: number; h: number};
  /** Desktop-only action installed by the active GridStack item. */
  fitHeightHandler?: () => void;
  /** Mount whose successful settlement permits the initial desktop size notification. */
  readyHandle?: WidgetTileHandle;
  /** Handle already given its initial size notification. */
  initialResizeHandle?: WidgetTileHandle;
  themeUnsubscribe: () => void;
  catalogUnsubscribe: () => void;
  /** Stops the tile title following locale switches. */
  localeUnsubscribe: () => void;
  setTileTitle: (title: string) => void;
  setManifestLabel: (label: string) => void;
  getTileTitle: () => string;
  /** True while no plugin module is mounted and the host shows a load failure placeholder. */
  pluginLoadPlaceholder: boolean;
  /** True while the plugin is absent or disabled and its saved tile remains on screen. */
  pluginUnavailablePlaceholder: boolean;
  retrying: boolean;
  onRemoveRequest: (tileId: string) => void;
  hostT: PluginContextServices['locale']['hostT'];
  pluginStylesheets?: PluginStylesheets;
}

/**
 * Where a renderer puts a tile. `ensureTileController` attaches the frame before the plugin's `createInstance` runs,
 * so the plugin measures a connected container.
 */
export interface TilePlacement {
  layout: TileLayout;
  /** The tile's size in grid units; desktop only. */
  grid?: {w: number; h: number};
  attach(frame: HTMLElement): void;
}

const controllers = new Map<string, TileController>();

/** Gives a plugin context the header controls plus a view of the tile's size. */
function createTileHost(controller: TileController): TileContextHost {
  const mount = controller.header.createMount((): void => {
    controller.fitHeightHandler?.();
  });

  // The container may have changed size while no plugin was mounted (a hot reload): measure before the new instance.
  controller.sizeSource.refresh();

  return {
    ...mount,
    getSize: () => controller.sizeSource.getSize(),
    subscribeSize: (listener) => controller.sizeSource.subscribe(listener),
  };
}

function applyPlacement(controller: TileController, placement: TilePlacement): void {
  placement.attach(controller.frame);

  if (placement.layout === 'grid' && placement.grid !== undefined) {
    controller.gridSize = placement.grid;
  }

  controller.sizeSource.update({
    layout: placement.layout,
    grid: placement.layout === 'grid' ? placement.grid ?? null : null,
  });
}

function isLoadedWidget(plugin: LoadedPlugin | undefined): plugin is LoadedWidget {
  return plugin !== undefined && hasTile(plugin.entry);
}

function forwardResize(controller: TileController, size: {w: number; h: number}): void {
  const instance = controller.handle.getMounted()?.instance;

  if (instance?.onResize === undefined) {
    return;
  }

  try {
    instance.onResize(size);
  } catch (error) {
    console.error(`[mndw] Widget "${controller.pluginName}" onResize failed:`, error);
  }
}

function notifyInitialResize(controller: TileController, handle: WidgetTileHandle): void {
  if (
    controllers.get(controller.id) !== controller
    || controller.handle !== handle
    || controller.readyHandle !== handle
    || controller.initialResizeHandle === handle
    || controller.gridSize === undefined
  ) {
    return;
  }

  controller.initialResizeHandle = handle;

  forwardResize(controller, controller.gridSize);
}

async function settleWidgetMount(controller: TileController, handle: WidgetTileHandle): Promise<boolean> {
  const ready = await handle.whenReady();

  if (ready && controllers.get(controller.id) === controller && controller.handle === handle) {
    controller.readyHandle = handle;

    notifyInitialResize(controller, handle);
  }

  return ready;
}

/** A no-op handle for a placeholder tile with no mounted plugin instance. */
function placeholderTileHandle(): WidgetTileHandle {
  return {
    getMounted: (): null => {
      return null;
    },
    whenReady: (): Promise<boolean> => {
      return Promise.resolve(false);
    },
    dispose: (): void => {},
  };
}

/** A notice action in the same secondary style the dashboard toolbar uses for its own actions. */
function createNoticeButton(className: string, label: string): MndwButton {
  const button = document.createElement('mndw-button');

  button.className = className;
  button.variant = 'secondary';
  button.textContent = label;

  return button;
}

function createNoticeReason(reason: string): HTMLParagraphElement {
  const line = document.createElement('p');

  line.className = 'mndw-grid-tile__notice-reason';
  line.textContent = reason;

  return line;
}

function renderPluginLoadFailure(
  controller: TileController,
  onRemoveRequest: (tileId: string) => void,
  retry: () => void,
  hostT: PluginContextServices['locale']['hostT'],
): void {
  controller.pluginLoadPlaceholder = true;
  controller.pluginUnavailablePlaceholder = false;

  const state = getPluginLoadState(controller.pluginName);
  const retrying = state?.status === 'loading';
  const label = state === undefined
    ? controller.pluginName
    : getPluginManifestPresentation(state, state.catalog, appState.locale).label;
  const reason = state?.status === 'failed' && state.failureKind === 'blocked'
    ? hostT('plugin-load.blocked')
    : null;

  const currentNotice = controller.mount.querySelector<HTMLElement>('.mndw-grid-tile__notice--plugin-load-failed');
  const currentReason = currentNotice?.querySelector('.mndw-grid-tile__notice-reason')?.textContent ?? null;

  if (
    currentNotice?.getAttribute('aria-busy') === String(retrying)
    && currentNotice.querySelector('h3')?.textContent === hostT('dashboard.plugin-load-failed', {label})
    && currentReason === reason
  ) {
    return;
  }

  const notice = document.createElement('section');

  notice.className = 'mndw-grid-tile__notice mndw-grid-tile__notice--plugin-load-failed';

  notice.setAttribute('role', 'alert');
  notice.setAttribute('aria-busy', String(retrying));

  const message = document.createElement('div');
  const heading = document.createElement('h3');

  heading.textContent = hostT('dashboard.plugin-load-failed', {label});

  message.append(heading);

  if (reason !== null) {
    message.append(createNoticeReason(reason));
  }

  const retryButton = createNoticeButton('mndw-grid-tile__retry', hostT('dashboard.retry-plugin-load'));

  retryButton.disabled = retrying;

  retryButton.setAttribute('aria-busy', String(retrying));

  retryButton.onclick = () => {
    if (retryButton.disabled) {
      return;
    }

    retryButton.disabled = true;

    retryButton.setAttribute('aria-busy', 'true');
    notice.setAttribute('aria-busy', 'true');
    retry();
  };

  const removeButton = createNoticeButton('mndw-grid-tile__remove-failed', hostT('dashboard.remove-failed-plugin'));

  removeButton.onclick = () => onRemoveRequest(controller.id);

  notice.append(message, retryButton, removeButton);
  controller.mount.replaceChildren(notice);

  controller.retrying = retrying;
}

function renderPluginUnavailable(
  controller: TileController,
  onRemoveRequest: (tileId: string) => void,
  hostT: PluginContextServices['locale']['hostT'],
): void {
  if (
    controller.mount.querySelector('.mndw-grid-tile__notice--plugin-unavailable') !== null
  ) {
    return;
  }

  const notice = document.createElement('section');

  notice.className = 'mndw-grid-tile__notice mndw-grid-tile__notice--plugin-unavailable';

  notice.setAttribute('role', 'status');

  const heading = document.createElement('h3');

  heading.textContent = hostT('dashboard.plugin-unavailable');

  const removeButton = createNoticeButton(
    'mndw-grid-tile__remove-unavailable',
    hostT('dashboard.remove-unavailable-plugin'),
  );

  removeButton.onclick = () => onRemoveRequest(controller.id);

  notice.append(heading, removeButton);
  controller.mount.replaceChildren(notice);

  controller.pluginLoadPlaceholder = false;
  controller.pluginUnavailablePlaceholder = true;
  controller.retrying = false;
}

async function retryFailedPlugin(controller: TileController): Promise<void> {
  if (controller.retrying) {
    return;
  }

  controller.retrying = true;

  try {
    if (
      typeof __MNDW_SANDBOX__ !== 'undefined'
      && (__MNDW_SANDBOX__ === 'virtual' || __MNDW_SANDBOX__ === 'url')
    ) {
      await retrySandboxPlugin(controller.pluginName);
    } else {
      await retryPluginLoad(controller.pluginName);
    }
  } finally {
    controller.retrying = false;
  }
}

/** The scrolling tile body and, inside it, the plain container the widget mounts into. */
function buildTileBody(): {body: HTMLElement; mount: HTMLElement} {
  const body = document.createElement('div');
  const mount = document.createElement('div');

  body.className = 'mndw-grid-tile__body';
  mount.className = 'mndw-grid-tile__mount';

  body.append(mount);

  return {body, mount};
}

/** Builds the host-owned tile frame and returns the frame root, the scrolling body and the plugin container. */
function buildTileFrame(
  id: string,
  pluginName: string,
  label: string,
  onRemove: () => void,
  hostT: PluginContextServices['locale']['hostT'],
  overlayRuntime: PluginContextServices['overlayRuntime'],
): {
  frame: HTMLElement;
  header: TileHeader;
  body: HTMLElement;
  mount: HTMLElement;
  setTileTitle: (title: string) => void;
  getTileTitle: () => string;
  setManifestLabel: (label: string) => void;
} {
  const frame = document.createElement('div');

  frame.className = 'mndw-grid-tile';
  frame.dataset.widgetId = '';

  const header = createTileHeader({id, pluginName, label, onRemove, hostT, overlayRuntime});

  const {body, mount} = buildTileBody();

  frame.append(header.element, body);

  return {
    frame,
    header,
    body,
    mount,
    setTileTitle: (title): void => header.setTitle(title),
    getTileTitle: (): string => header.getTitle(),
    setManifestLabel: (nextLabel): void => header.setManifestLabel(nextLabel),
  };
}

function updateControllerManifestLabel(
  controller: TileController,
  plugin: LoadedPlugin,
  cell: PluginCatalogCell | undefined,
  locale = appState.locale,
): void {
  controller.catalogUnsubscribe();
  controller.setManifestLabel(
    getPluginManifestPresentation(plugin.entry, cell, locale).label,
  );

  controller.catalogUnsubscribe = cell?.subscribe(() => {
    controller.setManifestLabel(
      getPluginManifestPresentation(plugin.entry, cell, appState.locale).label,
    );
  }) ?? (() => {});
}

/** The translated name from the list: a plugin that does not run has no catalog cell to follow a locale switch. */
function listLabel(pluginName: string, locale: string): string {
  const state = getPluginLoadState(pluginName);

  return state === undefined ? pluginName : getPluginListPresentation(state, locale).label;
}

/** The title follows the running plugin's catalog, and the list's names once it stops running. */
function refreshControllerLabel(
  controller: TileController,
  registry: Pick<PluginRegistry, 'get'>,
  locale: string,
): void {
  const plugin = registry.get(controller.pluginName);

  if (plugin === undefined) {
    controller.setManifestLabel(listLabel(controller.pluginName, locale));

    return;
  }

  updateControllerManifestLabel(controller, plugin, plugin.catalog, locale);
}

function hydrateLoadedPlugin(
  controller: TileController,
  plugin: LoadedPlugin,
  pluginContextServices: PluginContextServices,
  registry: Pick<PluginRegistry, 'get'>,
): void {
  controller.pluginLoadPlaceholder = false;
  controller.pluginUnavailablePlaceholder = false;
  controller.retrying = false;
  controller.mount.textContent = '';

  const handle = mountWidgetTile(
    controller.mount,
    plugin,
    createWidgetContext(
      pluginContextServices,
      registry,
      controller.pluginName,
      controller.instanceId,
      undefined,
      controller.setTileTitle,
      createTileHost(controller),
      plugin,
    ),
    {
      errorText: pluginContextServices.locale.hostT('dashboard.widget-error'),
      pluginStylesheets: controller.pluginStylesheets,
    },
  );

  controller.handle = handle;

  void handle.whenReady().then((ready) => {
    if (ready) {
      if (controllers.get(controller.id) === controller && controller.handle === handle) {
        controller.readyHandle = handle;

        notifyInitialResize(controller, handle);
      }

      return;
    }

    if (controllers.get(controller.id) !== controller || controller.handle !== handle) {
      return;
    }

    renderPluginLoadFailure(
      controller,
      controller.onRemoveRequest,
      () => {
        if (controllers.get(controller.id) !== controller || controller.handle !== handle) {
          return;
        }

        handle.dispose();
        hydrateLoadedPlugin(controller, plugin, pluginContextServices, registry);
      },
      pluginContextServices.locale.hostT,
    );
  });
}

/**
 * Builds a new tile's frame and its controller with no plugin state yet: the plugin container follows the host
 * theme, and the body draws the shared scrollbar.
 */
function createTileController(tile: {
  id: string;
  pluginName: string;
  instanceId: string;
  label: string;
  pluginContextServices: PluginContextServices;
  onRemoveRequest: (tileId: string) => void;
  pluginStylesheets?: PluginStylesheets;
  layout: TileLayout;
}): TileController {
  const {id, pluginContextServices, onRemoveRequest} = tile;
  const {frame, header, body, mount, setTileTitle, getTileTitle, setManifestLabel} = buildTileFrame(
    id,
    tile.pluginName,
    tile.label,
    () => onRemoveRequest(id),
    pluginContextServices.locale.hostT,
    pluginContextServices.overlayRuntime,
  );

  frame.dataset.widgetId = id;
  mount.dataset.theme = pluginContextServices.theme.getTheme();

  header.setTheme(pluginContextServices.theme.getTheme());

  return {
    id,
    pluginName: tile.pluginName,
    instanceId: tile.instanceId,
    frame,
    header,
    body,
    mount,
    // The body is the tile's only scroller and stays attached across breakpoint switches: on mobile it is
    // `overflow: visible`, so it draws no bar there. `contain` keeps a wheel at the tile's end from scrolling the grid.
    detachScrollbar: attachScrollbar(body, {overscroll: 'contain'}),
    sizeSource: createTileSizeSource({mount, layout: tile.layout}),
    themeUnsubscribe: pluginContextServices.theme.subscribeTheme((theme) => {
      mount.dataset.theme = theme;

      header.setTheme(theme);
    }),
    catalogUnsubscribe: () => {},
    localeUnsubscribe: () => {},
    handle: placeholderTileHandle(),
    setTileTitle,
    getTileTitle,
    setManifestLabel,
    pluginLoadPlaceholder: false,
    pluginUnavailablePlaceholder: false,
    retrying: false,
    onRemoveRequest,
    hostT: pluginContextServices.locale.hostT,
    pluginStylesheets: tile.pluginStylesheets,
  };
}

/**
 * Returns the registered controller for `widget-<instanceId>` or creates one: builds
 * the frame, mounts the plugin (or a deps notice), and registers it. Returns `null`
 * when the plugin is unavailable or not a widget. Reuse is what makes breakpoint
 * switches reparent instead of remount — the second renderer gets the same frame.
 */
export function ensureTileController(
  pluginContextServices: PluginContextServices,
  registry: Pick<PluginRegistry, 'get'>,
  pluginName: string,
  instanceId: string,
  onRemoveRequest: (tileId: string) => void,
  pluginStylesheets?: PluginStylesheets,
  placement?: TilePlacement,
): TileController | null {
  const id = `widget-${instanceId}`;
  const existing = controllers.get(id);

  if (existing !== undefined) {
    if (placement !== undefined) {
      applyPlacement(existing, placement);
    }

    return existing;
  }

  const plugin = registry.get(pluginName);
  const loadedWidget = isLoadedWidget(plugin) ? plugin : undefined;
  const loadState = getPluginLoadState(pluginName);
  const unavailableWidget = getPluginLoadListOutcome() === 'ok'
    && (loadState === undefined || (hasTile(loadState) && !loadState.runnable));

  if (
    loadedWidget === undefined
    && !unavailableWidget
    && !(loadState !== undefined
      && loadState.runnable
      && hasTile(loadState)
      && (loadState.status === 'failed' || loadState.status === 'loading'))
  ) {
    return null;
  }

  const label = loadedWidget === undefined
    ? listLabel(pluginName, appState.locale)
    : getPluginManifestPresentation(loadedWidget.entry, loadedWidget.catalog, appState.locale).label;
  const controller = createTileController({
    id,
    pluginName,
    instanceId,
    label,
    pluginContextServices,
    onRemoveRequest,
    pluginStylesheets,
    layout: placement?.layout ?? 'grid',
  });

  controller.pluginLoadPlaceholder = loadedWidget === undefined && !unavailableWidget;
  controller.pluginUnavailablePlaceholder = unavailableWidget;
  controller.retrying = loadState?.status === 'loading';

  controllers.set(id, controller);

  controller.localeUnsubscribe = pluginContextServices.locale.subscribeLocale((locale) => {
    if (controllers.get(id) !== controller) {
      return;
    }

    refreshControllerLabel(controller, registry, locale);
  });

  if (loadedWidget !== undefined) {
    updateControllerManifestLabel(controller, loadedWidget, loadedWidget.catalog);
  }

  if (placement !== undefined) {
    applyPlacement(controller, placement);
  }

  if (controller.pluginUnavailablePlaceholder) {
    renderPluginUnavailable(controller, onRemoveRequest, controller.hostT);
  } else if (controller.pluginLoadPlaceholder) {
    renderPluginLoadFailure(
      controller,
      onRemoveRequest,
      () => {
        void retryFailedPlugin(controller);
      },
      controller.hostT,
    );
  } else if (loadedWidget !== undefined) {
    hydrateLoadedPlugin(controller, loadedWidget, pluginContextServices, registry);
  }

  return controller;
}

function refreshPluginLoadPlaceholder(
  controller: TileController,
  onRemoveRequest: (tileId: string) => void,
  registry: Pick<PluginRegistry, 'get'>,
  pluginContextServices: PluginContextServices,
): void {
  if (controllers.get(controller.id) !== controller) {
    return;
  }

  const state = getPluginLoadState(controller.pluginName);
  const unavailable = getPluginLoadListOutcome() === 'ok'
    && (state === undefined || (hasTile(state) && !state.runnable));

  if (unavailable) {
    if (!controller.pluginUnavailablePlaceholder) {
      controller.handle.dispose({clearStorage: false, closeReason: 'plugin-unmount'});

      controller.handle = placeholderTileHandle();
    }

    renderPluginUnavailable(controller, onRemoveRequest, pluginContextServices.locale.hostT);

    return;
  }

  if (!controller.pluginLoadPlaceholder && !controller.pluginUnavailablePlaceholder) {
    return;
  }

  if (state?.status === 'loaded') {
    const plugin = registry.get(controller.pluginName);

    if (isLoadedWidget(plugin)) {
      hydrateLoadedPlugin(controller, plugin, pluginContextServices, registry);
    }

    return;
  }

  if (state?.status === 'failed') {
    if (controller.pluginUnavailablePlaceholder) {
      controller.pluginUnavailablePlaceholder = false;
      controller.pluginLoadPlaceholder = true;
    }

    renderPluginLoadFailure(
      controller,
      onRemoveRequest,
      () => {
        void retryFailedPlugin(controller);
      },
      pluginContextServices.locale.hostT,
    );
  } else if (state?.status === 'loading' && controller.pluginLoadPlaceholder) {
    renderPluginLoadFailure(
      controller,
      onRemoveRequest,
      () => {
        void retryFailedPlugin(controller);
      },
      pluginContextServices.locale.hostT,
    );
  }
}

/** Refreshes failure placeholders after a retry or a newer loader generation completes. */
export function refreshPluginLoadPlaceholders(
  pluginContextServices: PluginContextServices,
  registry: Pick<PluginRegistry, 'get'>,
): void {
  for (const controller of controllers.values()) {
    refreshPluginLoadPlaceholder(
      controller,
      controller.onRemoveRequest,
      registry,
      pluginContextServices,
    );
  }
}

export function getTileController(tileId: string): TileController | undefined {
  return controllers.get(tileId);
}

/** Stores current desktop grid dimensions and notifies an already-mounted instance once. */
export function setWidgetTileGridSize(id: string, size: {w: number; h: number}): void {
  const controller = getTileController(id);

  if (controller === undefined) {
    return;
  }

  controller.gridSize = size;

  controller.sizeSource.update({grid: size});

  if (controller.readyHandle === controller.handle) {
    notifyInitialResize(controller, controller.handle);
  }
}

/** Marks the desktop renderer inactive so later mounts cannot reuse stale grid dimensions. */
export function clearWidgetTileGridSize(id: string): void {
  const controller = getTileController(id);

  if (controller !== undefined) {
    controller.gridSize = undefined;
    controller.fitHeightHandler = undefined;
    controller.initialResizeHandle = undefined;

    controller.sizeSource.update({grid: null});
  }
}

/** Records a GridStack resize and forwards it unless it is the instance's first desktop size. */
export function notifyWidgetTileResized(id: string, size: {w: number; h: number}): void {
  const controller = getTileController(id);

  if (controller === undefined) {
    return;
  }

  const initialAlreadySent = controller.initialResizeHandle === controller.handle;

  controller.gridSize = size;

  controller.sizeSource.update({grid: size});

  if (controller.readyHandle !== controller.handle) {
    return;
  }

  if (!initialAlreadySent) {
    notifyInitialResize(controller, controller.handle);

    return;
  }

  forwardResize(controller, size);
}

/**
 * Disposes a single tile: unmounts its plugin, closes its overlays, clears only that
 * instance's storage, and detaches its frame from whichever shell holds it.
 */
export function removeTileController(
  tileId: string,
  options: {clearStorage?: boolean} = {},
): void {
  const controller = controllers.get(tileId);

  if (controller === undefined) {
    return;
  }

  controllers.delete(tileId);
  controller.themeUnsubscribe();
  controller.catalogUnsubscribe();
  controller.localeUnsubscribe();
  controller.detachScrollbar();
  controller.frame.remove();
  controller.handle.dispose({
    clearStorage: options.clearStorage ?? true,
    closeReason: 'plugin-unmount',
  });
  controller.sizeSource.destroy();
}

/**
 * Re-mounts every live tile of `pluginName` with the hot-reloaded `next` module,
 * reusing each controller's plugin container, instance id, and storage. If any candidate
 * `createInstance` fails, candidates are disposed and `prior` is remounted; reports
 * `false` in that case. No-op returning `true` when no tile matches.
 */
export async function remountWidgetTiles(
  pluginContextServices: PluginContextServices,
  _registry: Pick<PluginRegistry, 'get'>, // kept to keep signature aligned with `defaultRemountWidgets`
  pluginName: string,
  next: LoadedPlugin,
  prior: LoadedPlugin,
  pluginStylesheets?: PluginStylesheets,
): Promise<boolean> {
  const affected = [...controllers.values()].filter((controller) => controller.pluginName === pluginName);

  if (affected.length === 0) {
    return true;
  }

  for (const controller of affected) {
    controller.handle.dispose({clearStorage: false, closeReason: 'host-navigation'});
  }

  const mountAll = (plugin: LoadedPlugin): Array<{controller: TileController; handle: WidgetTileHandle}> =>
    affected.map((controller) => {
      updateControllerManifestLabel(controller, plugin, plugin.catalog);
      controller.setTileTitle('');

      const hostInfo = appState.hostInfo ?? FALLBACK_HOST_INFO;

      controller.handle = mountWidgetTile(
        controller.mount,
        plugin,
        createWidgetContext(
          pluginContextServices,
          _registry,
          controller.pluginName,
          controller.instanceId,
          hostInfo,
          controller.setTileTitle,
          createTileHost(controller),
          plugin,
        ),
        {
          errorText: pluginContextServices.locale.hostT('dashboard.widget-error'),
          pluginStylesheets: pluginStylesheets ?? controller.pluginStylesheets,
        },
      );

      return {controller, handle: controller.handle};
    });

  const candidateMounts = mountAll(next);
  const settled = await Promise.all(
    candidateMounts.map(({controller, handle}) => settleWidgetMount(controller, handle)),
  );

  if (settled.every(Boolean)) {
    return true;
  }

  for (const {handle} of candidateMounts) {
    handle.dispose({clearStorage: false, closeReason: 'host-navigation'});
  }

  const priorMounts = mountAll(prior);

  await Promise.all(priorMounts.map(({controller, handle}) => settleWidgetMount(controller, handle)));

  return false;
}

/**
 * Tears down every tile. `closeReason` is `host-navigation` when the dashboard page
 * itself unmounts (leaving the view) and preserves instance storage.
 */
export function destroyAllTiles(closeReason: OverlayTeardownReason = 'plugin-unmount'): void {
  for (const [id, controller] of controllers) {
    try {
      controller.handle.dispose({clearStorage: false, closeReason});
    } catch (error) {
      console.error(`[mndw] Failed to unmount tile ${id}:`, error);
    } finally {
      controller.themeUnsubscribe();
      controller.catalogUnsubscribe();
      controller.localeUnsubscribe();
      controller.detachScrollbar();
      controller.sizeSource.destroy();
    }
  }

  controllers.clear();
}
