// @vitest-environment happy-dom
/* eslint id-blacklist: 0, max-lines-per-function: 0 -- a test file's describe blocks and axis names */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {measureStickyBase, resetStickyBase, stickyBase} from './sticky-base.js';

const rect = (left: number, top: number, width: number): DOMRect => {
  return {left, top, width, height: width, right: left + width, bottom: top + width, x: left, y: top,
    toJSON: () => ({})};
};

/** Stubs layout: the probe scroller is at the origin, its sticky child `offset` px inside it. */
const layout = {offset: 16, scrollerWidth: 100};

beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function(this: Element) {
    return this.parentElement === document.body
      ? rect(0, 0, layout.scrollerWidth)
      : rect(layout.offset, layout.offset, 0);
  });
});

const stubLayout = (offset: number, scrollerWidth = 100): void => {
  Object.assign(layout, {offset, scrollerWidth});
};

afterEach(() => {
  vi.restoreAllMocks();
  resetStickyBase();

  document.body.innerHTML = '';
});

describe('measureStickyBase', () => {
  it('reports a full share where the engine pins sticky boxes from the content box', () => {
    stubLayout(16);

    expect(measureStickyBase()).toEqual({inline: 1, block: 1});
  });

  it('reports no share where the engine pins them from the scrollport', () => {
    stubLayout(0);

    expect(measureStickyBase()).toEqual({inline: 0, block: 0});
  });

  it('scrolls a padded probe on both axes and removes it again', () => {
    const append = vi.spyOn(document.body, 'append');

    stubLayout(16);
    measureStickyBase();

    const probe = append.mock.calls[0]?.[0] as HTMLElement;

    expect(probe.style.padding).toBe('16px');
    expect(probe.scrollTop).toBe(50);
    expect(probe.scrollLeft).toBe(50);
    expect(document.body.children).toHaveLength(0);
  });

  it('pins the probe in LTR horizontal-tb without smooth scrolling', () => {
    const append = vi.spyOn(document.body, 'append');

    stubLayout(16);
    measureStickyBase();

    const probe = append.mock.calls[0]?.[0] as HTMLElement;

    expect(probe.style.direction).toBe('ltr');
    expect(probe.style.writingMode).toBe('horizontal-tb');
    expect(probe.style.scrollBehavior).toBe('auto');
  });

  it('answers null while the document has no layout, so nothing wrong is cached', () => {
    stubLayout(0, 0);

    expect(measureStickyBase()).toBeNull();
  });
});

describe('stickyBase', () => {
  it('probes once per page', () => {
    const append = vi.spyOn(document.body, 'append');

    stubLayout(16);

    expect(stickyBase()).toEqual({inline: 1, block: 1});
    expect(stickyBase()).toEqual({inline: 1, block: 1});
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('falls back to a full share without layout and probes again later', () => {
    const append = vi.spyOn(document.body, 'append');

    stubLayout(16, 0);
    expect(stickyBase()).toEqual({inline: 1, block: 1});
    stubLayout(16);

    expect(stickyBase()).toEqual({inline: 1, block: 1});
    expect(append).toHaveBeenCalledTimes(2);
  });
});
