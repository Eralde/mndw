// @vitest-environment happy-dom
import {type MockInstance, afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {attachScrollbar} from './attach-scrollbar.js';
import {isScrollbarActive} from './scrollbar-core.js';

// The shared scheduler asks for one frame per batch and collapses marks while a frame is pending, so the tests hold
// the frames and run them by hand.
const frames: FrameRequestCallback[] = [];
let requestFrame: MockInstance<typeof requestAnimationFrame>;

const runFrames = (): void => {
  for (const frame of frames.splice(0)) {
    frame(0);
  }
};

beforeEach(() => {
  requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.push(callback);

    return frames.length;
  });
});

afterEach(() => {
  runFrames();
  vi.restoreAllMocks();

  document.body.innerHTML = '';
});

const layer = (host: HTMLElement): HTMLElement | null | undefined => host.shadowRoot?.querySelector('.layer');

describe('attachScrollbar', () => {
  it('returns a detach function that also carries the handle methods', () => {
    const host = document.createElement('div');

    document.body.append(host);

    const attached = attachScrollbar(host, {overscroll: 'contain'});

    expect(isScrollbarActive(host)).toBe(true);
    expect(host.style.overscrollBehavior).toBe('contain');

    attached.setOverscroll('none');

    expect(host.style.overscrollBehavior).toBe('none');

    attached();

    expect(isScrollbarActive(host)).toBe(false);
    expect(layer(host)?.hidden).toBe(true);
    expect(host.style.overscrollBehavior).toBe('');
  });

  it('refresh asks for a frame to measure again', () => {
    const host = document.createElement('div');

    document.body.append(host);

    const attached = attachScrollbar(host);

    // The frame the attach asked for; until it runs, a mark joins it instead of asking for another.
    runFrames();
    requestFrame.mockClear();

    attached.refresh();

    expect(requestFrame).toHaveBeenCalledTimes(1);

    runFrames();
    requestFrame.mockClear();
    attached();
    attached.refresh();

    expect(requestFrame).not.toHaveBeenCalled();
  });

  it('detach on the handle is the same as calling it', () => {
    const host = document.createElement('div');
    const attached = attachScrollbar(host);

    attached.detach();

    expect(isScrollbarActive(host)).toBe(false);
  });

  it('returns an inert handle for an element that cannot be attached', () => {
    const host = document.createElement('div');

    host.attachShadow({mode: 'closed'});

    const attached = attachScrollbar(host, {overscroll: 'contain'});

    attached.setOverscroll('none');
    attached.refresh();
    attached();

    expect(requestFrame).not.toHaveBeenCalled();
    expect(isScrollbarActive(host)).toBe(false);
    expect(host.style.overscrollBehavior).toBe('');
  });
});
