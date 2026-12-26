// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {EDGE_SCROLL_ZONE, edgeScrollSpeed, findScrollParent} from './edge-scroll.js';

const dimensions = (element: HTMLElement, scrollHeight: number, clientHeight: number): void => {
  Object.defineProperties(
    element,
    {
      scrollHeight: {configurable: true, value: scrollHeight},
      clientHeight: {configurable: true, value: clientHeight},
    },
  );
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('edgeScrollSpeed', () => {
  it('does not scroll away from the edges', () => {
    expect(edgeScrollSpeed(150, 0, 300)).toBe(0);
  });

  it('speeds up toward the edge and scrolls at full speed beyond it', () => {
    const slowTop = edgeScrollSpeed(EDGE_SCROLL_ZONE - 5, 0, 300);
    const fastTop = edgeScrollSpeed(5, 0, 300);

    expect(slowTop).toBeLessThan(0);
    expect(fastTop).toBeLessThan(slowTop);
    expect(edgeScrollSpeed(-100, 0, 300)).toBe(edgeScrollSpeed(-500, 0, 300));
    expect(edgeScrollSpeed(295, 0, 300)).toBeGreaterThan(edgeScrollSpeed(250, 0, 300));
  });

  it('chooses the nearer edge in an area shorter than two zones', () => {
    expect(edgeScrollSpeed(30, 0, 80)).toBeLessThan(0);
    expect(edgeScrollSpeed(50, 0, 80)).toBeGreaterThan(0);
  });
});

describe('findScrollParent', () => {
  it('finds the nearest ancestor that can scroll vertically', () => {
    const outer = document.createElement('div');
    const emptyScroller = document.createElement('div');
    const scroller = document.createElement('div');
    const child = document.createElement('div');

    emptyScroller.style.overflowY = 'auto';
    scroller.style.overflowY = 'scroll';
    outer.style.overflowY = 'scroll';

    dimensions(emptyScroller, 200, 200);
    dimensions(scroller, 400, 200);
    dimensions(outer, 600, 200);
    outer.append(emptyScroller);
    emptyScroller.append(scroller);
    scroller.append(child);
    document.body.append(outer);

    expect(findScrollParent(child)).toBe(scroller);
    expect(findScrollParent(outer)).toBeUndefined();
    expect(findScrollParent(undefined)).toBeUndefined();
  });

  it('walks out of a shadow root through its host', () => {
    const scroller = document.createElement('div');
    const host = document.createElement('div');
    const shadow = host.attachShadow({mode: 'open'});
    const child = document.createElement('span');

    scroller.style.overflowY = 'auto';

    dimensions(scroller, 500, 200);
    shadow.append(child);
    scroller.append(host);
    document.body.append(scroller);

    expect(findScrollParent(child)).toBe(scroller);
  });
});
