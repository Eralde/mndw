/* eslint-disable svelte/prefer-svelte-reactivity -- the sets and maps here are local scratch values, not state */
import type {PluginRegistry} from '../runtime/plugin-registry.js';
import {
  type PluginLoadState,
  getPluginListSnapshot,
  getPluginLoadListOutcome,
  getPluginLoadState,
} from '../runtime/plugin-load-state.svelte.js';
import {hasTile, tileSizeOf} from '../runtime/plugin-surfaces.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {clearInstanceStorage} from '../services/storage.service.js';
import type {ToastStore} from '../services/toast/toast.svelte.js';
import {
  type PersistedGridTile,
  loadDashboardLayout,
  parseWidgetTileId,
  placeTileBelowLayout,
  saveDashboardLayout,
} from './grid-layout-persistence.js';
import {removeTileController} from './tile-controller.js';
import {getNextInstanceId, raiseInstanceCounter} from './widget-counter.js';
import type {WidgetSize} from './widget-size.js';

const PERSIST_DEBOUNCE_MS = 500;
const LAYOUT_SAVE_TOAST_KEY = 'dashboard-layout-save';

export interface TakenTile {
  tile: PersistedGridTile;
  tileIndex: number;
  mobileIndex: number;
}

export interface LayoutState {
  /** Every saved tile, also those of plugins that cannot show one right now. */
  readonly tiles: PersistedGridTile[];
  readonly visibleTiles: PersistedGridTile[];
  readonly visibleMobileOrder: string[];
  has: (tileId: string) => boolean;
  /** The grid reports its visible tiles; hidden ones keep their geometry. Saved after a debounce. */
  applyGridLayout: (visibleLayout: PersistedGridTile[]) => void;
  /** The phone order covers the visible tiles only; the slots of hidden ones stay where they were. */
  commitMobileOrder: (nextVisibleOrder: string[]) => void;
  addMobileTile: (pluginName: string) => string | null;
  adoptGridTile: (tileId: string) => void;
  take: (tileId: string, removedTile?: PersistedGridTile) => TakenTile;
  putBack: (taken: TakenTile) => void;
  /** Drops the tiles of plugins that lost their tile, with their controllers and storage. */
  dropUnavailableTiles: () => boolean;
  persistNow: () => void;
  flush: () => void;
}

/** A plugin the list confirms but that cannot run now keeps its tile as a placeholder. */
export function isDormant(status: PluginLoadState | undefined): boolean {
  return getPluginLoadListOutcome() === 'ok'
    && (status === undefined || (hasTile(status) && !status.runnable));
}

/**
 * The saved dashboard: tiles with their geometry and the phone order, loaded once
 * when the page is created (before either renderer mounts) and saved from there on.
 */
