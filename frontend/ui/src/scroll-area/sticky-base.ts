/** The share of the scroller's padding that the engine already adds to a sticky inset: 1 (content box) or 0 (scrollport). */
export interface StickyBase {
  inline: number;
  block: number;
}

const PROBE_PADDING_PX = 16;
const PROBE_SIZE_PX = 100;
const PROBE_SCROLL_PX = 50;
const DEFAULT_BASE: StickyBase = {inline: 1, block: 1};

let cached: StickyBase | null = null;

const pinnedShare = (offset: number): number => Math.min(1, Math.max(0, Math.round(offset / PROBE_PADDING_PX)));

/**
 * Where a sticky box with inset 0 pins in a padded scroller: one padding in from the edge (share 1) where the engine
 * measures sticky insets from the content box (all three engines in the gate run), at the edge (share 0) where it
 * measures from the scrollport. Probed with a hidden throwaway scroller instead of assumed, because both readings
 * are plausible. A share, not a length: the host's padding is rarely the probe's.
 *
 * The probe pins itself in LTR horizontal-tb without smooth scrolling, so the page's `direction`, `writing-mode` and
 * `scroll-behavior` cannot make it measure an unscrolled scroller. Returns `null` while the document has no layout
 * (hidden iframe, `display: none` ancestor), so the caller does not cache a wrong answer.
 */
export const measureStickyBase = (doc: Document = document): StickyBase | null => {
  const scroller = doc.createElement('div');

  scroller.style.cssText =
    'position: fixed; inset: 0 auto auto 0; box-sizing: border-box; direction: ltr; writing-mode: horizontal-tb; '
    + `scroll-behavior: auto; inline-size: ${PROBE_SIZE_PX}px; block-size: ${PROBE_SIZE_PX}px; overflow: auto; `
    + `visibility: hidden; padding: ${PROBE_PADDING_PX}px;`;
  scroller.innerHTML = '<div style="position: sticky; inset: 0 auto auto 0; inline-size: 0; block-size: 0"></div>'
    + `<div style="inline-size: ${PROBE_SIZE_PX * 4}px; block-size: ${PROBE_SIZE_PX * 4}px"></div>`;

  (doc.body ?? doc.documentElement).append(scroller);

  scroller.scrollTop = PROBE_SCROLL_PX;
  scroller.scrollLeft = PROBE_SCROLL_PX;

  const frame = scroller.getBoundingClientRect();
  const sticky = scroller.firstElementChild?.getBoundingClientRect();

  scroller.remove();

  if (frame.width <= 0 || !sticky) {
    return null;
  }

  return {
    inline: pinnedShare(sticky.left - frame.left),
    block: pinnedShare(sticky.top - frame.top),
  };
};

/** The engine's sticky base, measured once per page the first time a bar needs it. */
export const stickyBase = (): StickyBase => {
  cached ??= measureStickyBase();

  return cached ?? DEFAULT_BASE;
};

/** Test hook: forget the cached probe result. */
export const resetStickyBase = (): void => {
  cached = null;
};
