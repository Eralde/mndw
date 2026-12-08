import {describe, expect, it} from 'vitest';
import {
  type AxisMetrics,
  draggedPosition,
  isAxisVisible,
  scrollOffsetFor,
  scrollPosition,
  stickyInsets,
  thumbGeometry,
  trackPressPosition,
} from './scrollbar-geometry.js';

const metrics = (overrides: Partial<AxisMetrics> = {}): AxisMetrics => {
  return {client: 100, scrollSize: 400, position: 0, track: 100, minThumb: 24, ...overrides};
};

describe('thumbGeometry', () => {
  it('sizes the thumb by the visible share and places it by the scroll share', () => {
    expect(thumbGeometry(metrics({position: 150}))).toEqual({max: 300, length: 25, travel: 75, offset: 37.5});
  });

  it('keeps the thumb at least the minimum size, and never longer than the track', () => {
    expect(thumbGeometry(metrics({client: 10, scrollSize: 10_000})).length).toBe(24);
    expect(thumbGeometry(metrics({client: 10, scrollSize: 10_000, track: 12})).length).toBe(12);
  });

  it('treats overflow within the 1 px tolerance as no scroll range to travel', () => {
    expect(thumbGeometry(metrics({scrollSize: 101, position: 1})).offset).toBe(0);
    expect(thumbGeometry(metrics({scrollSize: 102, position: 2})).offset).toBeGreaterThan(0);
  });

  it('clamps the thumb during overscroll at both ends', () => {
    expect(thumbGeometry(metrics({position: -40})).offset).toBe(0);
    expect(thumbGeometry(metrics({position: 340})).offset).toBe(75);
  });

  it('stays finite for empty content and a zero-length track', () => {
    for (const geometry of [thumbGeometry(metrics({scrollSize: 0})), thumbGeometry(metrics({track: 0}))]) {
      expect(Object.values(geometry).every(Number.isFinite)).toBe(true);
    }
  });
});

describe('RTL positions', () => {
  it('measures the distance from the start edge whatever the sign of scrollLeft', () => {
    expect(scrollPosition(-120)).toBe(120);
    expect(scrollPosition(120)).toBe(120);
  });

  it('writes the signed scroll offset back', () => {
    expect(scrollOffsetFor(120, false)).toBe(120);
    expect(scrollOffsetFor(120, true)).toBe(-120);
  });

  it('feeds the thumb the same offset for the same distance in both directions', () => {
    const ltr = thumbGeometry(metrics({position: scrollPosition(90)}));
    const rtl = thumbGeometry(metrics({position: scrollPosition(-90)}));

    expect(rtl).toEqual(ltr);
  });
});

describe('isAxisVisible', () => {
  it.each([
    ['auto', 100, 400, true],
    ['auto', 100, 100, false],
    ['auto', 100, 101, false],
    ['scroll', 100, 100, true],
    ['hidden', 100, 400, false],
    ['visible', 100, 400, false],
    ['clip', 100, 400, false],
    ['auto', 0, 400, false],
  ])('overflow %s, client %d, scroll size %d -> %s', (overflow, client, scrollSize, expected) => {
    expect(isAxisVisible(overflow, client, scrollSize)).toBe(expected);
  });
});

describe('pointer mapping', () => {
  const geometry = thumbGeometry(metrics());

  it('maps a thumb drag to the scroll range and clamps at both ends', () => {
    expect(draggedPosition(geometry, 0, 75)).toBe(300);
    expect(draggedPosition(geometry, 0, 1000)).toBe(300);
    expect(draggedPosition(geometry, 200, -1000)).toBe(0);
    expect(draggedPosition(geometry, 100, 25)).toBe(200);
  });

  it('keeps the position when the thumb has no travel', () => {
    expect(draggedPosition(thumbGeometry(metrics({scrollSize: 100})), 7, 50)).toBe(7);
  });

  it('centers the thumb on a track press and clamps to the track', () => {
    expect(trackPressPosition(geometry, 75)).toBe(250);
    expect(trackPressPosition(geometry, 0)).toBe(0);
    expect(trackPressPosition(geometry, 500)).toBe(300);
  });
});

describe('stickyInsets', () => {
  it('needs no inset where the engine pins from the content box, whatever the padding', () => {
    expect(stickyInsets(16, 1)).toEqual({inset: 0, translate: -16});
    expect(stickyInsets(40, 1)).toEqual({inset: 0, translate: -40});
  });

  it('adds the padding as the inset where the engine pins from the scrollport', () => {
    expect(stickyInsets(16, 0)).toEqual({inset: 16, translate: -16});
    expect(stickyInsets(40, 0)).toEqual({inset: 40, translate: -40});
  });

  it('mirrors the translate for the right edge of an RTL host', () => {
    expect(stickyInsets(16, 1, true)).toEqual({inset: 0, translate: 16});
  });

  it('is the identity without padding', () => {
    expect(stickyInsets(0, 0)).toEqual({inset: 0, translate: -0});
  });
});