export function createLayoutState(
  registry: Pick<PluginRegistry, 'get'>,
  toast: Pick<ToastStore, 'show' | 'dismissKey'>,
): LayoutState {
  let tiles: PersistedGridTile[] = $state([]);
  let mobileOrder: string[] = $state([]);
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingPersist: ReturnType<typeof snapshot> | null = null;

  const resolveWidgetSize = (pluginName: string): WidgetSize | undefined => {
    const plugin = registry.get(pluginName);

    return plugin === undefined ? undefined : tileSizeOf(plugin.entry);
  };

  const isTileVisible = (tileId: string): boolean => {
    const parsed = parseWidgetTileId(tileId);

    if (parsed === null) {
      return false;
    }

    const status = getPluginLoadState(parsed.pluginName);

    if (status !== undefined) {
      return hasTile(status);
    }

    const plugin = registry.get(parsed.pluginName);

    return getPluginLoadListOutcome() === 'ok'
      || (plugin !== undefined && hasTile(plugin.entry));
  };

  const visibleTiles = $derived.by(() => tiles.filter((tile) => isTileVisible(tile.id)));
  const visibleMobileOrder = $derived.by(() => {
    const visibleIds = new Set(visibleTiles.map((tile) => tile.id));

    return mobileOrder.filter((id) => visibleIds.has(id));
  });

  const snapshot = (): {tiles: PersistedGridTile[]; mobileOrder: string[]} => ({
    tiles: $state.snapshot(tiles),
    mobileOrder: $state.snapshot(mobileOrder),
  });

  const persistLayout = (layout = snapshot()): void => {
    clearTimeout(debounceTimer);

    pendingPersist = null;

    if (getPluginLoadListOutcome() !== 'ok') {
      return;
    }

    if (saveDashboardLayout(layout)) {
      toast.dismissKey(LAYOUT_SAVE_TOAST_KEY);
    } else {
      toast.show({
        key: LAYOUT_SAVE_TOAST_KEY,
        message: hostT('dashboard.layout-save-failed'),
        variant: 'warning',
      });
    }
  };

  const scheduleSave = (): void => {
    if (getPluginLoadListOutcome() !== 'ok') {
      return;
    }

    clearTimeout(debounceTimer);

    pendingPersist = snapshot();

    debounceTimer = setTimeout(
      () => {
        if (pendingPersist !== null) {
          persistLayout(pendingPersist);
        }
      },
      PERSIST_DEBOUNCE_MS,
    );
  };

  const listOutcome = getPluginLoadListOutcome();
  const entries = listOutcome === 'ok' ? getPluginListSnapshot() ?? [] : [];
  const loaded = loadDashboardLayout(
    resolveWidgetSize,
    {
      listOutcome,
      getPlugin: getPluginLoadState,
      entries,
    },
  );

  if (loaded !== null) {
    tiles = loaded.tiles;
    mobileOrder = loaded.mobileOrder;

    const maxCounter = new Map<string, number>();

    for (const tile of loaded.tiles) {
      const parsed = parseWidgetTileId(tile.id);

      if (parsed !== null) {
        maxCounter.set(
          parsed.pluginName,
          Math.max(maxCounter.get(parsed.pluginName) ?? 0, parsed.counter),
        );
      }
    }

    for (const [name, counter] of maxCounter) {
      raiseInstanceCounter(name, counter);
    }
  }

  return {
    get tiles(): PersistedGridTile[] {
      return tiles;
    },
    get visibleTiles(): PersistedGridTile[] {
      return visibleTiles;
    },
    get visibleMobileOrder(): string[] {
      return visibleMobileOrder;
    },
    has: (tileId) => tiles.some((tile) => tile.id === tileId),
    applyGridLayout: (visibleLayout) => {
      if (getPluginLoadListOutcome() !== 'ok') {
        return;
      }

      const visibleIds = new Set(visibleLayout.map((tile) => tile.id));
      const hiddenTiles = tiles.filter((tile) => {
        const parsed = parseWidgetTileId(tile.id);

        return parsed !== null && isDormant(getPluginLoadState(parsed.pluginName)) && !visibleIds.has(tile.id);
      });

      tiles = [...visibleLayout, ...hiddenTiles];

      scheduleSave();
    },
    commitMobileOrder: (nextVisibleOrder) => {
      if (getPluginLoadListOutcome() !== 'ok') {
        return;
      }

      const visibleIds = new Set(visibleMobileOrder);
      let nextIndex = 0;
      const merged = mobileOrder.map((id) => {
        if (!visibleIds.has(id)) {
          return id;
        }

        const next = nextVisibleOrder[nextIndex];

        nextIndex += 1;

        return next ?? id;
      });

      for (const id of nextVisibleOrder.slice(nextIndex)) {
        if (!merged.includes(id)) {
          merged.push(id);
        }
      }

      mobileOrder = merged;

      persistLayout();
    },
    addMobileTile: (pluginName) => {
      const size = resolveWidgetSize(pluginName);

      if (size === undefined) {
        return null;
      }

      // The mobile shell creates the controller when it adopts the tile, so the plugin mounts into an attached frame.
      const id = `widget-${getNextInstanceId(pluginName)}`;

      // No GridStack on mobile to auto-place: compute desktop geometry below the
      // current layout so the tile appears at the end on the next desktop visit.
      tiles = [...tiles, {id, ...placeTileBelowLayout(tiles, size)}];
      mobileOrder = [...mobileOrder, id];

      persistLayout();

      return id;
    },
    adoptGridTile: (tileId) => {
      // GridStack emits added during addWidget(), so `tiles` already contains complete
      // geometry here. Persist both collections immediately; a queued save can be lost
      // when navigation destroys this page before its debounce expires.
      mobileOrder = [...mobileOrder, tileId];

      persistLayout();
    },
    take: (tileId, removedTile) => {
      const tileIndex = tiles.findIndex((tile) => tile.id === tileId);
      const tile = removedTile
        ?? tiles[tileIndex]
        ?? {id: tileId, x: 0, y: 0, w: 1, h: 1};
      const mobileIndex = mobileOrder.indexOf(tileId);

      tiles = tiles.filter((candidate) => candidate.id !== tileId);
      mobileOrder = mobileOrder.filter((id) => id !== tileId);

      return {tile, tileIndex, mobileIndex: mobileIndex === -1 ? mobileOrder.length : mobileIndex};
    },
    putBack: ({tile, tileIndex, mobileIndex}) => {
      tiles = [...tiles];

      tiles.splice(Math.min(tileIndex, tiles.length), 0, tile);

      mobileOrder = [...mobileOrder];

      mobileOrder.splice(Math.min(mobileIndex, mobileOrder.length), 0, tile.id);
    },
    dropUnavailableTiles: () => {
      const nextTiles = tiles.filter((tile) => {
        const parsed = parseWidgetTileId(tile.id);
        const status = parsed === null ? undefined : getPluginLoadState(parsed.pluginName);

        return parsed !== null && (status === undefined || hasTile(status));
      });
      const tileIds = new Set(nextTiles.map((tile) => tile.id));
      const nextMobileOrder = mobileOrder.filter((id) => tileIds.has(id));
      const tilesChanged = nextTiles.length !== tiles.length;
      const orderChanged = nextMobileOrder.length !== mobileOrder.length;

      for (const tile of tiles) {
        const parsed = parseWidgetTileId(tile.id);

        if (parsed === null || !tileIds.has(tile.id)) {
          removeTileController(tile.id, {clearStorage: true});

          if (parsed !== null) {
            clearInstanceStorage(
              parsed.pluginName,
              `${parsed.pluginName}:${parsed.counter}`,
            );
          }
        }
      }

      if (!tilesChanged && !orderChanged) {
        return false;
      }

      tiles = nextTiles;
      mobileOrder = nextMobileOrder;

      return true;
    },
    persistNow: persistLayout,
    flush: () => {
      // Leaving the page must not lose a change that is still inside its debounce.
      if (pendingPersist !== null && getPluginLoadListOutcome() === 'ok') {
        persistLayout(pendingPersist);
      }
    },
  };
}
