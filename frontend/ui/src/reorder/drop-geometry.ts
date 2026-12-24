import type {Point, Rect} from './reorder-types.js';

export interface DropLine {
  top: number;
  left: number;
  right: number;
}

export interface DropTarget {
  parentId: string | null;
  index: number;
  line: DropLine;
}

export interface DragEntry {
  id: string;
  element: HTMLElement;
  rect: Rect;
  block: Rect;
  group?: DragGroupGeometry;
}

export interface DragGroupGeometry {
  block: Rect;
  children: DragEntry[];
  childrenLeft: number;
  childrenRight: number;
  childrenTop: number;
  gap: number;
  header: Rect;
  rtl: boolean;
}

const middle = (rect: Rect): number => (rect.top + rect.bottom) / 2;

const blockOf = (entry: DragEntry): Rect => entry.group?.block ?? entry.block;

const union = (first: Rect, second: Rect): Rect => {
  return {
    top: Math.min(first.top, second.top),
    bottom: Math.max(first.bottom, second.bottom),
    left: Math.min(first.left, second.left),
    right: Math.max(first.right, second.right),
  };
};

const rectOf = (element: Element): Rect => {
  const {top, bottom, left, right, width, height} = element.getBoundingClientRect();

  return {top, bottom, left, right, width, height};
};

const directRows = (container: Element): HTMLElement[] => {
  return [...container.children].filter((child): child is HTMLElement => {
    return child instanceof HTMLElement && child.hasAttribute('data-mndw-reorder-id');
  });
};

const relatedRects = (row: HTMLElement): Rect[] => {
  const id = row.dataset.mndwReorderId;
  const parent = row.parentElement;

  if (id === undefined || parent === null) {
    return [];
  }

  return [...parent.children].flatMap((child): Rect[] => {
    if (!(child instanceof HTMLElement) || child.dataset.mndwReorderWith !== id) {
      return [];
    }

    return [rectOf(child)];
  });
};

const readGap = (container: HTMLElement, rows: readonly DragEntry[]): number => {
  const first = rows[0];
  const second = rows[1];

  if (first !== undefined && second !== undefined) {
    return Math.max(0, blockOf(second).top - blockOf(first).bottom);
  }

  const gap = Number.parseFloat(getComputedStyle(container).rowGap);

  return Number.isFinite(gap) ? gap : 0;
};

export const reorderGap = (container: HTMLElement, entries: readonly DragEntry[]): number => {
  return readGap(container, entries);
};

const readEntry = (element: HTMLElement): DragEntry => {
  const ownRect = rectOf(element);
  const associated = relatedRects(element);
  let block = ownRect;

  for (const rect of associated) {
    block = union(block, rect);
  }

  const container = [...element.querySelectorAll<HTMLElement>('[data-mndw-reorder-container]')]
    .find((candidate) => candidate.closest('[data-mndw-reorder-id]') === element);
  const header = [...element.querySelectorAll<HTMLElement>('[data-mndw-reorder-header]')]
    .find((candidate) => candidate.closest('[data-mndw-reorder-id]') === element);

  if (container === undefined || header === undefined) {
    return {id: element.dataset.mndwReorderId ?? '', element, rect: ownRect, block};
  }

  const children = directRows(container).map(readEntry);
  const headerRect = rectOf(header);
  const containerRect = rectOf(container);

  if (container.getClientRects().length === 0) {
    return {id: element.dataset.mndwReorderId ?? '', element, rect: ownRect, block};
  }

  const direction = getComputedStyle(element).direction;

  return {
    id: element.dataset.mndwReorderId ?? '',
    element,
    rect: headerRect,
    block,
    group: {
      block,
      children,
      childrenLeft: containerRect.left,
      childrenRight: containerRect.right,
      childrenTop: containerRect.top,
      gap: readGap(container, children),
      header: headerRect,
      rtl: direction === 'rtl',
    },
  };
};

export const readReorderEntries = (list: HTMLElement): DragEntry[] => {
  return directRows(list).map(readEntry);
};

export const findReorderEntry = (entries: readonly DragEntry[], id: string): DragEntry | undefined => {
  return entries.find((entry) => entry.id === id)
    ?? entries.flatMap((entry) => entry.group?.children ?? []).find((entry) => entry.id === id);
};

const lineAt = (entries: readonly DragEntry[], slot: number, gap: number): DropLine => {
  const before = entries[slot - 1];
  const after = entries[slot];
  const first = entries[0];

  if (first === undefined) {
    return {top: 0, left: 0, right: 0};
  }

  let top = blockOf(first).top;

  if (before !== undefined && after !== undefined) {
    top = (blockOf(before).bottom + blockOf(after).top) / 2;
  } else if (before !== undefined) {
    top = blockOf(before).bottom + gap / 2;
  }

  return {top, left: first.rect.left, right: first.rect.right};
};

const slotAt = (entries: readonly DragEntry[], y: number): number => {
  const slot = entries.findIndex((entry) => y < middle(blockOf(entry)));

  return slot === -1 ? entries.length : slot;
};

const withoutDragged = (entries: readonly DragEntry[], slot: number, draggedId: string): number => {
  const own = entries.findIndex((entry) => entry.id === draggedId);

  return own !== -1 && own < slot ? slot - 1 : slot;
};

