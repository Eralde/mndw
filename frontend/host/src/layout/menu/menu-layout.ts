import {z} from 'zod';

/**
 * Wire limits of the stored menu. The daemon enforces the same numbers; they are meant to be pinned to
 * `contracts/mgmt/fixtures/menu-limits.json` once that file exists.
 */
export const MENU_LIMITS = {
  maxGroups: 32,
  /** Items and separators at every level together; groups are counted by `maxGroups`. */
  maxEntries: 128,
  maxIdLength: 128,
  maxTitleLength: 40,
  maxIconRefLength: 40,
  maxIcons: 16,
  maxIconBytes: 8192,
  maxIconNameLength: 64,
  maxBodyBytes: 32 * 1024,
} as const;

export const MENU_DEFAULT_SEPARATOR_ID = 's-default';

/** The fixed Settings row: pinned below the list, never stored in the layout and never part of `available`. */
export const MENU_SETTINGS_ID = 'host:settings';

export const MENU_UPLOAD_ICON_PREFIX = 'upload:';

export interface MenuItemRef {
  kind: 'item';
  /** `host:dashboard`, `host:packages` or `plugin:<manifest name>`. */
  id: string;
}

export interface MenuSeparator {
  kind: 'separator';
  /** `s-default` for the default one, else `s-` and 8 random base36 characters. */
  id: string;
}

export interface MenuGroup {
  kind: 'group';
  /** `g-` and 8 random base36 characters; never shown. */
  id: string;
  title: string;
  /** A curated icon name, or `upload:<12 hex>`; unknown or absent means no icon. */
  icon?: string;
  items: MenuGroupEntry[];
}

export type MenuGroupEntry = MenuItemRef | MenuSeparator;

export type MenuTopEntry = MenuItemRef | MenuSeparator | MenuGroup;

/** `GET /api/mgmt/menu` answers with this, `PUT` takes it. Settings is never part of it. */
export interface MenuLayoutV1 {
  version: 1;
  items: MenuTopEntry[];
}

/** The editable value of the menu: `null` is "no stored layout", the computed default applies. */
export type MenuState = MenuLayoutV1 | null;

/** What the host can show right now: an item the sidebar could draw. `resolveMenu` carries the caller's own fields. */
export interface MenuAvailableItem {
  id: string;
  label: string;
}

const ITEM_ID_PATTERN = /^(?:host:(?:dashboard|packages)|plugin:[a-z0-9][a-z0-9-]*)$/;
const SEPARATOR_ID_PATTERN = /^s-[a-z0-9]{1,16}$/;
const GROUP_ID_PATTERN = /^g-[a-z0-9]{1,16}$/;
const CURATED_ICON_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const UPLOAD_ICON_PATTERN = /^upload:[0-9a-f]{12}$/;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;
// A lone surrogate, which `String.prototype.isWellFormed` refuses. JSON would carry it as an escape and the daemon would
// store U+FFFD in its place, so the title the user typed would not be the one that comes back.
const LONE_SURROGATE_PATTERN = /\p{Cs}/u;

const GENERATED_ID_LENGTH = 8;
const HOST_ITEM_ORDER = ['host:dashboard', 'host:packages'];

export const isMenuItemId = (id: string): boolean => {
  return id.length <= MENU_LIMITS.maxIdLength && ITEM_ID_PATTERN.test(id);
};

const isSeparatorId = (id: string): boolean => SEPARATOR_ID_PATTERN.test(id);

const isGroupId = (id: string): boolean => GROUP_ID_PATTERN.test(id);

export const isMenuIconRef = (icon: string): boolean => {
  if (UPLOAD_ICON_PATTERN.test(icon)) {
    return true;
  }

  return icon.length <= MENU_LIMITS.maxIconRefLength && CURATED_ICON_PATTERN.test(icon);
};

/** `g-xxxxxxxx` or `s-xxxxxxxx`; the caller makes sure the id is not used yet. */
export const newMenuId = (kind: 'group' | 'separator', random: () => number = Math.random): string => {
  let suffix = '';

  while (suffix.length < GENERATED_ID_LENGTH) {
    suffix += Math.floor(random() * 36).toString(36);
  }

  return `${kind === 'group' ? 'g' : 's'}-${suffix}`;
};

