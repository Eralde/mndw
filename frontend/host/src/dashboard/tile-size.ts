import {type TileGridSize, type TileLayout, type TileSize, classifyTileSize} from '@mndw/sdk-internal';

export interface TileSizeSource {
  /** The last published size. */
  getSize(): TileSize;
  /** Calls the listener with each later change; returns the unsubscribe. */
  subscribe(listener: (size: TileSize) => void): () => void;
  /**
   * Measures the container now and publishes the result when it differs from the last size. The next frame measures
   * once more, even when the container is back at the size the observer reported last.
   */
  refresh(): void;
  /** Applies the renderer's layout and the grid size (null: none), then measures once. */
  update(patch: {layout?: TileLayout; grid?: TileGridSize | null}): void;
  /** Stops observing. The source keeps its last size. */
  destroy(): void;
}

function rootFontPx(): number {
  const px = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);

  return Number.isFinite(px) && px > 0 ? px : 16;
}

function sameSize(a: TileSize, b: TileSize): boolean {
  return a.layout === b.layout
    && a.width === b.width
    && a.height === b.height
    && a.widthClass === b.widthClass
    && a.heightClass === b.heightClass
    && a.grid?.w === b.grid?.w
    && a.grid?.h === b.grid?.h;
}

/**
 * Follows the plugin container's size for one tile. The container is owned by the tile controller and outlives each
 * plugin context, so contexts read this source instead of observing the element themselves. A 0×0 reading (a detached
 * or hidden container) keeps the last width and height.
 */
export function createTileSizeSource(options: {mount: HTMLElement; layout: TileLayout}): TileSizeSource {
  const {mount} = options;
  const listeners = new Set<(size: TileSize) => void>();
  let layout = options.layout;
  let grid: TileGridSize | null = null;
  // Until the container has a real measurement the size is 0×0.
  let width = 0;
  let height = 0;
  let size: TileSize;
  let destroyed = false;

  const build = (): TileSize => {
    const measuredHeight = layout === 'mobile' ? null : height;

    return Object.freeze({
      layout,
      width: Math.round(width),
      height: measuredHeight === null ? null : Math.round(measuredHeight),
      ...classifyTileSize({width, height: measuredHeight}, rootFontPx()),
      grid: layout === 'mobile' || grid === null ? null : Object.freeze({w: grid.w, h: grid.h}),
    });
  };
  const publish = (): void => {
    const next = build();

    if (sameSize(next, size)) {
      return;
    }

    size = next;
    mount.dataset.mndwTileLayout = next.layout;
    mount.dataset.mndwTileWidth = next.widthClass;
    mount.dataset.mndwTileHeight = next.heightClass;

    for (const listener of [...listeners]) {
      listener(next);
    }
  };
  const measure = (): void => {
    const rect = mount.getBoundingClientRect();

    if (rect.width !== 0 || rect.height !== 0) {
      width = rect.width;
      height = rect.height;
    }

    publish();
  };

  size = build();
  mount.dataset.mndwTileLayout = size.layout;
  mount.dataset.mndwTileWidth = size.widthClass;
  mount.dataset.mndwTileHeight = size.heightClass;

  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure);
  // The observer reports only a change from the size it reported last. A measurement made in between (the mobile
  // layout's own height, say) is kept when the container returns to that size within one frame. A fresh observation
  // reports the current size in the next frame whatever it was before.
  const refresh = (): void => {
    measure();

    if (observer === undefined || destroyed) {
      return;
    }

    observer.unobserve(mount);
    observer.observe(mount);
  };

  observer?.observe(mount);
  measure();

  return {
    getSize: (): TileSize => size,
    subscribe: (listener): () => void => {
      listeners.add(listener);

      return (): void => {
        listeners.delete(listener);
      };
    },
    refresh,
    update: (patch): void => {
      layout = patch.layout ?? layout;
      grid = patch.grid === undefined ? grid : patch.grid;

      refresh();
    },
    destroy: (): void => {
      destroyed = true;

      observer?.disconnect();
      listeners.clear();
    },
  };
}
