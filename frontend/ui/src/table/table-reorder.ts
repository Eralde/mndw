import type {Rect, ReorderMove, ReorderOptions, ReorderPreviewResult} from '../reorder/reorder-types.js';
import {findScrollParent} from '../reorder/edge-scroll.js';
import {stripCopyAttributes} from '../reorder/drag-layer.js';
import type {MndwTableLabels} from './table-types.js';

export interface TableReorderContext {
  table: HTMLElement;
  list: () => HTMLElement | null;
  viewport: () => HTMLElement;
  header: () => HTMLElement | null;
  stickyHeader: () => boolean;
  labels: () => MndwTableLabels;
  onMove: (move: ReorderMove) => boolean | void | Promise<boolean | void>;
}

let nextPreviewSlotId = 0;

const rectOf = (element: Element): Rect => {
  const {top, bottom, left, right, width, height} = element.getBoundingClientRect();

  return {top, bottom, left, right, width, height};
};

const copyCellWidth = (source: HTMLElement, copy: HTMLElement): void => {
  const sourceStyle = getComputedStyle(source);

  copy.style.width = sourceStyle.width;
  copy.style.minWidth = sourceStyle.minWidth;
  copy.style.maxWidth = sourceStyle.maxWidth;
  copy.style.boxSizing = sourceStyle.boxSizing;
};

const alignPinnedCells = (
  sourceRow: HTMLElement,
  sourceCells: readonly HTMLElement[],
  copyCells: readonly HTMLElement[],
  rowRect: Rect,
): void => {
  const rtl = getComputedStyle(sourceRow).direction === 'rtl';
  let cursor = rtl ? rowRect.right : rowRect.left;

  for (const [index, source] of sourceCells.entries()) {
    const copy = copyCells[index];

    if (copy === undefined) {
      continue;
    }

    const sourceRect = rectOf(source);
    const sourceWidth = sourceRect.width ?? sourceRect.right - sourceRect.left;
    const normalLeft = rtl ? cursor - sourceWidth : cursor;

    if (source.classList.contains('pinned')) {
      copy.style.position = 'static';
      copy.style.insetInlineStart = 'auto';
      copy.style.zIndex = 'auto';
      copy.style.transform = `translateX(${sourceRect.left - normalLeft}px)`;
    }

    cursor = rtl ? normalLeft : normalLeft + sourceWidth;
  }
};

const copyAssignedSlots = (table: HTMLElement, sourceRow: HTMLElement, row: HTMLTableRowElement): HTMLElement[] => {
  const shadowRoot = table.shadowRoot;

  if (shadowRoot === null) {
    return [];
  }

  const copiedNodes: HTMLElement[] = [];
  const sourceSlots = [...shadowRoot.querySelectorAll<HTMLSlotElement>('slot')];

  const sourceRowSlots = [...sourceRow.querySelectorAll<HTMLSlotElement>('slot')];
  const copySlots = [...row.querySelectorAll<HTMLSlotElement>('slot')];

  for (const [index, copySlot] of copySlots.entries()) {
    const sourceName = sourceRowSlots[index]?.getAttribute('name') ?? '';
    const sourceSlot = sourceSlots.find((slot) => slot.getAttribute('name') === sourceName);

    if (sourceSlot === undefined) {
      continue;
    }

    const assignedElements = sourceSlot.assignedElements({flatten: true}).filter((node): node is HTMLElement => {
      return node instanceof HTMLElement;
    });

    if (assignedElements.length === 0) {
      continue;
    }

    const slotName = `mndw-reorder-preview-${++nextPreviewSlotId}`;

    copySlot.setAttribute('name', slotName);

    for (const source of assignedElements) {
      const copy = source.cloneNode(true) as HTMLElement;

      for (const element of [copy, ...copy.querySelectorAll<HTMLElement>('*')]) {
        stripCopyAttributes(element);
        element.removeAttribute('data-row-key');
      }

      copy.slot = slotName;

      copy.setAttribute('aria-hidden', 'true');
      copy.setAttribute('inert', '');
      table.append(copy);
      copiedNodes.push(copy);
    }
  }

  return copiedNodes;
};

const createPreview = (table: HTMLElement, viewport: HTMLElement, sourceRow: HTMLElement): ReorderPreviewResult => {
  const sourceTable = table.shadowRoot?.querySelector<HTMLTableElement>('table[part="table"]');
  const sourceCells = [...sourceRow.children].filter((child): child is HTMLElement => {
    return child instanceof HTMLElement;
  });
  const row = sourceRow.cloneNode(true) as HTMLTableRowElement;
  const cells = [...row.children].filter((child): child is HTMLElement => {
    return child instanceof HTMLElement;
  });
  const preview = document.createElement('div');
  const copyTable = document.createElement('table');
  const body = document.createElement('tbody');
  const rowRect = rectOf(sourceRow);
  const viewportRect = rectOf(viewport);
  const horizontalOffset = viewportRect.left - rowRect.left;

  preview.style.width = getComputedStyle(viewport).width;
  preview.style.left = `${horizontalOffset}px`;
  preview.style.maxWidth = '100vw';
  preview.style.overflow = 'hidden';

  copyTable.setAttribute('part', 'table');

  copyTable.style.width = sourceTable === null || sourceTable === undefined
    ? '100%'
    : getComputedStyle(sourceTable).width;
  copyTable.style.transform = `translateX(${-horizontalOffset}px)`;

  body.append(row);
  copyTable.append(body);
  preview.append(copyTable);

  for (const [index, cell] of cells.entries()) {
    const source = sourceCells[index];

    if (source !== undefined) {
      copyCellWidth(source, cell);
    }
  }

  alignPinnedCells(sourceRow, sourceCells, cells, rowRect);

  for (const element of [row, ...row.querySelectorAll<HTMLElement>('*')]) {
    stripCopyAttributes(element);
    element.removeAttribute('data-row-key');
  }

  const copiedNodes = copyAssignedSlots(table, sourceRow, row);

  return {
    element: preview,
    remove: () => {
      for (const node of copiedNodes) {
        node.remove();
      }
    },
  };
};

const lineBounds = (context: TableReorderContext): Rect => {
  const viewport = context.viewport();
  const bounds = rectOf(viewport);
  const scroller = findScrollParent(context.list() ?? undefined);
  const clip = scroller === undefined
    ? {top: 0, bottom: window.innerHeight, left: 0, right: window.innerWidth}
    : rectOf(scroller);
  const header = context.stickyHeader() ? context.header() : null;
  const left = Math.max(bounds.left, clip.left);
  const right = Math.min(bounds.right, clip.right);
  const top = Math.max(
    bounds.top,
    clip.top,
    header === null ? bounds.top : header.getBoundingClientRect().bottom,
  );
  const bottom = Math.min(bounds.bottom, clip.bottom);

  return {
    top,
    bottom,
    left,
    right,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
};

export const createTableReorderOptions = (context: TableReorderContext): ReorderOptions => {
  return {
    onMove: context.onMove,
    labels: {
      moved: (values) => context.labels().reordered(values.label, values.pos, values.total),
    },
    preview: (row) => {
      return createPreview(context.table, context.viewport(), row);
    },
    lineBounds: () => lineBounds(context),
  };
};