export type GroupTitleProblem = 'empty' | 'too-long' | 'control-characters' | 'malformed';

export type GroupTitleCheck =
  | {ok: true; title: string}
  | {ok: false; problem: GroupTitleProblem};

/** The rules for a group title: well-formed, trimmed, 1 to 40 Unicode code points, no control characters. */
export const checkGroupTitle = (raw: string): GroupTitleCheck => {
  if (LONE_SURROGATE_PATTERN.test(raw)) {
    return {ok: false, problem: 'malformed'};
  }

  if (CONTROL_CHARACTER_PATTERN.test(raw.trim())) {
    return {ok: false, problem: 'control-characters'};
  }

  const title = raw.trim();

  if (title.length === 0) {
    return {ok: false, problem: 'empty'};
  }

  if ([...title].length > MENU_LIMITS.maxTitleLength) {
    return {ok: false, problem: 'too-long'};
  }

  return {ok: true, title};
};

const itemSchema = z.strictObject({
  kind: z.literal('item'),
  id: z.string().refine(isMenuItemId, 'not a menu item id'),
});

const separatorSchema = z.strictObject({
  kind: z.literal('separator'),
  id: z.string().refine(isSeparatorId, 'not a separator id'),
});

const groupSchema = z.strictObject({
  kind: z.literal('group'),
  id: z.string().refine(isGroupId, 'not a group id'),
  title: z.string().refine(
    (title) => {
      const check = checkGroupTitle(title);

      return check.ok && check.title === title;
    },
    'not a valid group title',
  ),
  icon: z.string()
    .refine(isMenuIconRef, 'not an icon reference')
    .optional(),
  items: z.array(z.discriminatedUnion('kind', [itemSchema, separatorSchema])),
});

/** The stored layout as the daemon sends it: strict shapes, ids, limits and unique ids. */
export const menuLayoutSchema: z.ZodType<MenuLayoutV1> = z.strictObject({
  version: z.literal(1),
  items: z.array(z.discriminatedUnion('kind', [itemSchema, separatorSchema, groupSchema])),
}).superRefine((layout, context) => {
  const ids = new Set<string>();
  let groups = 0;
  let entries = 0;

  const see = (id: string): void => {
    if (ids.has(id)) {
      context.addIssue({code: 'custom', message: `duplicate id ${id}`});
    }

    ids.add(id);
  };

  for (const entry of layout.items) {
    see(entry.id);

    if (entry.kind !== 'group') {
      entries += 1;

      continue;
    }

    groups += 1;

    for (const child of entry.items) {
      see(child.id);

      entries += 1;
    }
  }

  if (groups > MENU_LIMITS.maxGroups) {
    context.addIssue({code: 'custom', message: `more than ${MENU_LIMITS.maxGroups} groups`});
  }

  if (entries > MENU_LIMITS.maxEntries) {
    context.addIssue({code: 'custom', message: `more than ${MENU_LIMITS.maxEntries} entries`});
  }
});

function sameEntries(a: readonly MenuTopEntry[], b: readonly MenuTopEntry[]): boolean {
  return a.length === b.length && a.every((left, index) => {
    const right = b[index];

    if (left.kind !== right.kind || left.id !== right.id) {
      return false;
    }

    return left.kind !== 'group' || right.kind !== 'group'
      || (left.title === right.title && left.icon === right.icon && sameEntries(left.items, right.items));
  });
}

/** Equality by value; an absent icon equals an undefined one. Used to find edits that change nothing. */
export const layoutsEqual = (a: MenuState, b: MenuState): boolean => {
  if (a === null || b === null) {
    return a === b;
  }

  return sameEntries(a.items, b.items);
};

const compareAvailable = (a: MenuAvailableItem, b: MenuAvailableItem): number => {
  return a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
};

