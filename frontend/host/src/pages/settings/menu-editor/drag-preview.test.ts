// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DragPreview, SETTLE_MS, previewPosition} from './drag-preview.js';

const place = (element: Element): void => {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(
    {top: 50, bottom: 80, left: 20, right: 220, width: 200, height: 30} as DOMRect,
  );
};

const row = (tag: string): HTMLElement => {
  const element = document.createElement(tag);

  element.className = 'menu-row menu-row--dragging';
  element.innerHTML = '<mndw-icon name="menu"></mndw-icon><span>Dashboard</span>'
    + '<div class="menu-row__controls"><mndw-select value="x"></mndw-select><button>Up</button></div>';
  document.body.append(element);
  place(element);

  return element;
};

const copy = (): HTMLElement | null => document.querySelector<HTMLElement>('.menu-drag-preview');

describe('previewPosition', () => {
  it('puts the copy\'s corner at the pointer minus the grab offset', () => {
    expect(previewPosition({clientX: 100, clientY: 90}, {clientX: 10, clientY: 8})).toEqual({clientX: 90, clientY: 82});
  });
});

describe('DragPreview', () => {
  let frames: Array<() => void>;

  beforeEach(() => {
    frames = [];
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(() => callback(0));

      return frames.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
      frames = [];
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('copies the row at its width and place, at full strength, and keeps the real row in the page', () => {
    const source = row('li');
    const preview = new DragPreview({source, grab: {clientX: 30, clientY: 60}});

    expect(copy()?.tagName).toBe('UL');
    expect(copy()?.style.width).toBe('200px');
    expect(copy()?.style.transform).toBe('translate3d(20px, 50px, 0)');
    expect(copy()?.querySelector('.menu-row')?.className).toBe('menu-row');
    expect(copy()?.querySelector('mndw-icon')).toHaveProperty('localName', 'mndw-icon');
    expect(source.className).toBe('menu-row menu-row--dragging');
    // The copy shows what the row is, not its controls; the real row keeps them.
    expect(copy()?.querySelector('.menu-row__controls, mndw-select, button')).toBeNull();
    expect(source.querySelector('.menu-row__controls')).not.toBeNull();

    preview.remove();
  });

  it('keeps the pointer on the copy when the copy is shorter than the row was where it was grabbed', () => {
    const source = row('li');

    // The row (its own rect, 30 high) was grabbed 25 below its top; every other element, the copy, is 12 high.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      {top: 0, bottom: 12, left: 0, right: 200, width: 200, height: 12} as DOMRect,
    );

    const preview = new DragPreview({source, grab: {clientX: 30, clientY: 75}});

    preview.move({clientX: 130, clientY: 100});

    // 100 minus half the copy's height, not minus 25.
    expect(copy()?.style.transform).toBe('translate3d(120px, 94px, 0)');

    preview.remove();
  });

  it('copies a group\'s header into a div, and follows the pointer by the grab offset', () => {
    const preview = new DragPreview({source: row('div'), grab: {clientX: 30, clientY: 60}});

    preview.move({clientX: 130, clientY: 20});

    expect(copy()?.tagName).toBe('DIV');
    expect(copy()?.style.transform).toBe('translate3d(120px, 10px, 0)');

    preview.remove();
  });

  it('is removed once and ignores moves and a settle afterwards', () => {
    const preview = new DragPreview({source: row('li'), grab: {clientX: 30, clientY: 60}});

    preview.settle(() => undefined);
    preview.remove();
    preview.remove();
    preview.move({clientX: 1, clientY: 1});
    preview.settle(() => ({top: 0, bottom: 1, left: 0, right: 1}));

    expect(copy()).toBeNull();
    expect(frames).toEqual([]);
  });

  it('is removed at once when the row is gone after the frame', () => {
    const preview = new DragPreview({source: row('li'), grab: {clientX: 30, clientY: 60}});

    preview.settle(() => undefined);

    expect(copy()).not.toBeNull();

    frames.forEach((frame) => frame());

    expect(copy()).toBeNull();
  });

  it('removes the copy after the settle time even when no transition ends', () => {
    const preview = new DragPreview({source: row('li'), grab: {clientX: 30, clientY: 60}});

    preview.settle(() => ({top: 200, bottom: 230, left: 40, right: 240}));
    frames.forEach((frame) => frame());

    expect(copy()?.style.transform).toBe('translate3d(40px, 200px, 0)');

    vi.advanceTimersByTime(SETTLE_MS - 1);

    expect(copy()).not.toBeNull();

    vi.advanceTimersByTime(60);

    expect(copy()).toBeNull();
  });

  it('is removed at once on settle with reduced motion', () => {
    const preview = new DragPreview({source: row('li'), grab: {clientX: 30, clientY: 60}, reducedMotion: () => true});

    preview.settle(() => ({top: 200, bottom: 230, left: 40, right: 240}));

    expect(copy()).toBeNull();
    expect(frames).toEqual([]);
  });

  it('asks the browser for reduced motion when told nothing', () => {
    vi.spyOn(window, 'matchMedia').mockReturnValue({matches: true} as MediaQueryList);

    const preview = new DragPreview({source: row('li'), grab: {clientX: 30, clientY: 60}});

    preview.settle(() => ({top: 200, bottom: 230, left: 40, right: 240}));

    expect(copy()).toBeNull();
  });
});
