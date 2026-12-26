// @vitest-environment happy-dom
import {GridStack} from 'gridstack';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  DASHBOARD_CELL_HEIGHT,
  beginResizeEdgeScroll,
  getResizeEdgeScrollSpeed,
  installResizeEdgeScroll,
  stopResizeEdgeScroll,
} from './resize-edge-scroll.js';

interface ResizeFixture {
  scroller: HTMLElement;
  item: HTMLElement;
  handle: HTMLElement;
  getScrollTop: () => number;
}

interface ScrollFixtureOptions {
  clientHeight?: number;
  scrollHeight?: number;
  scrollQuantum?: number;
}

const GRIDSTACK_REVISION = '12.6.0';
const disposers: Array<() => void> = [];
const frames = new Map<number, FrameRequestCallback>();
let nextFrameId = 1;

function createResizeFixture(options: ScrollFixtureOptions = {}): ResizeFixture {
  const clientHeight = options.clientHeight ?? 200;
  const baseScrollHeight = options.scrollHeight ?? 600;
  const scrollQuantum = options.scrollQuantum ?? 0;
  const scroller = document.createElement('div');
  const item = document.createElement('div');
  const handle = document.createElement('div');
  let scrollTop = 0;

  scroller.className = 'mndw-grid-scroll';
  scroller.style.paddingBottom = '10px';
  scroller.style.scrollBehavior = 'smooth';
  item.className = 'grid-stack-item';
  handle.className = 'ui-resizable-handle';

  item.append(handle);
  scroller.append(item);
  document.body.append(scroller);

  Object.defineProperty(scroller, 'clientHeight', {configurable: true, get: () => clientHeight});
  Object.defineProperty(
    scroller,
    'scrollHeight',
    {
      configurable: true,
      get: () => {
        const currentPaddingBottom = Number.parseFloat(scroller.style.paddingBottom) || 0;

        return baseScrollHeight + currentPaddingBottom - 10;
      },
    },
  );
  Object.defineProperty(
    scroller,
    'scrollTop',
    {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        const bounded = Math.max(0, Math.min(value, scroller.scrollHeight - clientHeight));

        scrollTop = scrollQuantum > 0 ? Math.round(bounded / scrollQuantum) * scrollQuantum : bounded;
      },
    },
  );

  scroller.getBoundingClientRect = (): DOMRect => new DOMRect(0, 100, 400, clientHeight);

  return {scroller, item, handle, getScrollTop: () => scrollTop};
}

function register(fixture: ResizeFixture): () => void {
  const dispose = installResizeEdgeScroll(fixture.scroller);

  disposers.push(dispose);

  return dispose;
}

function getScrollBy(scroller: HTMLElement): HTMLElement['scrollBy'] {
  return Reflect.get(scroller, 'scrollBy');
}

function beginResize(fixture: ResizeFixture, pointerY = 295): void {
  document.dispatchEvent(new MouseEvent('mousemove', {bubbles: true, clientX: 120, clientY: pointerY}));
  fixture.handle.dispatchEvent(
    new MouseEvent('mousedown', {bubbles: true, button: 0, clientX: 120, clientY: pointerY}),
  );
  beginResizeEdgeScroll(fixture.item);
}

function runNextFrame(timestamp: number): void {
  const next = frames.entries().next().value;

  if (next === undefined) {
    throw new Error('No animation frame is scheduled');
  }

  frames.delete(next[0]);
  next[1](timestamp);
}