const countStored = (layout: MenuLayoutV1): {groups: number; entries: number} => {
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

/**
 * Makes a layout that the daemon accepts: drops what the stored format cannot hold (bad ids, duplicates, entries
 * over the limits; a group that cannot be kept hands its children up in its place), and trims titles.
 */
export const normalizeMenuLayout = (layout: MenuLayoutV1): MenuLayoutV1 => {
  const seen = new Set<string>();
  let groups = 0;
  let entries = 0;

  const take = (id: string, valid: boolean): boolean => {
    if (!valid || seen.has(id) || entries >= MENU_LIMITS.maxEntries) {
      return false;
    }

    seen.add(id);

    entries += 1;

    return true;
  };

  const normalizeLeaf = (entry: MenuGroupEntry): MenuGroupEntry[] => {
    if (entry.kind === 'item') {
      return take(entry.id, isMenuItemId(entry.id)) ? [{kind: 'item', id: entry.id}] : [];
    }

    // An entry of an unknown kind is dropped, not turned into a separator.
    if (entry.kind === 'separator') {
      return take(entry.id, isSeparatorId(entry.id)) ? [{kind: 'separator', id: entry.id}] : [];
    }

    return [];
  };

  const items = layout.items.flatMap((entry): MenuTopEntry[] => {
    if (entry.kind !== 'group') {
      return normalizeLeaf(entry);
    }

    const title = checkGroupTitle(entry.title);

    // A group that cannot be kept, for whatever reason, hands its items and separators up in its place.
    if (
      !title.ok
      || !isGroupId(entry.id)
      || seen.has(entry.id)
      || groups >= MENU_LIMITS.maxGroups
    ) {
      return entry.items.flatMap(normalizeLeaf);
    }

    seen.add(entry.id);

    groups += 1;

    const group: MenuGroup = {
      kind: 'group',
      id: entry.id,
      title: title.title,
      items: entry.items.flatMap(normalizeLeaf),
    };

    if (entry.icon !== undefined && isMenuIconRef(entry.icon)) {
      group.icon = entry.icon;
    }

    return [group];
  });

  return {version: 1, items};
};

/**
 * Dashboard, Entware, one separator, then the plugins by label. It is what the sidebar drew before the menu was
 * editable; with no plugins the separator is last and so is not drawn.
 */
export const defaultMenuLayout = (available: readonly MenuAvailableItem[]): MenuLayoutV1 => {
  const ids = new Set(available.map(({id}) => id));
  const hostItems = HOST_ITEM_ORDER.filter((id) => ids.has(id));
  const plugins = available
    .filter(({id}) => !HOST_ITEM_ORDER.includes(id))
    .sort(compareAvailable)
    .filter(({id}) => isMenuItemId(id));
  const items: MenuTopEntry[] = [
    ...hostItems.map((id): MenuItemRef => ({kind: 'item', id})),
    {kind: 'separator', id: MENU_DEFAULT_SEPARATOR_ID},
    ...plugins.map(({id}): MenuItemRef => ({kind: 'item', id})),
  ];

  return normalizeMenuLayout({version: 1, items});
};

const layoutIds = (layout: MenuLayoutV1): Set<string> => {
  const ids = new Set<string>();

  for (const entry of layout.items) {
    ids.add(entry.id);

    if (entry.kind === 'group') {
      entry.items.forEach((child) => ids.add(child.id));
    }
  }

  return ids;
};

/**
 * Appends the available items that the layout does not mention to the end of the top level, in label order. An item
 * whose id or the entry limit does not allow storing stays out; `resolveMenu` still draws it.
 */
export const reconcileMenuLayout = (
  layout: MenuLayoutV1,
  available: readonly MenuAvailableItem[],
): MenuLayoutV1 => {
  const known = layoutIds(layout);
  const room = MENU_LIMITS.maxEntries - countStored(layout).entries;
  const added = available
    .filter(({id}) => !known.has(id) && isMenuItemId(id))
    .sort(compareAvailable)
    .slice(0, Math.max(0, room));

  if (added.length === 0) {
    return layout;
  }

  return {
    version: 1,
    items: [...layout.items, ...added.map(({id}): MenuItemRef => ({kind: 'item', id}))],
  };
};

/** Drops the entries of plugins that are no longer installed. Call it only after the plugin list loaded. */
export const pruneDeleted = (layout: MenuLayoutV1, installedIds: ReadonlySet<string>): MenuLayoutV1 => {
  const gone = (entry: MenuTopEntry): boolean => {
    return entry.kind === 'item' && entry.id.startsWith('plugin:') && !installedIds.has(entry.id);
  };

  if (!layout.items.some((entry) => gone(entry) || (entry.kind === 'group' && entry.items.some(gone)))) {
    return layout;
  }

  return {
    version: 1,
    items: layout.items
      .filter((entry) => !gone(entry))
      .map((entry) => entry.kind === 'group' ? {...entry, items: entry.items.filter((child) => !gone(child))} : entry),
  };
};

/** Clears one icon reference from every group; the groups keep their place, title and items. */
export const dropIconRef = (layout: MenuLayoutV1, icon: string): MenuLayoutV1 => {
  if (!layout.items.some((entry) => entry.kind === 'group' && entry.icon === icon)) {
    return layout;
  }

  return {
    version: 1,
    items: layout.items.map((entry) => {
      if (entry.kind !== 'group' || entry.icon !== icon) {
        return entry;
      }

      const {icon: _dropped, ...rest} = entry;

      return rest;
    }),
  };
};

// ---------------------------------------------------------------------------------------------------------------
// Edit operations. Each returns a new layout, or the same object when the edit changes nothing.
// "Visible" entries are those the editor lists: everything except the items in `unavailable`, which are stepped
// over. Pass `hiddenIds(layout, available)` so the moves hide exactly the rows `resolveMenu` leaves out.
// ---------------------------------------------------------------------------------------------------------------

const NO_ITEMS: ReadonlySet<string> = new Set();

/**
 * The item entries of the layout that the editor does not list: the ones whose id is not in `available`. A plugin
 * that is disabled, not approved, deleted but not pruned yet, or not loaded yet all fall under this. It is the same
 * rule `resolveMenu` applies, so the move operations and the editor agree on which rows exist.
 */
export const hiddenIds = (layout: MenuLayoutV1, available: readonly MenuAvailableItem[]): ReadonlySet<string> => {
  const listed = new Set(available.map(({id}) => id));
  const hidden = new Set<string>();
  const check = (entry: MenuTopEntry): void => {
    if (entry.kind === 'item' && !listed.has(entry.id)) {
      hidden.add(entry.id);
    }
  };

  for (const entry of layout.items) {
    check(entry);

    if (entry.kind === 'group') {
      entry.items.forEach(check);
    }
  }

  return hidden;
};

const isVisible = (entry: MenuTopEntry, unavailable: ReadonlySet<string>): boolean => {
  return entry.kind !== 'item' || !unavailable.has(entry.id);
};

interface Found {
  parentId: string | null;
  index: number;
  entry: MenuTopEntry;
}

const find = (layout: MenuLayoutV1, id: string): Found | undefined => {
  for (const [index, entry] of layout.items.entries()) {
    if (entry.id === id) {
      return {parentId: null, index, entry};
    }

    if (entry.kind === 'group') {
      const childIndex = entry.items.findIndex((child) => child.id === id);
      const child = entry.items[childIndex];

      if (child !== undefined) {
        return {parentId: entry.id, index: childIndex, entry: child};
      }
    }
  }

  return undefined;
};

const containerOf = (layout: MenuLayoutV1, parentId: string | null): readonly MenuTopEntry[] => {
  if (parentId === null) {
    return layout.items;
  }

  const group = layout.items.find((entry) => entry.id === parentId);

  return group?.kind === 'group' ? group.items : [];
};

export interface MenuPosition {
  /** `null` for the top level, else the id of the group. */
  parentId: string | null;
  /** Among the visible entries of the container, from 0. */
  index: number;
  /** Visible entries in the container. */
  count: number;
}

/** Where a row is, counted over the rows the editor lists. For announcements, focus and the move rules. */
export const locateEntry = (
  layout: MenuLayoutV1,
  id: string,
  unavailable: ReadonlySet<string> = NO_ITEMS,
): MenuPosition | undefined => {
  const found = find(layout, id);

  if (found === undefined || !isVisible(found.entry, unavailable)) {
    return undefined;
  }

  const container = containerOf(layout, found.parentId);
  const visible = container.filter((entry) => isVisible(entry, unavailable));

  return {
    parentId: found.parentId,
    index: visible.findIndex((entry) => entry.id === id),
    count: visible.length,
  };
};

const replaceContainer = (
  layout: MenuLayoutV1,
  parentId: string | null,
  update: (entries: MenuTopEntry[]) => MenuTopEntry[],
): MenuLayoutV1 => {
  if (parentId === null) {
    return {version: 1, items: update([...layout.items])};
  }

  return {
    version: 1,
    items: layout.items.map((entry) => {
      return entry.kind === 'group' && entry.id === parentId
        ? {...entry, items: update([...entry.items]) as MenuGroupEntry[]}
        : entry;
    }),
  };
};

/** Real list position for "the row ends up at visible index `index`" in a list that no longer holds the row. */
const insertionPoint = (entries: readonly MenuTopEntry[], index: number, unavailable: ReadonlySet<string>): number => {
  let seen = 0;

  for (const [position, entry] of entries.entries()) {
    if (!isVisible(entry, unavailable)) {
      continue;
    }

    if (seen === index) {
      return position;
    }

    seen += 1;
  }

  return entries.length;
};

const relocate = (
  layout: MenuLayoutV1,
  id: string,
  parentId: string | null,
  index: number,
  unavailable: ReadonlySet<string>,
): MenuLayoutV1 => {
  const found = find(layout, id);

  if (found === undefined) {
    return layout;
  }

  if (parentId !== null) {
    const target = layout.items.find((entry) => entry.id === parentId);

    // Groups hold items and separators only, and a group cannot go into itself.
    if (found.entry.kind === 'group' || target?.kind !== 'group') {
      return layout;
    }
  }

  const removed = replaceContainer(
    layout,
    found.parentId,
    (entries) => {
      entries.splice(found.index, 1);

      return entries;
    },
  );
  const next = replaceContainer(
    removed,
    parentId,
    (entries) => {
      entries.splice(insertionPoint(entries, index, unavailable), 0, found.entry);

      return entries;
    },
  );

  return layoutsEqual(next, layout) ? layout : next;
};

/** One step up among the visible rows; the first row of a group leaves the group, above it. */
export const moveUp = (
  layout: MenuLayoutV1,
  id: string,
  unavailable: ReadonlySet<string> = NO_ITEMS,
): MenuLayoutV1 => {
  const position = locateEntry(layout, id, unavailable);

  if (position === undefined) {
    return layout;
  }

  if (position.index > 0) {
    return relocate(layout, id, position.parentId, position.index - 1, unavailable);
  }

  const group = position.parentId === null ? undefined : locateEntry(layout, position.parentId, unavailable);

  return group === undefined ? layout : relocate(layout, id, null, group.index, unavailable);
};

/** One step down among the visible rows; the last row of a group leaves the group, below it. */
export const moveDown = (
  layout: MenuLayoutV1,
  id: string,
  unavailable: ReadonlySet<string> = NO_ITEMS,
): MenuLayoutV1 => {
  const position = locateEntry(layout, id, unavailable);

  if (position === undefined) {
    return layout;
  }

  if (position.index < position.count - 1) {
    return relocate(layout, id, position.parentId, position.index + 1, unavailable);
  }

  const group = position.parentId === null ? undefined : locateEntry(layout, position.parentId, unavailable);

  return group === undefined ? layout : relocate(layout, id, null, group.index + 1, unavailable);
};

/** Sends a row to the end of the top level (`null`) or of a group. */
export const moveTo = (
  layout: MenuLayoutV1,
  id: string,
  parentId: string | null,
  unavailable: ReadonlySet<string> = NO_ITEMS,
): MenuLayoutV1 => {
  return relocate(layout, id, parentId, Number.POSITIVE_INFINITY, unavailable);
};

/**
 * Drag and drop: the row ends up at visible position `index` of the container (`index` is counted in the container
 * without the row, so a drop line "before row N" is N, or N-1 when the row came from above it in the same list).
 */
export const moveToIndex = (
  layout: MenuLayoutV1,
  id: string,
  parentId: string | null,
  index: number,
  unavailable: ReadonlySet<string> = NO_ITEMS,
): MenuLayoutV1 => {
  return relocate(layout, id, parentId, Math.max(0, index), unavailable);
};

export interface GroupInput {
  title: string;
  icon?: string | undefined;
}

const groupOf = (layout: MenuLayoutV1, id: string): MenuGroup | undefined => {
  const entry = layout.items.find((candidate) => candidate.id === id);

  return entry?.kind === 'group' ? entry : undefined;
};

/** Adds an empty group at the end of the top level. Refused (unchanged) for a bad title, a used id or a full menu. */
export const addGroup = (layout: MenuLayoutV1, id: string, input: GroupInput): MenuLayoutV1 => {
  const title = checkGroupTitle(input.title);

  if (
    !title.ok
    || !isGroupId(id)
    || layoutIds(layout).has(id)
    || countStored(layout).groups >= MENU_LIMITS.maxGroups
  ) {
    return layout;
  }

  const group: MenuGroup = {kind: 'group', id, title: title.title, items: []};

  if (input.icon !== undefined && isMenuIconRef(input.icon)) {
    group.icon = input.icon;
  }

  return {version: 1, items: [...layout.items, group]};
};

/** Renames a group and sets its icon; an absent icon means none. */
export const updateGroup = (layout: MenuLayoutV1, id: string, input: GroupInput): MenuLayoutV1 => {
  const current = groupOf(layout, id);
  const title = checkGroupTitle(input.title);

  if (current === undefined || !title.ok) {
    return layout;
  }

  const next: MenuGroup = {kind: 'group', id, title: title.title, items: current.items};

  if (input.icon !== undefined && isMenuIconRef(input.icon)) {
    next.icon = input.icon;
  }

  const result: MenuLayoutV1 = {
    version: 1,
    items: layout.items.map((entry) => entry.id === id ? next : entry),
  };

  return layoutsEqual(result, layout) ? layout : result;
};

/** The items and separators of the group take its place on the top level, in order. */
export const deleteGroup = (layout: MenuLayoutV1, id: string): MenuLayoutV1 => {
  if (groupOf(layout, id) === undefined) {
    return layout;
  }

  return {
    version: 1,
    items: layout.items.flatMap((entry): MenuTopEntry[] => {
      if (entry.id !== id) {
        return [entry];
      }

      return entry.kind === 'group' ? entry.items : [entry];
    }),
  };
};

/** Adds a separator at the end of the top level. Refused (unchanged) for a bad or used id or a full menu. */
export const addSeparator = (layout: MenuLayoutV1, id: string): MenuLayoutV1 => {
  if (
    !isSeparatorId(id)
    || layoutIds(layout).has(id)
    || countStored(layout).entries >= MENU_LIMITS.maxEntries
  ) {
    return layout;
  }

  return {version: 1, items: [...layout.items, {kind: 'separator', id}]};
};

/** Deletes a separator. Items cannot be deleted (plugins come and go on their own) and groups have `deleteGroup`. */
export const deleteRow = (layout: MenuLayoutV1, id: string): MenuLayoutV1 => {
  const found = find(layout, id);

  if (found?.entry.kind !== 'separator') {
    return layout;
  }

  return replaceContainer(layout, found.parentId, (entries) => entries.filter((entry) => entry.id !== id));
};

// ---------------------------------------------------------------------------------------------------------------
// The view model of the sidebar and the editor.
// ---------------------------------------------------------------------------------------------------------------

export type ResolvedIcon =
  | {kind: 'none'}
  | {kind: 'curated'; name: string}
  | {kind: 'upload'; id: string};

export interface ResolvedItem<T extends MenuAvailableItem> {
  kind: 'item';
  id: string;
  item: T;
  /** False when the layout cannot hold the item (id too long, menu full): drawn, but not written. */
  stored: boolean;
}

export interface ResolvedSeparator {
  kind: 'separator';
  id: string;
  /** Whether the sidebar draws it: only between two drawn rows of its container, never two in a row. */
  drawn: boolean;
}

export interface ResolvedGroup<T extends MenuAvailableItem> {
  kind: 'group';
  id: string;
  title: string;
  icon: ResolvedIcon;
  items: ResolvedGroupEntry<T>[];
  /** Whether the sidebar draws it: it holds at least one available item. The editor lists it either way. */
  drawn: boolean;
}

export type ResolvedGroupEntry<T extends MenuAvailableItem> = ResolvedItem<T> | ResolvedSeparator;

export type ResolvedEntry<T extends MenuAvailableItem> = ResolvedGroupEntry<T> | ResolvedGroup<T>;

const resolveIcon = (icon: string | undefined, knownIcons: ReadonlySet<string>): ResolvedIcon => {
  if (icon === undefined || !knownIcons.has(icon)) {
    return {kind: 'none'};
  }

  return icon.startsWith(MENU_UPLOAD_ICON_PREFIX)
    ? {kind: 'upload', id: icon.slice(MENU_UPLOAD_ICON_PREFIX.length)}
    : {kind: 'curated', name: icon};
};

/** Marks which separators of one container the sidebar draws. `rows` are in order and hold drawn rows only. */
const markSeparators = <T extends MenuAvailableItem>(
  rows: ResolvedEntry<T>[],
  isDrawnRow: (row: ResolvedEntry<T>) => boolean,
): void => {
  const content = rows.map((row) => row.kind !== 'separator' && isDrawnRow(row));
  let previousWasContent = false;

  for (const [index, row] of rows.entries()) {
    if (row.kind !== 'separator') {
      // A row the sidebar does not draw (an empty group) neither separates nor is separated.
      previousWasContent = previousWasContent || content[index] === true;

      continue;
    }

    row.drawn = previousWasContent && content.slice(index + 1).some(Boolean);
    previousWasContent = false;
  }
};

/**
 * Joins the stored layout with what is available now. Unavailable items are left out (their entries stay in the
 * layout); available items the layout lacks come last on the top level, flagged `stored: false` when the layout
 * could not hold them. Unknown icon references resolve to "no icon". `knownIcons` holds full icon references as the
 * layout stores them (`wifi`, `upload:0123456789ab`), not bare upload ids.
 */
export const resolveMenu = <T extends MenuAvailableItem>(
  layout: MenuLayoutV1,
  available: readonly T[],
  knownIcons: ReadonlySet<string>,
): ResolvedEntry<T>[] => {
  const byId = new Map(available.map((item) => [item.id, item]));
  const reconciled = reconcileMenuLayout(layout, available);
  const placed = layoutIds(reconciled);
  const unplaced = available.filter(({id}) => id !== MENU_SETTINGS_ID && !placed.has(id)).sort(compareAvailable);
  const resolveLeaf = (entry: MenuGroupEntry): ResolvedGroupEntry<T>[] => {
    if (entry.kind === 'separator') {
      return [{kind: 'separator', id: entry.id, drawn: false}];
    }

    const item = byId.get(entry.id);

    return item === undefined ? [] : [{kind: 'item', id: entry.id, item, stored: true}];
  };
  const rows = reconciled.items.flatMap((entry): ResolvedEntry<T>[] => {
    if (entry.kind !== 'group') {
      return resolveLeaf(entry);
    }

    const items: ResolvedGroupEntry<T>[] = entry.items.flatMap(resolveLeaf);

    markSeparators<T>(items, () => true);

    return [{
      kind: 'group',
      id: entry.id,
      title: entry.title,
      icon: resolveIcon(entry.icon, knownIcons),
      items,
      drawn: items.some((row) => row.kind === 'item'),
    }];
  });

  rows.push(...unplaced.map((item): ResolvedItem<T> => ({kind: 'item', id: item.id, item, stored: false})));

  markSeparators<T>(rows, (row) => row.kind !== 'group' || row.drawn);

  return rows;
};