const inContainer = (
  parentId: string | null,
  entries: readonly DragEntry[],
  slot: number,
  draggedId: string,
  gap: number,
): DropTarget => {
  const line = entries.length === 0 ? {top: 0, left: 0, right: 0} : lineAt(entries, slot, gap);

  return {parentId, index: withoutDragged(entries, slot, draggedId), line};
};

export const resolveDrop = (
  point: Point,
  entries: readonly DragEntry[],
  dragged: {id: string; isGroup: boolean},
  gap = 0,
): DropTarget | undefined => {
  if (entries.length === 0) {
    return undefined;
  }

  if (!dragged.isGroup) {
    for (const [position, entry] of entries.entries()) {
      const group = entry.group;

      if (group === undefined || point.clientY < middle(group.header) || point.clientY > group.block.bottom) {
        continue;
      }

      const inside = group.children.some((child) => child.id === dragged.id);
      const onStartSide = group.rtl ? point.clientX > group.childrenRight : point.clientX < group.childrenLeft;

      if (point.clientY <= group.header.bottom || !inside || !onStartSide) {
        const slot = slotAt(group.children, point.clientY);
        const target = inContainer(entry.id, group.children, slot, dragged.id, group.gap);

        if (slot === 0) {
          target.line = {
            top: (group.header.bottom + group.childrenTop) / 2,
            left: group.rtl ? group.header.left : group.childrenLeft,
            right: group.rtl ? group.childrenRight : group.children[0]?.rect.right ?? group.header.right,
          };
        }

        return target;
      }

      return inContainer(null, entries, position + 1, dragged.id, gap);
    }
  }

  return inContainer(null, entries, slotAt(entries, point.clientY), dragged.id, gap);
};

export const reorderPosition = (
  entries: readonly DragEntry[],
  id: string,
): {parentId: string | null; index: number} | undefined => {
  const top = entries.findIndex((entry) => entry.id === id);

  if (top !== -1) {
    return {parentId: null, index: top};
  }

  for (const entry of entries) {
    const index = entry.group?.children.findIndex((child) => child.id === id) ?? -1;

    if (index !== -1) {
      return {parentId: entry.id, index};
    }
  }

  return undefined;
};

export const reorderEntriesFor = (entries: readonly DragEntry[], parentId: string | null): readonly DragEntry[] => {
  return parentId === null ? entries : entries.find((entry) => entry.id === parentId)?.group?.children ?? [];
};

const withoutEntry = (entries: readonly DragEntry[], id: string): DragEntry[] => {
  return entries.flatMap((entry) => {
    if (entry.id === id) {
      return [];
    }

    if (entry.group === undefined) {
      return [entry];
    }

    return [{...entry, group: {...entry.group, children: withoutEntry(entry.group.children, id)}}];
  });
};

const groupStartLine = (group: DragGroupGeometry): DropLine => {
  return {
    top: (group.header.bottom + group.childrenTop) / 2,
    left: group.rtl ? group.header.left : group.childrenLeft,
    right: group.rtl ? group.childrenRight : group.children[0]?.rect.right ?? group.header.right,
  };
};

export const reorderPlaces = (entries: readonly DragEntry[], id: string, gap = 0): DropTarget[] => {
  const dragged = findReorderEntry(entries, id);

  if (dragged === undefined) {
    return [];
  }

  const remaining = withoutEntry(entries, id);
  const places: DropTarget[] = [];
  const emptyTopLine = {top: blockOf(dragged).top, left: dragged.rect.left, right: dragged.rect.right};
  const addPlace = (
    parentId: string | null,
    siblings: readonly DragEntry[],
    index: number,
    rowGap: number,
    group?: DragGroupGeometry,
  ): void => {
    const line = group !== undefined && index === 0
      ? groupStartLine(group)
      : parentId === null && siblings.length === 0
      ? emptyTopLine
      : lineAt(siblings, index, rowGap);

    places.push({
      parentId,
      index,
      line,
    });
  };

  for (const [index, entry] of remaining.entries()) {
    addPlace(null, remaining, index, gap);

    if (dragged.group === undefined && entry.group !== undefined) {
      for (let childIndex = 0; childIndex <= entry.group.children.length; childIndex += 1) {
        addPlace(entry.id, entry.group.children, childIndex, entry.group.gap, entry.group);
      }
    }
  }

  addPlace(null, remaining, remaining.length, gap);

  const from = reorderPosition(entries, id);
  const ownPlace = from === undefined
    ? undefined
    : places.find((place) => place.parentId === from.parentId && place.index === from.index);

  if (from !== undefined && ownPlace !== undefined) {
    const parentGroup = from.parentId === null
      ? undefined
      : entries.find((entry) => entry.id === from.parentId)?.group;
    const clientX = parentGroup === undefined
      ? dragged.rect.left + (dragged.rect.right - dragged.rect.left) / 2
      : parentGroup.rtl
      ? parentGroup.childrenRight - 1
      : parentGroup.childrenLeft + 1;
    const pointerPlace = resolveDrop(
      {clientX, clientY: dragged.rect.bottom},
      entries,
      {id, isGroup: dragged.group !== undefined},
      gap,
    );

    // At pickup, show the same gap under the row as a pointer drop at its lower edge.
    if (pointerPlace?.parentId === ownPlace.parentId && pointerPlace.index === ownPlace.index) {
      ownPlace.line = pointerPlace.line;
    }
  }

  return places;
};
