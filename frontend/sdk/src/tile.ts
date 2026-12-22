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
