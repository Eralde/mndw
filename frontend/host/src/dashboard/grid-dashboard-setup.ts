import type {GridItemHTMLElement, GridStack} from 'gridstack';
import {
  type TileController,
  ensureTileController,
  getTileController,
  notifyWidgetTileResized,
  setWidgetTileGridSize,
} from './tile-controller.js';
import {createTileFitHandler} from './tile-fit.js';
import {getNextInstanceId} from './widget-counter.js';
import {getWidgetSize} from './widget-size.js';
import type {PluginContextServices} from '../runtime/plugin-context.js';
import type {LoadedPlugin, LoadedWidget, PluginRegistry} from '../runtime/plugin-registry.js';
import {getPluginLoadListOutcome, getPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import type {PluginStylesheets} from '../runtime/plugin-stylesheets.js';
import {hasTile, tileSizeOf} from '../runtime/plugin-surfaces.js';

function isLoadedWidget(plugin: LoadedPlugin | undefined): plugin is LoadedWidget {
  return plugin !== undefined && hasTile(plugin.entry);
}

/** A restored tile's persisted geometry plus its parsed instance id. */
export interface RestoredTilePosition {
  x: number;
  y: number;
  w: number;
  h: number;
  instanceId: string;
}

function installTileFitHandler(controller: TileController, grid: GridStack, item: GridItemHTMLElement): void {
  controller.fitHeightHandler = createTileFitHandler({
    controller,
    grid,
    item,
    isControllerCurrent: () => getTileController(controller.id) === controller,
  });
}

/**
 * Adds a widget tile to the grid and attaches its shared tile controller's frame.
 * Returns the tile id (`widget-<instanceId>`), or `null` when the plugin is
 * unavailable, has no tile, or GridStack produced no content element.
 *
 * New tiles omit `x`/`y` so GridStack auto-places them; restored tiles override
 * `x`/`y`/`w`/`h`/`instance-id` while the current manifest `minW`/`minH` stay
 * authoritative. A controller that already exists (returning from the mobile
 * renderer) is reused — its frame reparents into the new grid item, keeping the
 * live plugin instance.
 */
export function addWidgetTile(
  pluginContextServices: PluginContextServices,
  pluginStylesheets: PluginStylesheets,
  registry: Pick<PluginRegistry, 'get'>,
  grid: GridStack,
  pluginName: string,
  onRemoveRequest: (tileId: string) => void,
  position?: RestoredTilePosition,
): string | null {
  const plugin = registry.get(pluginName);
  const loadedWidget = isLoadedWidget(plugin) ? plugin : undefined;
  const loadState = getPluginLoadState(pluginName);
  const unavailableWidget = getPluginLoadListOutcome() === 'ok'
    && (loadState === undefined || (hasTile(loadState) && !loadState.runnable));
  const failedWidget = loadState !== undefined && loadState.runnable && hasTile(loadState)
    && (loadState.status === 'failed' || loadState.status === 'loading');

  if (loadedWidget === undefined && !failedWidget && !unavailableWidget) {
    return null;
  }

  const instanceId = position?.instanceId ?? getNextInstanceId(pluginName);
  const loadedWidgetSize = loadedWidget === undefined ? undefined : tileSizeOf(loadedWidget.entry);
  const size = loadedWidgetSize !== undefined
    ? getWidgetSize(loadedWidgetSize)
    : position === undefined
    ? getWidgetSize(loadState?.size ?? {w: 4, h: 3})
    : {w: position.w, h: position.h};
  const gridItem = grid.addWidget({
    id: `widget-${instanceId}`,
    x: position?.x,
    y: position?.y,
    w: position?.w ?? size.w,
    h: position?.h ?? size.h,
    ...(loadedWidget === undefined ? {} : {minW: size.minW, minH: size.minH}),
  });

  const contentEl = gridItem.querySelector<HTMLElement>('.grid-stack-item-content');

  if (contentEl === null) {
    // GridStack gave us a tile without its content surface: roll it back. No `removed` event: the page's removal
    // handler would show a "widget removed" toast with Undo for a tile that never appeared.
    grid.removeWidget(gridItem, true, false);

    return null;
  }

  const gridSize = {
    w: gridItem.gridstackNode?.w ?? position?.w ?? size.w,
    h: gridItem.gridstackNode?.h ?? position?.h ?? size.h,
  };
  // The grid item exists before the plugin mounts: the controller attaches its frame here first, so `createInstance`
  // finds a connected container with its real size.
  const controller = ensureTileController(
    pluginContextServices,
    registry,
    pluginName,
    instanceId,
    onRemoveRequest,
    pluginStylesheets,
    {
      layout: 'grid',
      grid: gridSize,
      attach: (frame) => contentEl.appendChild(frame),
    },
  );

  if (controller === null) {
    grid.removeWidget(gridItem, true, false);

    return null;
  }

  installTileFitHandler(controller, grid, gridItem);

  setWidgetTileGridSize(controller.id, gridSize);

  // Re-prepare after attaching the frame so GridStack sees its header handle.
  grid.prepareDragDrop(gridItem, true);

  return controller.id;
}

/** Forwards new grid-unit dimensions to a tile's optional `onResize`, isolating throws. */
export function resizeWidgetTile(id: string, size: {w: number; h: number}): void {
  notifyWidgetTileResized(id, size);
}
