import type {Observable} from 'rxjs';

/** What a header action's handler receives. */
export interface TileActionEvent {
  /** The element to anchor a popover to: the action's button, or the header's ⋯ button when the action is
   * in its menu. */
  readonly anchor: HTMLElement;
}

/** One header button the host draws for the plugin. */
export interface TileAction {
  /** Unique in the set. A button keeps its element and focus across `setActions` calls with the same id. */
  readonly id: string;
  /** A `<mndw-icon>` name. Optional when the label shows. An unknown name draws a fallback icon and logs one warning. */
  readonly icon?: string;
  /**
   * The accessible name; the tooltip when the label is hidden; the plugin translates it. The header menu shows it as
   * the item's text.
   */
  readonly label: string;
  /**
   * True: the button shows the label as text, after the icon when there is one. Not given: true without an icon,
   * false with one. False without an icon throws.
   */
  readonly showLabel?: boolean;
  /** True: a destructive action, drawn in the danger color, in the menu too. Not with `pressed`. */
  readonly danger?: boolean;
  /**
   * Given: a toggle (`aria-pressed`). Not given: a plain action. In a tile header a toggle has the raised look and a
   * plain action the ghost look; in a page header every action has a border, and a pressed one an accent border.
   */
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  /** Runs on click, Enter or Space, or when chosen in the tile menu. A throw is logged like an `onResize` throw. */
  readonly onClick: (event: TileActionEvent) => void;
}

/** `'grid'`: the desktop dashboard. `'mobile'`: the one-column layout below the 720px breakpoint. */
export type TileLayout = 'grid' | 'mobile';

/** Width class of the plugin container, from {@link TILE_SIZE_BREAKPOINTS_REM}. */
export type TileWidthClass = 'narrow' | 'medium' | 'wide';

/** Height class of the plugin container, from {@link TILE_SIZE_BREAKPOINTS_REM}; `'auto'` in the mobile layout. */
export type TileHeightClass = 'short' | 'medium' | 'tall' | 'auto';

/** The tile's size in grid units, the numbers `onResize` gets. */
export interface TileGridSize {
  readonly w: number;
  readonly h: number;
}

/** The size of the plugin container the host mounted the widget into. */
export interface TileSize {
  readonly layout: TileLayout;
  /** Content-box width of the plugin container, CSS px, rounded. */
  readonly width: number;
  /**
   * Content-box height of the plugin container, CSS px, rounded; null in the mobile layout, where the tile grows
   * with its content.
   */
  readonly height: number | null;
  readonly widthClass: TileWidthClass;
  /** `'auto'` in the mobile layout. */
  readonly heightClass: TileHeightClass;
  /** Size in grid units in the desktop grid; null in the mobile layout. */
  readonly grid: TileGridSize | null;
}

/**
 * The cut-offs of the size classes, in rem so they follow the user's font size the way CSS lengths do. Each key names
 * the class that starts at its value, inclusive: width is `medium` from `width.medium` and `wide` from `width.wide`,
 * `narrow` below the first; height is `medium` from `height.medium` and `tall` from `height.tall`, `short` below the
 * first. They map one to one to `@container mndw-tile (width >= 22.5rem)`.
 */
export const TILE_SIZE_BREAKPOINTS_REM = Object.freeze({
  width: Object.freeze({medium: 22.5, wide: 37.5}),
  height: Object.freeze({medium: 12.5, tall: 25}),
});

/**
 * Picks the width and height classes for a measured size. `rootFontPx` is the root element's computed font size, the
 * unit the rem cut-offs resolve against; it matches what an `@container` query in `rem` uses. A null height is the
 * mobile layout and gives `'auto'`.
 */
export function classifyTileSize(
  measured: {readonly width: number; readonly height: number | null},
  rootFontPx = 16,
): Pick<TileSize, 'widthClass' | 'heightClass'> {
  const {width, height} = TILE_SIZE_BREAKPOINTS_REM;
  let widthClass: TileWidthClass = 'medium';
  let heightClass: TileHeightClass = 'auto';

  if (measured.width < width.medium * rootFontPx) {
    widthClass = 'narrow';
  } else if (measured.width >= width.wide * rootFontPx) {
    widthClass = 'wide';
  }

  if (measured.height !== null) {
    heightClass = 'medium';

    if (measured.height < height.medium * rootFontPx) {
      heightClass = 'short';
    } else if (measured.height >= height.tall * rootFontPx) {
      heightClass = 'tall';
    }
  }

  return {widthClass, heightClass};
}

/** The dashboard tile around a widget. */
export interface WidgetTile {
  /** Sets the tile title. An empty title restores the plugin label. Calls after the context ends do nothing. */
  setTitle(title: string): void;
  /**
   * Draws buttons in this order. A later call replaces the set; `[]` removes them. Throws for malformed actions or
   * when `useHeaderSlot` was called first. Calls after the context ends do nothing.
   */
  setActions(actions: readonly TileAction[]): void;
  /**
   * Returns the header slot. Every call in one mount returns the same element. Throws when `setActions` was called
   * first. The host detaches it when the context ends and leaves its content in place; calls after that return a
   * detached element.
   */
  useHeaderSlot(): HTMLElement;
  /**
   * Sets the tile height to its content on the next frame in the desktop grid. It does nothing in the mobile layout,
   * has no upper limit, and does nothing after the context ends.
   */
  fitHeight(): void;
  /**
   * Current size of the plugin container. It is measured before `createInstance` runs and follows changes while the
   * plugin is mounted; after the context ends it keeps the last value.
   */
  readonly size: TileSize;
  /** Emits the current size on subscribe, then on every change; completes when the plugin unmounts. */
  readonly size$: Observable<TileSize>;
}

/** Checks the structure shared by the host and the SDK testing fixture. */
export function assertTileActions(
  actions: unknown,
  api = 'tile.setActions()',
): asserts actions is readonly TileAction[] {
  if (!Array.isArray(actions)) {
    throw new TypeError(`${api} requires an array.`);
  }

  const ids = new Set<string>();

  for (const action of actions) {
    if (action === null || typeof action !== 'object') {
      throw new TypeError(`${api} entries must be objects.`);
    }

    const candidate = action as Partial<TileAction>;

    if (typeof candidate.id !== 'string' || candidate.id.trim() === '') {
      throw new TypeError(`${api} entries need a non-empty id.`);
    }

    if (ids.has(candidate.id)) {
      throw new TypeError(`${api} has duplicate id "${candidate.id}".`);
    }

    ids.add(candidate.id);

    if (typeof candidate.label !== 'string' || candidate.label.trim() === '') {
      throw new TypeError(`${api} action "${candidate.id}" needs a non-empty label.`);
    }

    if (typeof candidate.onClick !== 'function') {
      throw new TypeError(`${api} action "${candidate.id}" needs an onClick function.`);
    }

    for (const field of ['showLabel', 'danger'] as const) {
      if (candidate[field] !== undefined && typeof candidate[field] !== 'boolean') {
        throw new TypeError(`${api} action "${candidate.id}" ${field} must be a boolean.`);
      }
    }

    if (candidate.showLabel === false && candidate.icon === undefined) {
      throw new TypeError(`${api} action "${candidate.id}" needs an icon or a visible label.`);
    }

    if (candidate.danger === true && candidate.pressed !== undefined) {
      throw new TypeError(`${api} action "${candidate.id}" can't be both danger and a toggle.`);
    }
  }
}
