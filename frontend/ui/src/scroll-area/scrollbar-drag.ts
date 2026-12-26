import {
  type ScrollbarAxis,
  type ThumbGeometry,
  draggedPosition,
  scrollOffsetFor,
  scrollPosition,
  trackPressPosition,
} from './scrollbar-geometry.js';

/** What the pointer handlers need from one bar instance. */
export interface ScrollbarPointerTarget {
  host: HTMLElement;
  layer: HTMLElement;
  bar: Record<ScrollbarAxis, HTMLElement>;
  track: Record<ScrollbarAxis, HTMLElement>;
  thumb: Record<ScrollbarAxis, HTMLElement>;
  /** The geometry written by the last frame; the handlers never measure a thumb themselves. */
  geometry: (axis: ScrollbarAxis) => ThumbGeometry;
  rtl: () => boolean;
}

interface Drag {
  axis: ScrollbarAxis;
  pointerId: number;
  origin: number;
  position: number;
}

const pointerAlong = (axis: ScrollbarAxis, event: PointerEvent): number => {
  return axis === 'y' ? event.clientY : event.clientX;
};

const scrollTo = (target: ScrollbarPointerTarget, axis: ScrollbarAxis, position: number): void => {
  if (axis === 'y') {
    target.host.scrollTop = position;
  } else {
    target.host.scrollLeft = scrollOffsetFor(position, target.rtl());
  }
};

const currentPosition = (target: ScrollbarPointerTarget, axis: ScrollbarAxis): number => {
  return axis === 'y' ? target.host.scrollTop : scrollPosition(target.host.scrollLeft);
};

/**
 * Thumb drag (every pointer type, through pointer capture) and track press (mouse only: a touch or pen press on the
 * track would fight the page's own scrolling). Scrolling goes through the host's native `scrollTop` and
 * `scrollLeft`; the scheduler redraws the thumb from the resulting `scroll` event in the same frame.
 */
export const wireScrollbarPointer = (target: ScrollbarPointerTarget, signal: AbortSignal): void => {
  let drag: Drag | null = null;

  const end = (event: PointerEvent): void => {
    if (drag?.pointerId !== event.pointerId) {
      return;
    }

    drag = null;
    delete target.layer.dataset.dragging;
  };

  for (const axis of ['y', 'x'] as const) {
    const thumb = target.thumb[axis];

    thumb.addEventListener(
      'pointerdown',
      (event) => {
        if (event.button !== 0) {
          return;
        }

        thumb.setPointerCapture(event.pointerId);
        event.preventDefault();

        drag = {
          axis,
          pointerId: event.pointerId,
          origin: pointerAlong(axis, event),
          position: currentPosition(target, axis),
        };
        target.layer.dataset.dragging = axis;
      },
      {signal},
    );
    thumb.addEventListener(
      'pointermove',
      (event) => {
        if (drag?.pointerId !== event.pointerId || drag.axis !== axis) {
          return;
        }

        // The horizontal thumb of an RTL host moves against the pointer's x direction.
        const flip = axis === 'x' && target.rtl() ? -1 : 1;
        const delta = (pointerAlong(axis, event) - drag.origin) * flip;

        scrollTo(target, axis, draggedPosition(target.geometry(axis), drag.position, delta));
      },
      {signal},
    );
    thumb.addEventListener('pointerup', end, {signal});
    thumb.addEventListener('pointercancel', end, {signal});
    thumb.addEventListener('lostpointercapture', end, {signal});

    target.bar[axis].addEventListener(
      'pointerdown',
      (event) => {
        if (event.target !== target.track[axis] || event.pointerType !== 'mouse' || event.button !== 0) {
          return;
        }

        event.preventDefault();

        const rect = target.track[axis].getBoundingClientRect();
        const along = axis === 'y'
          ? event.clientY - rect.top
          : target.rtl()
          ? rect.right - event.clientX
          : event.clientX - rect.left;

        scrollTo(target, axis, trackPressPosition(target.geometry(axis), along));
      },
      {signal},
    );
  }
};
