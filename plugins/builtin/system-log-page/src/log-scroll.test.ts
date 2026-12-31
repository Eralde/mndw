import {describe, expect, it, vi} from 'vitest';
import {LogFollower, NEAR_BOTTOM_PX, isNearBottom, readScrollMetrics} from './log-scroll';

describe('log scroll metrics', () => {
  it('reads injected happy-dom metrics without relying on layout', () => {
    const viewport = document.createElement('div');
    let scrollTop = 0;
    let clientHeight = 50;
    let scrollHeight = 100;
    const scrollTo = vi.fn();

    Object.defineProperties(
      viewport,
      {
        scrollTop: {configurable: true, get: () => scrollTop},
        clientHeight: {configurable: true, get: () => clientHeight},
        scrollHeight: {configurable: true, get: () => scrollHeight},
        scrollTo: {configurable: true, value: scrollTo},
      },
    );

    expect(readScrollMetrics(viewport)).toEqual({scrollTop: 0, clientHeight: 50, scrollHeight: 100});
    expect(isNearBottom(readScrollMetrics(viewport))).toBe(false);

    scrollTop = 32;

    expect(isNearBottom(readScrollMetrics(viewport))).toBe(true);
    expect(NEAR_BOTTOM_PX).toBe(32);

    clientHeight = 50;
    scrollHeight = 200;

    expect(isNearBottom(readScrollMetrics(viewport))).toBe(false);
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe('LogFollower', () => {
  function createLog(): {
    viewport: HTMLElement;
    scrollTo: ReturnType<typeof vi.fn>;
    metrics: {scrollTop: number; scrollHeight: number};
  } {
    const viewport = document.createElement('div');
    const metrics = {scrollTop: 900, scrollHeight: 1000};
    const scrollTo = vi.fn();

    Object.defineProperties(
      viewport,
      {
        scrollTop: {configurable: true, get: () => metrics.scrollTop},
        clientHeight: {configurable: true, value: 100},
        scrollHeight: {configurable: true, get: () => metrics.scrollHeight},
        scrollTo: {configurable: true, value: scrollTo},
      },
    );

    return {viewport, scrollTo, metrics};
  }

  function mergeLines(follower: LogFollower, metrics: {scrollHeight: number}, height: number): void {
    follower.beforeMerge();

    metrics.scrollHeight += height;

    follower.follow();
  }

  it('moves to the end after lines while the reader is at the end', () => {
    const {viewport, scrollTo, metrics} = createLog();
    const follower = new LogFollower(() => viewport);

    mergeLines(follower, metrics, 40);

    expect(scrollTo).toHaveBeenCalledWith({top: 1040});
  });

  it('does not move the log while a finger is on it, and moves it when the finger lifts at the end', () => {
    const {viewport, scrollTo, metrics} = createLog();
    const follower = new LogFollower(() => viewport);

    follower.touchStart();

    mergeLines(follower, metrics, 40);
    mergeLines(follower, metrics, 40);

    expect(scrollTo).not.toHaveBeenCalled();

    metrics.scrollTop = 890;

    follower.onScroll();
    follower.touchEnd();

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({top: 1080});
  });

  it('keeps following when lines pile up under a finger that does not move', () => {
    const {viewport, scrollTo, metrics} = createLog();
    const follower = new LogFollower(() => viewport);

    follower.touchStart();

    mergeLines(follower, metrics, 40);
    mergeLines(follower, metrics, 40);
    follower.touchEnd();

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({top: 1080});
  });

  it('leaves a reader who dragged away from the end where they are when the finger lifts', () => {
    const {viewport, scrollTo, metrics} = createLog();
    const follower = new LogFollower(() => viewport);

    follower.touchStart();

    mergeLines(follower, metrics, 40);

    metrics.scrollTop = 800;

    follower.onScroll();
    follower.touchEnd();

    expect(scrollTo).not.toHaveBeenCalled();

    mergeLines(follower, metrics, 40);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('does not move the log at the lift when no line came while the finger was on it', () => {
    const {viewport, scrollTo, metrics} = createLog();
    const follower = new LogFollower(() => viewport);

    follower.touchStart();

    metrics.scrollTop = 880;

    follower.onScroll();
    follower.touchEnd();

    expect(scrollTo).not.toHaveBeenCalled();
  });
});
