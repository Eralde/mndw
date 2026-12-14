import {type CSSResult, css} from 'lit';

/**
 * The host-only sheet of {@link attachScrollbar} and `<mndw-scroll-area>`. The core adopts it when drawing starts and
 * removes it when drawing stops, so a live element that is detached gets its native bar, gutter and position back.
 *
 * The host is positioned while the bar is drawn: an absolutely positioned child then takes the scroller as its
 * containing block and is clipped with the scrolled content. Otherwise a visually hidden live region or a pinned
 * decoration would take an ancestor outside the scroller as its containing block, stay unclipped and grow that
 * ancestor's box (a dashboard tile, for example).
 *
 * The tokens are used without fallbacks (the generated `tokens.css` always declares them);
 * `--mndw-scrollbar-gutter` is the one variable the core adds, so a caller can reserve the bar's width in its own
 * padding.
 */
export const scrollbarHostStyles: CSSResult = css`
  :host {
    position: relative;
    scrollbar-width: none;
    --mndw-scrollbar-gutter: var(--mndw-scrollbar-size);
  }

  @media (hover: none) and (pointer: coarse), (forced-colors: active) {
    :host {
      scrollbar-width: auto;
      --mndw-scrollbar-gutter: 0rem;
    }
  }
`;

/**
 * The drawn bar of {@link attachScrollbar} and `<mndw-scroll-area>`, as a shadow-root sheet.
 *
 * The layer is a zero-size sticky box that rests at the content corner, inside the host padding. A static translate
 * (--_mndw-sb-tx/-ty, minus the padding) puts it on the scrollport corner, and the sticky insets (--_mndw-sb-pi/-pt)
 * hold it there while the host scrolls. Engines pin sticky boxes from the content box, so the core measures how much
 * inset is still needed (sticky-base.ts) instead of assuming it.
 */
export const scrollbarCoreStyles: CSSResult = css`
  .layer {
    --_mndw-sb-w: 0rem;
    --_mndw-sb-h: 0rem;
    --_mndw-sb-pt: 0rem;
    --_mndw-sb-pi: 0rem;
    --_mndw-sb-tx: 0rem;
    --_mndw-sb-ty: 0rem;

    position: sticky;
    inset-block-start: var(--_mndw-sb-pt);
    inset-inline-start: var(--_mndw-sb-pi);
    translate: var(--_mndw-sb-tx) var(--_mndw-sb-ty);
    z-index: 2;
    inline-size: 0;
    block-size: 0;
    overflow-anchor: none;
    pointer-events: none;
  }

  .layer[hidden] {
    display: none;
  }

  .bar,
  .corner {
    position: absolute;
    box-sizing: border-box;
    pointer-events: auto;
    touch-action: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .bar[hidden],
  .corner[hidden] {
    display: none;
  }

  .bar-y {
    inset-block-start: 0;
    inset-inline-start: calc(var(--_mndw-sb-w) - var(--mndw-scrollbar-size));
    inline-size: var(--mndw-scrollbar-size);
    block-size: var(--_mndw-sb-h);
  }

  .layer[data-x] .bar-y {
    block-size: calc(var(--_mndw-sb-h) - var(--mndw-scrollbar-size));
  }

  .bar-x {
    inset-block-start: calc(var(--_mndw-sb-h) - var(--mndw-scrollbar-size));
    inset-inline-start: 0;
    block-size: var(--mndw-scrollbar-size);
    inline-size: var(--_mndw-sb-w);
  }

  .layer[data-y] .bar-x {
    inline-size: calc(var(--_mndw-sb-w) - var(--mndw-scrollbar-size));
  }

  .corner {
    inset-block-start: calc(var(--_mndw-sb-h) - var(--mndw-scrollbar-size));
    inset-inline-start: calc(var(--_mndw-sb-w) - var(--mndw-scrollbar-size));
    inline-size: var(--mndw-scrollbar-size);
    block-size: var(--mndw-scrollbar-size);
    background: var(--mndw-scrollbar-track);
  }

  .track {
    inline-size: 100%;
    block-size: 100%;
    border-radius: var(--mndw-scrollbar-radius);
    background: var(--mndw-scrollbar-track);
  }

  .thumb {
    box-sizing: border-box;
    border: var(--mndw-focus-w) solid var(--mndw-scrollbar-track);
    border-radius: var(--mndw-scrollbar-radius);
    background: var(--mndw-scrollbar-thumb);
    will-change: transform;
    transition: scale 120ms;
  }

  .bar-y .thumb {
    inline-size: 100%;
    block-size: 0;
    scale: 0.7 1;
  }

  .bar-x .thumb {
    block-size: 100%;
    inline-size: 0;
    scale: 1 0.7;
  }

  .thumb:hover,
  .layer[data-dragging] .thumb {
    scale: 1;
    background: var(--mndw-scrollbar-thumb-hover);
  }

  .probe {
    position: absolute;
    visibility: hidden;
    pointer-events: none;
    inline-size: var(--mndw-scrollbar-size);
    block-size: var(--mndw-scrollbar-thumb-min-size);
  }

  @media (hover: none) and (pointer: coarse), (forced-colors: active) {
    .layer {
      display: none;
    }
  }

  @media print {
    .layer {
      display: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .thumb {
      transition: none;
    }
  }
`;

/**
 * Extra rules of the element entry. `display: block !important` in a `:host` rule beats the page's normal declarations,
 * and an important declaration in the inner context wins over the page's important ones too, so page CSS cannot hide
 * the element. `:host([hidden])` is the way to hide it (the attribute is an inner-context declaration too): the
 * alternative, a page `display: flex` or `grid`, would bring back the layer's gap or cell, so the forced block display
 * stays and that layout belongs on one plain child. `overflow` is not forced: the page's own CSS wins and decides which
 * axes are drawn. The default axis clips sideways: next to `overflow-y: auto`, a `visible` `overflow-x` computes to
 * `auto`, so wide content would scroll sideways, where the element's earlier inner viewport clipped it.
 */
export const scrollbarElementStyles: CSSResult = css`
  :host {
    box-sizing: border-box;
    display: block !important;
    overflow-x: hidden;
    overflow-y: auto;
  }

  :host([hidden]) {
    display: none !important;
  }

  :host([axis='both']) {
    overflow: auto;
  }
`;

/** The shadow tree both entries share: the bar layer and the slot for the host's own children. */
export const SCROLLBAR_LAYER_HTML = `
  <div class="layer" aria-hidden="true">
    <div class="bar bar-y" part="scrollbar" data-axis="y" hidden>
      <div class="track" part="track"><div class="thumb" part="thumb"></div></div>
    </div>
    <div class="bar bar-x" part="scrollbar" data-axis="x" hidden>
      <div class="track" part="track"><div class="thumb" part="thumb"></div></div>
    </div>
    <div class="corner" hidden></div>
    <div class="probe"></div>
  </div>
  <slot></slot>
`;
