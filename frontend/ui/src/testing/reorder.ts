import {moveReorderRowForTesting} from '../reorder/reorder.js';

export interface ReorderLayoutOptions {
  rowHeight?: number;
  gap?: number;
  indent?: number;
  width?: number;
  top?: number;
}

const setRect = (element: Element, top: number, bottom: number, left: number, right: number): DOMRect => {
  const rect = {
    top,
    bottom,
    left,
    right,
    width: right - left,
    height: bottom - top,
    // eslint-disable-next-line id-blacklist -- DOMRect field required by getBoundingClientRect
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;

  Object.defineProperty(
    element,
    'getBoundingClientRect',
    {
      configurable: true,
      value: () => rect,
    },
  );
  Object.defineProperty(
    element,
    'getClientRects',
    {
      configurable: true,
      value: () => [rect],
    },
  );

  return rect;
};

const directRows = (container: Element): HTMLElement[] => {
  return [...container.children].filter((child): child is HTMLElement => {
    return child instanceof HTMLElement && child.hasAttribute('data-mndw-reorder-id');
  });
};

const placeRow = (
  row: HTMLElement,
  top: number,
  left: number,
  rowHeight: number,
  width: number,
): number => {
  const bottom = top + rowHeight;

  setRect(row, top, bottom, left, width);

  for (const related of row.parentElement?.querySelectorAll<HTMLElement>('[data-mndw-reorder-with]') ?? []) {
    if (related.dataset.mndwReorderWith === row.dataset.mndwReorderId) {
      setRect(related, bottom, bottom + rowHeight, left, width);

      return bottom + rowHeight;
    }
  }

  return bottom;
};

export const layoutReorderList = (
  list: HTMLElement,
  options: ReorderLayoutOptions = {},
): Map<string, DOMRect> => {
  const rowHeight = options.rowHeight ?? 20;
  const gap = options.gap ?? 4;
  const indent = options.indent ?? 24;
  const width = options.width ?? 300;
  const rows = new Map<string, DOMRect>();
  let cursor = options.top ?? 0;

  list.style.rowGap = `${gap}px`;

  for (const row of directRows(list)) {
    const id = row.dataset.mndwReorderId ?? '';
    const container = [...row.querySelectorAll<HTMLElement>('[data-mndw-reorder-container]')]
      .find((candidate) => candidate.closest('[data-mndw-reorder-id]') === row);
    const header = [...row.querySelectorAll<HTMLElement>('[data-mndw-reorder-header]')]
      .find((candidate) => candidate.closest('[data-mndw-reorder-id]') === row);

    if (container === undefined || header === undefined) {
      const bottom = placeRow(row, cursor, 0, rowHeight, width);

      rows.set(id, row.getBoundingClientRect());

      cursor = bottom + gap;

      continue;
    }

    const blockTop = cursor;
    const headerBottom = cursor + rowHeight;

    setRect(header, cursor, headerBottom, 0, width);

    const childTop = headerBottom + gap;
    const children = directRows(container);
    let childBottom = childTop;

    container.style.rowGap = `${gap}px`;

    if (children.length === 0) {
      childBottom += rowHeight;
    } else {
      for (const child of children) {
        childBottom = placeRow(child, childBottom, indent, rowHeight, width);

        rows.set(child.dataset.mndwReorderId ?? '', child.getBoundingClientRect());

        childBottom += gap;
      }

      childBottom -= gap;
    }

    setRect(container, childTop, childBottom, indent, width);
    setRect(row, blockTop, childBottom, 0, width);
    rows.set(id, row.getBoundingClientRect());

    cursor = childBottom + gap;
  }

  return rows;
};

export const moveReorderRow = (
  list: HTMLElement,
  id: string,
  to: {parentId: string | null; index: number},
): Promise<void> => {
  return moveReorderRowForTesting(list, id, to);
};

export const reorderPointerEvent = (type: string, init: PointerEventInit = {}): PointerEvent => {
  return new PointerEvent(
    type,
    {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      isPrimary: true,
      pointerType: 'mouse',
      button: 0,
      buttons: type === 'pointerdown' || type === 'pointermove' ? 1 : 0,
      ...init,
    },
  );
};
