import {type ScrollbarOptions, activateScrollbar} from './scrollbar-core.js';

export type {ScrollbarOptions, ScrollbarOverscroll} from './scrollbar-core.js';

/**
 * Draws the shared scrollbar on an element you own, and returns the function that stops it.
 *
 * The element keeps scrolling natively (wheel, keyboard, touch, `scroll` events and `scrollTop` all stay the browser's);
 * only its native bar is hidden and a drawn one pinned to the scrollport. Which axes get a bar comes from the element's
 * computed `overflow-x` and `overflow-y` (`auto` or `scroll`), so the page's CSS decides.
 *
 * - **Layout:** the bar layer is an in-flow sticky box of size zero. A `display: flex` or `grid` host would give it a
 *   gap or a cell and shift its children, so keep the layout of such a host on one plain child element.
 * - **Hiding:** a page rule can hide an attached element as usual. `<mndw-scroll-area>` is the exception: its
 *   `display: block !important` wins over the page's declarations, important ones included, so page CSS cannot hide
 *   it. Use its `hidden` attribute or do not render it. A flex or grid `display` would bring back the layer's gap, so
 *   put that layout on one plain child.
 * - **Gutter:** the bar overlays the content. To reserve its width, add the `--mndw-scrollbar-gutter` variable, with a
 *   `0px` fallback, to your own padding (`calc(1rem + <variable>)` on `padding-inline-end`); it is `0rem` (zero)
 *   where the native bar is used.
 * - **Elements:** works on elements that can host a shadow root (`div`, `main`, `nav`, `section`, `aside`, ...). For a
 *   `pre`, `ul`, `table` or `textarea`, wrap it in `<mndw-scroll-area>` or use the `.mndw-scrollbar` class. It also
 *   does nothing, and returns a no-op, for an element that already has a foreign shadow root, so never attach a
 *   plugin's mount container.
 * - **Touch and forced colors:** the native bar is used, and `--mndw-scrollbar-gutter` is `0rem`. Printing hides the
 *   bar.
 * - **One attachment per element:** activating an element that is already active only updates its overscroll, and a
 *   second `attachScrollbar` call without options resets that to `auto`. Do not attach a `<mndw-scroll-area>`, which
 *   manages its own bar and `overscroll` attribute.
 * - `overscroll` sets the element's `overscroll-behavior` (`auto` leaves the page's CSS in charge).
 *
 * Detaching removes the bar and the host-only sheet (the native bar and the gutter come back) and restores
 * `overscroll-behavior`; call the returned function when you remove the element. The shadow root cannot be removed, so
 * it is reused if the element is attached again.
 */
export const attachScrollbar = (element: HTMLElement, options: ScrollbarOptions = {}): () => void => {
  const handle = activateScrollbar(element, options);

  return handle ? handle.detach : () => undefined;
};
