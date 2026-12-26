import type {CSSResult} from 'lit';
import {
  type ScrollbarHandle,
  type ScrollbarOverscroll,
  activateScrollbar,
  ensureScrollbarParts,
} from './scrollbar-core.js';
import {scrollbarCoreStyles, scrollbarElementStyles} from './scrollbar-styles.js';

export const MNDW_SCROLL_AREA_TAG = 'mndw-scroll-area';

const OVERSCROLL_VALUES: readonly ScrollbarOverscroll[] = ['auto', 'contain', 'none'];

/**
 * A scrolling box with the shared drawn scrollbar: the element itself scrolls, so wheel, keyboard, touch, `scroll`
 * events and `scrollTop` are native, and only the bar is drawn (see `attachScrollbar` for the same bar on an element
 * you already own).
 *
 * - **Axes:** `axis="y"` (default) scrolls vertically, `axis="both"` on both axes. These are only the element's default
 *   `overflow`; the page's CSS wins, and the bars follow the computed `overflow-x` and `overflow-y`.
 * - **Size:** give the element a height (`height`, or `max-height` for a box that grows to a limit).
 * - **Layout:** the element is always `display: block`. Its bar layer is an in-flow sticky box, so a `flex` or `grid`
 *   layout on the element itself would shift its children; put the layout on one plain child.
 * - **Hiding:** page CSS cannot hide it: the inner `display: block !important` wins over the page's declarations,
 *   important ones included. Use the `hidden` attribute or do not render it. A page `display: flex` or `grid` would
 *   bring back the layer's gap, which is why the block display is forced.
 * - **Gutter:** to reserve the bar's width in your own padding, add the `--mndw-scrollbar-gutter` variable (with a `0px`
 *   fallback) to it; it is `0rem` (zero) where the native bar is used.
 * - **Keyboard:** add `tabindex="0"`, an accessible name and `role="region"` when it is a landmark of its own: Safari
 *   does not focus scrollers.
 * - `overscroll="auto|contain|none"` sets the element's `overscroll-behavior` (`contain` stops a wheel at the end
 *   from scrolling the page behind it). `auto` leaves it to your CSS.
 * - Parts: `scrollbar`, `track` and `thumb`, once per axis (`data-axis`). The old `viewport` part is gone: the host
 *   is the viewport.
 */
export class MndwScrollArea extends HTMLElement {
  public static readonly styles: CSSResult[] = [scrollbarCoreStyles, scrollbarElementStyles];
  public static readonly observedAttributes: string[] = ['overscroll'];

  private handle: ScrollbarHandle | null = null;

  constructor() {
    super();
    ensureScrollbarParts(this, MndwScrollArea.styles);
  }

  /** The scrolling box. Kept for callers of the previous element, where the viewport was an inner part. */
  public get viewportElement(): HTMLElement {
    return this;
  }

  public get overscroll(): ScrollbarOverscroll {
    const value = this.getAttribute('overscroll');

    return OVERSCROLL_VALUES.find((candidate) => candidate === value) ?? 'auto';
  }

  public set overscroll(value: ScrollbarOverscroll) {
    this.setAttribute('overscroll', value);
  }

  /** Re-measures on the next frame, for content that changed without a resize. */
  public refresh(): void {
    this.handle?.refresh();
  }

  public connectedCallback(): void {
    this.handle = activateScrollbar(this, {overscroll: this.overscroll});
  }

  public disconnectedCallback(): void {
    this.handle?.detach();

    this.handle = null;
  }

  public attributeChangedCallback(name: string): void {
    if (name === 'overscroll') {
      this.handle?.setOverscroll(this.overscroll);
    }
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-scroll-area': MndwScrollArea;
  }
}
