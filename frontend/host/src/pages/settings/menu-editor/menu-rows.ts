import {
  type MenuAvailableItem,
  type MenuLayoutV1,
  type ResolvedEntry,
  type ResolvedGroup,
  newMenuId,
} from '../../../layout/menu/menu-layout.js';

/** Where a listed row is: its group (`null` at the top level) and its place among the rows of that container. */
export interface RowLocation<T extends MenuAvailableItem> {
  row: ResolvedEntry<T>;
  parent: ResolvedGroup<T> | null;
  /** From 0, over every row the editor lists in the container. */
  index: number;
  count: number;
}

export const locateRow = <T extends MenuAvailableItem>(
  rows: readonly ResolvedEntry<T>[],
  id: string,
): RowLocation<T> | undefined => {
  const top = rows.findIndex((row) => row.id === id);
  const topRow = rows[top];

  if (topRow !== undefined) {
    return {row: topRow, parent: null, index: top, count: rows.length};
  }

  for (const group of rows) {
    if (group.kind !== 'group') {
      continue;
    }

    const index = group.items.findIndex((child) => child.id === id);
    const child = group.items[index];

    if (child !== undefined) {
      return {row: child, parent: group, index, count: group.items.length};
    }
  }

  return undefined;
};

/** Up and Down always have a place to go inside a group: the first row leaves it upward, the last downward. */
export const canMoveUp = (location: RowLocation<MenuAvailableItem>): boolean => {
  return location.parent !== null || location.index > 0;
};

export const canMoveDown = (location: RowLocation<MenuAvailableItem>): boolean => {
  return location.parent !== null || location.index < location.count - 1;
};

/** The containers a row can be sent to: the top level and the groups, except the one it is in. */
export interface MoveTarget {
  /** `null` is the top level. */
  parentId: string | null;
  title: string | undefined;
}

export const moveTargets = <T extends MenuAvailableItem>(
  rows: readonly ResolvedEntry<T>[],
  location: RowLocation<T>,
): MoveTarget[] => {
  if (location.row.kind === 'group') {
    return [];
  }

  const targets: MoveTarget[] = rows.flatMap((row): MoveTarget[] => {
    return row.kind === 'group' && row.id !== location.parent?.id ? [{parentId: row.id, title: row.title}] : [];
  });

  return location.parent === null ? targets : [{parentId: null, title: undefined}, ...targets];
};

export const layoutIdSet = (layout: MenuLayoutV1): Set<string> => {
  const ids = new Set<string>();

  for (const entry of layout.items) {
    ids.add(entry.id);

    if (entry.kind === 'group') {
      entry.items.forEach((child) => ids.add(child.id));
    }
  }

  return ids;
};

/** A fresh `g-` or `s-` id that no entry of the layout uses. */
export const uniqueMenuId = (kind: 'group' | 'separator', layout: MenuLayoutV1): string => {
  const used = layoutIdSet(layout);
  let id = newMenuId(kind);

  while (used.has(id)) {
    id = newMenuId(kind);
  }

  return id;
};

/** What the layout holds, counted as the daemon counts it against the limits. */
export const menuCounts = (layout: MenuLayoutV1): {groups: number; entries: number} => {
  let groups = 0;
  let entries = 0;

  for (const entry of layout.items) {
    if (entry.kind === 'group') {
      groups += 1;
      entries += entry.items.length;
    } else {
      entries += 1;
    }
  }

  return {groups, entries};
};
