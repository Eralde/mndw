/** Overflow smaller than this (px) is rounding noise, not scrollable content. */
export const OVERFLOW_TOLERANCE_PX = 1;

export type ScrollbarAxis = 'x' | 'y';

export interface AxisMetrics {
  client: number;
  scrollSize: number;
  /** Distance from the scroll start. Always non-negative: pass {@link scrollPosition} for a horizontal axis. */
  position: number;
  /** Length of the track the thumb moves on. */
  track: number;
  minThumb: number;
}

export interface ThumbGeometry {
  /** The scroll range: scroll size minus client size. */
  max: number;
  length: number;
  /** The distance the thumb can move: track length minus thumb length. */
  travel: number;
  /** The thumb's distance from the start of the track. */
  offset: number;
}

export const EMPTY_THUMB: ThumbGeometry = {max: 0, length: 0, travel: 0, offset: 0};

export const clamp = (value: number, minimum: number, maximum: number): number => {
  return Math.min(maximum, Math.max(minimum, value));
};

/**
 * The scroll position as a distance from the start edge. RTL `scrollLeft` runs from 0 to a negative number (and from
 * a positive one in legacy engines), so its magnitude is the distance in both directions.
 */
export const scrollPosition = (offset: number): number => Math.abs(offset);

/** Only `auto` and `scroll` draw a bar: the caller's own overflow CSS is the single source of the axes. */
export const isDrawnOverflow = (overflow: string): boolean => overflow === 'auto' || overflow === 'scroll';

/** `overflow: scroll` keeps its track while the content fits, as a native bar does; `auto` needs real overflow. */
export const isAxisVisible = (overflow: string, client: number, scrollSize: number): boolean => {
  if (!isDrawnOverflow(overflow) || client <= 0) {
    return false;
  }

  return overflow === 'scroll' || scrollSize - client > OVERFLOW_TOLERANCE_PX;
};

export const thumbGeometry = (metrics: AxisMetrics): ThumbGeometry => {
  const max = Math.max(0, metrics.scrollSize - metrics.client);
  const natural = metrics.scrollSize > 0 ? metrics.track * metrics.client / metrics.scrollSize : metrics.track;
  const length = Math.min(metrics.track, Math.max(Math.min(metrics.minThumb, metrics.track), natural));
  const travel = Math.max(0, metrics.track - length);
  // Clamped: rubber-band overscroll reports positions outside 0..max, and the thumb must not leave the track.
  const offset = max > OVERFLOW_TOLERANCE_PX ? travel * clamp(metrics.position, 0, max) / max : 0;

  return {max, length, travel, offset};
};

/** The scroll distance a thumb drag reaches: the grab-time position plus the pointer's travel scaled to the range. */
export const draggedPosition = (
  geometry: ThumbGeometry,
  startPosition: number,
  pointerDelta: number,
): number => {
  if (geometry.travel <= 0) {
    return startPosition;
  }

  return clamp(startPosition + pointerDelta * geometry.max / geometry.travel, 0, geometry.max);
};

/** The scroll distance a track press reaches: the thumb centers on the press, clamped to the track. */
export const trackPressPosition = (geometry: ThumbGeometry, alongTrack: number): number => {
  if (geometry.travel <= 0) {
    return 0;
  }

  return clamp(alongTrack - geometry.length / 2, 0, geometry.travel) * geometry.max / geometry.travel;
};

/** The signed `scrollLeft`/`scrollTop` value for a distance from the start edge. */
export const scrollOffsetFor = (position: number, rtl: boolean): number => rtl ? -position : position;

export interface StickyInsets {
  /** The sticky inset to write: what the engine does not already add from the scroll container's padding. */
  inset: number;
  /** The translate that brings the layer from the content corner to the scrollport corner. */
  translate: number;
}

/**
 * The layer rests at the content corner (inside the scroller's padding) and a static translate moves it to the
 * scrollport corner. `share` is how much of the padding the engine already adds to a sticky inset: 1 where it pins
 * from the content box (no inset needed), 0 where it pins from the scrollport (the padding is the inset).
 */
export const stickyInsets = (padding: number, share: number, rtl = false): StickyInsets => {
  return {inset: padding * (1 - share), translate: rtl ? padding : -padding};
};
