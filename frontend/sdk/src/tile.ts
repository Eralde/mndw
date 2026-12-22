/** What a header action's handler receives. */
export interface TileActionEvent {
  /** The element to anchor a popover to: the action's button, or the tile menu button when the action is in a menu. */
  readonly anchor: HTMLElement;
}

/** One header button the host draws for the plugin. */
export interface TileAction {
  /** Unique in the set. A button keeps its element and focus across `setActions` calls with the same id. */
  readonly id: string;
  /** A `<mndw-icon>` name. An unknown name draws a fallback icon and logs one warning. */
  readonly icon: string;
  /** The accessible name and tooltip; the plugin translates it. The tile menu shows it as the item's text. */
  readonly label: string;
  /** Given: a toggle (raised look, `aria-pressed`). Not given: a plain action (ghost look). */
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  /** Runs on click, Enter or Space, or when chosen in the tile menu. A throw is logged like an `onResize` throw. */
  readonly onClick: (event: TileActionEvent) => void;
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
}

/** Checks the structure shared by the host and the SDK testing fixture. */
export function assertTileActions(actions: unknown): asserts actions is readonly TileAction[] {
  if (!Array.isArray(actions)) {
    throw new TypeError('tile.setActions() requires an array.');
  }

  const ids = new Set<string>();

  for (const action of actions) {
    if (action === null || typeof action !== 'object') {
      throw new TypeError('tile.setActions() entries must be objects.');
    }

    const candidate = action as Partial<TileAction>;

    if (typeof candidate.id !== 'string' || candidate.id.trim() === '') {
      throw new TypeError('tile.setActions() entries need a non-empty id.');
    }

    if (ids.has(candidate.id)) {
      throw new TypeError(`tile.setActions() has duplicate id "${candidate.id}".`);
    }

    ids.add(candidate.id);

    if (typeof candidate.label !== 'string' || candidate.label.trim() === '') {
      throw new TypeError(`tile.setActions() action "${candidate.id}" needs a non-empty label.`);
    }

    if (typeof candidate.onClick !== 'function') {
      throw new TypeError(`tile.setActions() action "${candidate.id}" needs an onClick function.`);
    }
  }
}
