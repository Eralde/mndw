import type {GridItemHTMLElement, GridStack} from 'gridstack';
import {notifyWidgetTileResized} from './tile-controller.js';

export interface FitRowsInput {
  itemPx: number;
  mountPx: number;
  contentPx: number;
  cellPx: number;
  minH?: number;
}

export function fitRows({itemPx, mountPx, contentPx, cellPx, minH}: FitRowsInput): number {
  const chromePx = itemPx - mountPx;

  return Math.max(minH ?? 1, Math.ceil((chromePx + contentPx - 0.5) / cellPx));
}

interface FitHeightController {
  id: string;
  handle: object;
  mount: HTMLElement;
  fitHeightHandler?: () => void;
}

interface TileFitHandlerOptions {
  controller: FitHeightController;
  grid: Pick<GridStack, 'getCellHeight' | 'update'>;
  item: GridItemHTMLElement;
  isControllerCurrent: () => boolean;
}

function restoreInlineProperty(
  style: CSSStyleDeclaration,
  property: 'height' | 'display',
  value: string,
  priority: string,
): void {
  if (value === '') {
    style.removeProperty(property);

    return;
  }

  style.setProperty(property, value, priority);
}

function measureTile(item: GridItemHTMLElement, mount: HTMLElement): {
  itemPx: number;
  mountPx: number;
  contentPx: number;
} {
  const itemPx = item.getBoundingClientRect().height;
  const mountPx = mount.getBoundingClientRect().height;
  const height = mount.style.getPropertyValue('height');
  const heightPriority = mount.style.getPropertyPriority('height');
  const display = mount.style.getPropertyValue('display');
  const displayPriority = mount.style.getPropertyPriority('display');
  let contentPx = 0;

  try {
    mount.style.setProperty('height', 'auto');
    mount.style.setProperty('display', 'flow-root');

    contentPx = mount.getBoundingClientRect().height;
  } finally {
    restoreInlineProperty(mount.style, 'height', height, heightPriority);
    restoreInlineProperty(mount.style, 'display', display, displayPriority);
  }

  return {itemPx, mountPx, contentPx};
}

export function createTileFitHandler({controller, grid, item, isControllerCurrent}: TileFitHandlerOptions): () => void {
  let framePending = false;

  function fitHeight(): void {
    if (framePending) {
      return;
    }

    framePending = true;

    const requestedHandle = controller.handle;
    const requestedMount = controller.mount;

    requestAnimationFrame(() => {
      try {
        if (
          controller.fitHeightHandler !== fitHeight
          || !isControllerCurrent()
          || controller.handle !== requestedHandle
          || controller.mount !== requestedMount
          || !item.isConnected
          || !requestedMount.isConnected
          || item.classList.contains('ui-draggable-dragging')
          || item.classList.contains('ui-resizable-resizing')
          || item.clientHeight === 0
        ) {
          return;
        }

        const node = item.gridstackNode;

        if (
          node === undefined
          || typeof node.w !== 'number'
          || !Number.isInteger(node.w)
          || typeof node.h !== 'number'
          || !Number.isInteger(node.h)
        ) {
          return;
        }

        const {itemPx, mountPx, contentPx} = measureTile(item, requestedMount);

        const rows = fitRows({
          itemPx,
          mountPx,
          contentPx,
          cellPx: grid.getCellHeight(true),
          minH: node.minH,
        });

        if (rows === node.h) {
          return;
        }

        const width = node.w;

        grid.update(item, {h: rows});
        notifyWidgetTileResized(controller.id, {w: width, h: rows});
      } finally {
        framePending = false;
      }
    });
  }

  return fitHeight;
}