describe('resize-edge-scroll', () => {
  beforeEach(() => {
    frames.clear();

    nextFrameId = 1;

    vi.stubGlobal(
      'requestAnimationFrame',
      (callback: FrameRequestCallback): number => {
        const frameId = nextFrameId;

        nextFrameId += 1;

        frames.set(frameId, callback);

        return frameId;
      },
    );
    vi.stubGlobal(
      'cancelAnimationFrame',
      (frameId: number): void => {
        frames.delete(frameId);
      },
    );
  });

  afterEach(() => {
    for (const dispose of disposers.splice(0).reverse()) {
      dispose();
    }

    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('pins the wrapper to GridStack 12.6.0 and restores scroller scrolling after cleanup', () => {
    const fixture = createResizeFixture();
    const nativeScrollBy = vi.fn();

    fixture.scroller.scrollBy = nativeScrollBy as unknown as HTMLElement['scrollBy'];

    expect((GridStack as unknown as {GDRev?: string}).GDRev).toBe(GRIDSTACK_REVISION);
    expect(DASHBOARD_CELL_HEIGHT).toBe(60);

    const dispose = register(fixture);

    expect(getScrollBy(fixture.scroller)).not.toBe(nativeScrollBy);

    dispose();

    expect(getScrollBy(fixture.scroller)).toBe(nativeScrollBy);
  });

  it('leaves GridStack scrolling available and warns once for an unverified revision', () => {
    const fixture = createResizeFixture();
    const nativeScrollBy = vi.fn();
    const descriptor = Object.getOwnPropertyDescriptor(GridStack, 'GDRev');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

    fixture.scroller.scrollBy = nativeScrollBy as unknown as HTMLElement['scrollBy'];

    Object.defineProperty(GridStack, 'GDRev', {configurable: true, value: '12.6.1'});

    try {
      const firstDispose = installResizeEdgeScroll(fixture.scroller);
      const secondDispose = installResizeEdgeScroll(fixture.scroller);

      expect(getScrollBy(fixture.scroller)).toBe(nativeScrollBy);
      expect(warning).toHaveBeenCalledOnce();
      firstDispose();
      secondDispose();
    } finally {
      if (descriptor === undefined) {
        Reflect.deleteProperty(GridStack, 'GDRev');
      } else {
        Object.defineProperty(GridStack, 'GDRev', descriptor);
      }
    }
  });

  it('uses a signed speed curve that grows towards either edge', () => {
    const topNear = getResizeEdgeScrollSpeed(55, 200);
    const topFar = getResizeEdgeScrollSpeed(5, 200);
    const bottomFar = getResizeEdgeScrollSpeed(145, 200);
    const bottomNear = getResizeEdgeScrollSpeed(195, 200);

    expect(getResizeEdgeScrollSpeed(100, 200)).toBe(0);
    expect(topNear).toBeLessThan(0);
    expect(topFar).toBeLessThan(topNear);
    expect(bottomFar).toBeGreaterThan(0);
    expect(bottomNear).toBeGreaterThan(bottomFar);
  });

  it('carries fractional scroll and clamps a delayed frame to 50 ms', () => {
    const fixture = createResizeFixture({scrollQuantum: 1});

    register(fixture);
    beginResize(fixture, 240.1);

    runNextFrame(16.67);

    const firstScrollTop = fixture.getScrollTop();

    runNextFrame(1000);

    expect(firstScrollTop).toBe(1);
    expect(fixture.getScrollTop()).toBe(3);
  });

  it('delegates scrollBy outside resize and suppresses it only during resize', () => {
    const fixture = createResizeFixture();
    const nativeScrollBy = vi.fn();

    fixture.scroller.scrollBy = nativeScrollBy as unknown as HTMLElement['scrollBy'];

    register(fixture);
    fixture.scroller.scrollBy({top: 10});

    expect(nativeScrollBy).toHaveBeenCalledOnce();

    beginResize(fixture, 200);
    fixture.scroller.scrollBy({top: 10});

    expect(nativeScrollBy).toHaveBeenCalledOnce();

    runNextFrame(16.67);
    stopResizeEdgeScroll(fixture.item);
    fixture.scroller.scrollBy({top: 10});

    expect(nativeScrollBy).toHaveBeenCalledTimes(2);
  });

  it('stops scheduled scrolling when resize ends', () => {
    const fixture = createResizeFixture();

    register(fixture);
    beginResize(fixture);
    runNextFrame(16.67);

    const stoppedAt = fixture.getScrollTop();

    stopResizeEdgeScroll(fixture.item);

    expect(frames.size).toBe(0);
    expect(fixture.scroller.style.scrollBehavior).toBe('smooth');
    expect(fixture.scroller.style.paddingBottom).toBe('10px');

    document.dispatchEvent(new MouseEvent('mousemove', {clientX: 120, clientY: 295}));

    expect(fixture.getScrollTop()).toBe(stoppedAt);
    expect(frames.size).toBe(0);
  });

  it('stops scheduled scrolling and removes temporary room on dispose', () => {
    const fixture = createResizeFixture();
    const dispose = register(fixture);

    beginResize(fixture);
    runNextFrame(16.67);
    dispose();

    expect(frames.size).toBe(0);
    expect(fixture.scroller.style.scrollBehavior).toBe('smooth');
    expect(fixture.scroller.style.paddingBottom).toBe('10px');
  });

  it('removes temporary room when a handle press ends without starting a resize', () => {
    const fixture = createResizeFixture({scrollHeight: 180});

    register(fixture);
    fixture.handle.dispatchEvent(new MouseEvent('mousedown', {bubbles: true, button: 0}));

    expect(Number.parseFloat(fixture.scroller.style.paddingBottom)).toBeGreaterThan(10);

    document.dispatchEvent(new MouseEvent('mouseup', {bubbles: true}));

    expect(fixture.scroller.style.paddingBottom).toBe('10px');
    expect(frames.size).toBe(0);
  });

  it('stops when the active tile disconnects', () => {
    const fixture = createResizeFixture();

    register(fixture);
    beginResize(fixture);
    fixture.item.remove();

    runNextFrame(16.67);

    expect(frames.size).toBe(0);
    expect(fixture.scroller.style.scrollBehavior).toBe('smooth');
    expect(fixture.scroller.style.paddingBottom).toBe('10px');
  });

  it('cancels on blur or a hidden tab and resumes after the next pointer move', () => {
    const fixture = createResizeFixture();

    register(fixture);
    beginResize(fixture);
    window.dispatchEvent(new Event('blur'));

    expect(frames.size).toBe(0);

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    document.dispatchEvent(new Event('visibilitychange'));

    expect(frames.size).toBe(0);

    const stoppedAt = fixture.getScrollTop();

    hidden.mockReturnValue(false);
    document.dispatchEvent(new MouseEvent('mousemove', {clientX: 120, clientY: 295}));

    expect(frames.size).toBe(1);

    runNextFrame(16.67);

    expect(fixture.getScrollTop()).toBeGreaterThan(stoppedAt);
  });

  it('replaces disconnected resize state when another tile starts resizing', () => {
    const fixture = createResizeFixture();

    register(fixture);
    beginResize(fixture, 200);

    expect(frames.size).toBe(0);

    fixture.item.remove();

    const nextItem = document.createElement('div');
    const nextHandle = document.createElement('div');

    nextItem.className = 'grid-stack-item';
    nextHandle.className = 'ui-resizable-handle';

    nextItem.append(nextHandle);
    fixture.scroller.append(nextItem);

    beginResize({...fixture, item: nextItem, handle: nextHandle});
    runNextFrame(16.67);

    expect(fixture.getScrollTop()).toBeGreaterThan(0);
  });

  it('shares one wrapper across registrations and restores it after the last disposer', () => {
    const fixture = createResizeFixture();
    const nativeScrollBy = vi.fn();

    fixture.scroller.scrollBy = nativeScrollBy as unknown as HTMLElement['scrollBy'];

    const disposeFirst = register(fixture);
    const wrappedScrollBy = getScrollBy(fixture.scroller);
    const disposeSecond = register(fixture);

    expect(getScrollBy(fixture.scroller)).toBe(wrappedScrollBy);

    disposeFirst();

    expect(getScrollBy(fixture.scroller)).toBe(wrappedScrollBy);

    disposeSecond();

    expect(getScrollBy(fixture.scroller)).toBe(nativeScrollBy);
  });
});
