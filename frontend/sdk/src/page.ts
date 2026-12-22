import type {TileAction, TileActionEvent} from './tile.js';

/** One header button the host draws for a page; the same shape as a tile action. */
export type PageAction = TileAction;
/** What a page action's handler receives. */
export type PageActionEvent = TileActionEvent;
/** Where a page header slot sits: at the right edge (as on a tile), or right after the title. */
export type PageHeaderPlacement = 'end' | 'after-title';

/** The host frame around a page plugin. */
export interface PluginPage {
  /** False when the manifest says `"frame": false`: the host draws no visible title row. */
  readonly frame: boolean;
  /**
   * Sets the page title in the frame and in the browser tab. An empty title restores the manifest label. The sidebar
   * keeps the label. Calls after the context ends do nothing.
   */
  setTitle(title: string): void;
  /**
   * Draws buttons at the right edge of the header, in this order. Buttons that don't fit go into a "⋯" menu, the
   * last ones first. A later call replaces the set; `[]` removes them. Throws for malformed actions, when
   * `useHeaderSlot('end')` was called first, or when the page has no frame. Calls after the context ends do nothing.
   */
  setActions(actions: readonly PageAction[]): void;
  /**
   * Returns a header slot: `'end'` (the default) at the right edge, as on a tile; `'after-title'` right after the
   * title. Every call with the same placement in one mount returns the same element. `'end'` throws when
   * `setActions` was called first. Both throw when the page has no frame. The host detaches the slots when the
   * context ends and leaves their content in place; calls after that return a detached element.
   */
  useHeaderSlot(placement?: PageHeaderPlacement): HTMLElement;
}
