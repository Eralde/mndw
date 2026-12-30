/* eslint-disable svelte/prefer-svelte-reactivity -- the sets and maps here are local scratch values, not state */
import type {GridStack} from 'gridstack';
import type {PluginContextServices} from '../runtime/plugin-context.js';
import type {PluginRegistry} from '../runtime/plugin-registry.js';
import type {PluginStylesheets} from '../runtime/plugin-stylesheets.js';
import {getPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import {addWidgetTile} from './grid-dashboard-setup.js';
import {type PersistedGridTile, parseWidgetTileId} from './grid-layout-persistence.js';
import {type LayoutState, isDormant} from './layout-state.svelte.js';
import {removeTileController} from './tile-controller.js';

export interface DesktopGrid {
  ready: (readyGrid: GridStack) => void;
  destroyed: () => void;
  sync: () => void;
  addTile: (pluginName: string) => string | null;
  /** Asks GridStack to remove the tile; its `removed` event comes back through `widgetRemoved`. */
  removeWidget: (tileId: string) => boolean;
  layoutChanged: (layout: PersistedGridTile[]) => void;
  widgetRemoved: (tileId: string, tile?: PersistedGridTile) => void;
}

/**
 * Keeps the GridStack instance and the saved layout in step. Tiles added or removed
 * in code (restore, sync) raise the same events as the user's own changes, so those
 * events are ignored while `restoring` is set.
 */
export function createDesktopGrid(options: {
  layout: LayoutState;
  registry: Pick<PluginRegistry, 'get'>;
  pluginContextServices: PluginContextServices;
  pluginStylesheets: PluginStylesheets;
  isMobile: () => boolean;
  onRemoveRequest: (tileId: string) => void;
  onWidgetRemoved: (tileId: string, tile?: PersistedGridTile) => void;
}): DesktopGrid {
  const {layout, registry, pluginContextServices, pluginStylesheets, isMobile, onRemoveRequest, onWidgetRemoved} =
    options;
  let grid: GridStack | null = $state(null);
  let restoring = false;

  const restoreTile = (target: GridStack, tile: PersistedGridTile): void => {
    const parsed = parseWidgetTileId(tile.id);

    if (parsed === null) {
      return;
    }

    addWidgetTile(
      pluginContextServices,
      pluginStylesheets,
      registry,
      target,
      parsed.pluginName,
      onRemoveRequest,
      {
        x: tile.x,
        y: tile.y,
        w: tile.w,
        h: tile.h,
        instanceId: `${parsed.pluginName}:${parsed.counter}`,
      },
    );
  };

  const sync = (): void => {
    if (isMobile() || grid === null) {
      return;
    }

    const desiredTiles = new Map(layout.visibleTiles.map((tile) => [tile.id, tile]));
    const existingIds: string[] = [];

    restoring = true;

    try {
      for (const item of grid.getGridItems()) {
        const id = item.gridstackNode?.id;

        if (typeof id !== 'string') {
          grid.removeWidget(item, true, false);

          continue;
        }

        const tile = desiredTiles.get(id);

        if (tile === undefined) {
          grid.removeWidget(item, true, false);

          const parsed = parseWidgetTileId(id);
          const status = parsed === null ? undefined : getPluginLoadState(parsed.pluginName);

          removeTileController(id, {clearStorage: !isDormant(status)});

          continue;
        }

        existingIds.push(id);
        grid.update(item, {x: tile.x, y: tile.y, w: tile.w, h: tile.h});
      }

      for (const tile of desiredTiles.values()) {
        if (!existingIds.includes(tile.id)) {
          restoreTile(grid, tile);
        }
      }
    } finally {
      restoring = false;
    }
  };

  return {
    ready: (readyGrid) => {
      grid = readyGrid;
      restoring = true;

      try {
        for (const tile of layout.visibleTiles) {
          restoreTile(readyGrid, tile);
        }
      } finally {
        restoring = false;
      }
    },
    destroyed: () => {
      grid = null;
    },
    sync,
    addTile: (pluginName) =>
      grid === null
        ? null
        : addWidgetTile(
          pluginContextServices,
          pluginStylesheets,
          registry,
          grid,
          pluginName,
          onRemoveRequest,
        ),
    removeWidget: (tileId) => {
      const gridItem = grid?.getGridItems().find((item) => item.gridstackNode?.id === tileId);

      if (grid === null || gridItem === undefined) {
        return false;
      }

      grid.removeWidget(gridItem, true);

      return true;
    },
    layoutChanged: (layoutFromGrid) => {
      // Restored tiles are added programmatically; their change events must not persist.
      if (!restoring) {
        layout.applyGridLayout(layoutFromGrid);
      }
    },
    widgetRemoved: (tileId, tile) => {
      if (!restoring) {
        onWidgetRemoved(tileId, tile);
      }
    },
  };
}
