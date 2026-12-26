<script lang="ts">
import type {GridItemHTMLElement, GridStack as GridStackType, GridStackNode, GridStackWidget} from 'gridstack';
import {GridStack} from 'gridstack';
import 'gridstack/dist/gridstack.min.css';
import {scrollbar} from '@mndw/ui-svelte';
import {onMount} from 'svelte';
import {type PersistedGridTile, projectPersistedTile} from './grid-layout-persistence.js';
import {
  DASHBOARD_CELL_HEIGHT,
  beginResizeEdgeScroll,
  installResizeEdgeScroll,
  stopResizeEdgeScroll,
} from './resize-edge-scroll.js';

interface Props {
  onGridReady: (grid: GridStackType) => void;
  onGridDestroyed: () => void;
  onWidgetRemoved: (widgetId: string, tile?: PersistedGridTile) => void;
  onLayoutChanged: (layout: PersistedGridTile[]) => void;
  onWidgetResized: (widgetId: string, size: {w: number; h: number}) => void;
}

// @dprint-ignore
let {onGridReady, onGridDestroyed, onWidgetRemoved, onLayoutChanged, onWidgetResized}: Props = $props();

let container: HTMLElement;

// Persisted tile positions assume this base column count (see grid-layout-persistence.ts).
const BASE_COLUMN_COUNT = 12;
const RESIZE_INDICATOR_CLASS = 'mndw-grid-resize-indicator';
const RESIZE_INDICATOR_SELECTOR = `.${RESIZE_INDICATOR_CLASS}`;

function readGridSize(el: GridItemHTMLElement): {w: number; h: number} | null {
  const node = el.gridstackNode;

  if (
    node === undefined
    || !Number.isInteger(node.w)
    || !Number.isInteger(node.h)
  ) {
    return null;
  }

  return {w: node.w as number, h: node.h as number};
}

function clearResizeIndicator(el: GridItemHTMLElement): void {
  el.querySelector<HTMLElement>(RESIZE_INDICATOR_SELECTOR)?.remove();
}

function updateResizeIndicator(el: GridItemHTMLElement): void {
  const size = readGridSize(el);

  if (size === null) {
    clearResizeIndicator(el);

    return;
  }

  let indicator = el.querySelector<HTMLElement>(RESIZE_INDICATOR_SELECTOR);

  if (indicator === null) {
    indicator = document.createElement('div');
    indicator.className = RESIZE_INDICATOR_CLASS;

    indicator.setAttribute('aria-hidden', 'true');
    el.appendChild(indicator);
  }

  indicator.textContent = `${size.w} × ${size.h}`;
}

onMount(() => {
  const scroller = container.closest<HTMLElement>('.mndw-grid-scroll');

  if (scroller === null) {
    throw new Error('Dashboard grid resize scroller is missing');
  }

  const grid = GridStack.init(
    {
      column: BASE_COLUMN_COUNT,
      animate: true,
      float: false,
      cellHeight: DASHBOARD_CELL_HEIGHT,
      margin: 10,
      draggable: {
        handle: '.mndw-grid-tile__header',
        cancel: '.mndw-grid-tile__actions, .mndw-grid-tile__slot',
      },
      resizable: {handles: 'se'},
    },
    container,
  );
  const disposeResizeEdgeScroll = installResizeEdgeScroll(scroller, DASHBOARD_CELL_HEIGHT);

  // Register every listener before signalling readiness so restoration performed in
  // onGridReady can't race a change/remove event that has no handler yet.
  grid.on(
    'removed',
    (_event: Event, items: GridStackNode[]) => {
      for (const item of items) {
        if (typeof item.id === 'string') {
          onWidgetRemoved(item.id, projectPersistedTile(item) ?? undefined);
        }
      }
    },
  );

  const emitLayout = (): void => {
    const saved = grid.save(
      false,
      false,
      (node, widget) => {
        widget.x ??= node.x;
        widget.y ??= node.y;
        widget.w ??= node.w;
        widget.h ??= node.h;
      },
    );

    const layout = Array.isArray(saved)
      ? (saved as GridStackWidget[])
        .map(projectPersistedTile)
        .filter((tile): tile is PersistedGridTile => tile !== null)
      : [];

    onLayoutChanged(layout);
  };

  grid.on('added', emitLayout);
  grid.on('change', emitLayout);

  grid.on(
    'resizestart',
    (_event: Event, el: GridItemHTMLElement) => {
      beginResizeEdgeScroll(el);
      updateResizeIndicator(el);
    },
  );

  grid.on(
    'resize',
    (_event: Event, el: GridItemHTMLElement) => {
      updateResizeIndicator(el);
    },
  );

  grid.on(
    'resizestop',
    (_event: Event, el: GridItemHTMLElement) => {
      stopResizeEdgeScroll(el);
      clearResizeIndicator(el);

      const node = el.gridstackNode;

      if (
        node !== undefined
        && typeof node.id === 'string'
        && Number.isInteger(node.w)
        && Number.isInteger(node.h)
      ) {
        onWidgetResized(node.id, {w: node.w as number, h: node.h as number});
      }
    },
  );

  onGridReady(grid);

  return () => {
    disposeResizeEdgeScroll();
    grid.off('removed');
    grid.off('added');
    grid.off('change');
    grid.off('resizestart');
    grid.off('resize');
    grid.off('resizestop');
    container.querySelectorAll<HTMLElement>(RESIZE_INDICATOR_SELECTOR).forEach(
      (indicator) => {
        indicator.remove();
      },
    );
    grid.destroy(false);
    onGridDestroyed();
  };
});
</script>

<!-- GridStack's drag auto-scroll finds this element through `parentElement` and its computed `overflow-y`. -->
<div
  class="mndw-grid-scroll"
  {@attach scrollbar()}
>
  <div
    class="grid-stack"
    bind:this={container}
  >
  </div>
</div>
