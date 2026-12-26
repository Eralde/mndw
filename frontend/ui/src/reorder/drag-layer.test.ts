// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {DragLayer, SETTLE_MS} from './drag-layer.js';
import {ensureReorderStyles} from './reorder-styles.js';

const place = (element: Element, top: number, bottom: number, left: number, right: number): void => {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue({
    top,
    bottom,
    left,
    right,
    width: right - left,
    height: bottom - top,
  } as DOMRect);
};

const row = (): HTMLElement => {
  const element = document.createElement('li');

  element.dataset.mndwReorderId = 'a';
  element.innerHTML = '<button id="handle" data-mndw-reorder-handle tabindex="0">A</button>'
    + '<span data-mndw-reorder-skip>Move</span>';

  document.body.append(element);
  place(element, 50, 80, 20, 220);

  return element;
};

let frames: Array<FrameRequestCallback>;

beforeEach(() => {
  frames = [];

  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    frames.push(callback);

    return frames.length;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
    frames = [];
  });
});

afterEach(() => {
  vi.useRealTimers();

  document.body.innerHTML = '';

  vi.restoreAllMocks();
});

describe('DragLayer copy', () => {
  it('creates an inert row copy, strips controller attributes, and keeps its grab offset', () => {
    const list = document.createElement('ul');
    const source = row();

    list.append(source);

    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});
    const preview = document.querySelector<HTMLElement>('.mndw-reorder-preview');

    expect(preview?.localName).toBe('ul');
    expect(preview?.getAttribute('aria-hidden')).toBe('true');
    expect(preview?.hasAttribute('inert')).toBe(true);
    expect(preview?.querySelectorAll('[id], [tabindex], [data-mndw-reorder-id], [data-mndw-reorder-handle]').length)
      .toBe(0);
    expect(preview?.textContent).toBe('A');

    layer.move({clientX: 130, clientY: 100});

    expect(preview?.style.transform).toBe('translate3d(120px, 90px, 0)');
    layer.remove();
  });

  it('clips the drop line to its bounds and hides it outside the vertical range', () => {
    const list = document.createElement('ul');
    const source = row();

    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});
    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');

    layer.setLine({top: 50, left: 0, right: 300}, {top: 20, bottom: 80, left: 24, right: 100});

    expect(line?.hidden).toBe(false);
    expect(line?.style.left).toBe('24px');
    expect(line?.style.width).toBe('76px');

    layer.setLine({top: 90, left: 0, right: 300}, {top: 20, bottom: 80, left: 24, right: 100});

    expect(line?.hidden).toBe(true);
    layer.remove();
  });

  it('puts a supplied preview in its container and calls its cleanup', () => {
    const list = document.createElement('ul');
    const source = row();
    const container = document.createElement('div');
    const custom = document.createElement('span');
    const cleanup = vi.fn();

    document.body.append(container);

    const layer = new DragLayer(
      list,
      source,
      {clientX: 30, clientY: 60},
      {
        onMove: () => undefined,
        previewContainer: () => container,
        preview: () => ({element: custom, remove: cleanup}),
      },
    );

    expect(layer).toBeDefined();
    expect(container.querySelector('.mndw-reorder-layer')).not.toBeNull();

    layer.remove();

    expect(cleanup).toHaveBeenCalledOnce();
  });

  it('uses the top-layer popover marker when available', () => {
    const list = document.createElement('ul');
    const source = row();
    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});

    expect(document.querySelector('.mndw-reorder-layer')?.getAttribute('popover')).toBe('manual');
    layer.remove();
  });
});

describe('DragLayer copy attributes', () => {
  it('keeps names on custom elements and removes names from copied form controls', () => {
    const list = document.createElement('ul');
    const source = row();

    source.innerHTML = '<button data-mndw-reorder-handle><mndw-icon name="menu"></mndw-icon></button>'
      + '<input type="radio" name="device-choice">';

    list.append(source);

    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});
    const preview = document.querySelector<HTMLElement>('.mndw-reorder-preview');

    expect(preview?.querySelector('mndw-icon')?.getAttribute('name')).toBe('menu');
    expect(preview?.querySelector('input[type="radio"]')?.hasAttribute('name')).toBe(false);

    layer.remove();
  });
});

describe('DragLayer keyboard line', () => {
  it('creates a line without a floating copy', () => {
    const list = document.createElement('ul');
    const source = row();
    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined}, false);
    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');

    layer.setLine({top: 60, left: 20, right: 220}, {top: 0, bottom: 100, left: 0, right: 300});

    expect(document.querySelector('.mndw-reorder-preview')).toBeNull();
    expect(line?.hidden).toBe(false);
    expect(line?.style.top).toBe('60px');
    layer.remove();
  });
});

describe('DragLayer preview content', () => {
  it('keeps the pointer on a short preview instead of using the original grab offset', () => {
    const list = document.createElement('ul');
    const source = row();

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
      if (this.classList.contains('mndw-reorder-preview')) {
        return {top: 0, bottom: 12, left: 0, right: 200, width: 200, height: 12} as DOMRect;
      }

      return {top: 50, bottom: 80, left: 20, right: 220, width: 200, height: 30} as DOMRect;
    });

    const layer = new DragLayer(list, source, {clientX: 30, clientY: 75}, {onMove: () => undefined});

    layer.move({clientX: 130, clientY: 100});

    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transform)
      .toBe('translate3d(120px, 94px, 0)');
    layer.remove();
  });

  it('copies a group header as a div and follows its grab offset', () => {
    const list = document.createElement('ul');
    const group = document.createElement('li');
    const header = document.createElement('div');

    group.dataset.mndwReorderId = 'group';
    header.dataset.mndwReorderHeader = '';
    header.textContent = 'Group';

    group.append(header, document.createElement('ul'));
    document.body.append(group);
    place(header, 24, 44, 0, 300);

    const layer = new DragLayer(list, group, {clientX: 30, clientY: 34}, {onMove: () => undefined});

    layer.move({clientX: 130, clientY: 20});

    expect(document.querySelector('.mndw-reorder-preview')?.localName).toBe('div');
    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transform)
      .toBe('translate3d(100px, 10px, 0)');
    layer.remove();
  });

  it('uses the header owned by the dragged row when a nested list has a header first', () => {
    const list = document.createElement('ul');
    const outerRow = document.createElement('li');
    const nestedList = document.createElement('ul');
    const nestedRow = document.createElement('li');
    const nestedHeader = document.createElement('div');
    const ownHeader = document.createElement('div');

    outerRow.dataset.mndwReorderId = 'outer';
    nestedRow.dataset.mndwReorderId = 'inner';
    nestedHeader.dataset.mndwReorderHeader = '';
    nestedHeader.textContent = 'Nested header';
    ownHeader.dataset.mndwReorderHeader = '';
    ownHeader.textContent = 'Outer header';

    nestedRow.append(nestedHeader);
    nestedList.append(nestedRow);
    outerRow.append(nestedList, ownHeader);
    list.append(outerRow);
    place(ownHeader, 50, 80, 20, 220);

    const layer = new DragLayer(list, outerRow, {clientX: 30, clientY: 60}, {onMove: () => undefined});

    expect(document.querySelector('.mndw-reorder-preview')?.textContent).toBe('Outer header');
    layer.remove();
  });
});

describe('DragLayer settling', () => {
  it('does nothing after removal and removes a preview when the row is gone at settle time', () => {
    const list = document.createElement('ul');
    const source = row();
    const removed = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});

    removed.remove();
    removed.move({clientX: 1, clientY: 1});
    removed.settle(() => ({top: 0, bottom: 1, left: 0, right: 1}));
    removed.land({top: 0, bottom: 1, left: 0, right: 1});

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    expect(frames).toEqual([]);

    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});

    layer.settle(() => undefined);

    expect(document.querySelector('.mndw-reorder-layer')).not.toBeNull();
    frames.splice(0).forEach((run) => run(0));

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
  });

  it('lands the preview and removes it after the settle timeout', () => {
    const list = document.createElement('ul');
    const source = row();
    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});

    layer.land({top: 200, bottom: 230, left: 40, right: 240, width: 200, height: 30});

    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transform)
      .toBe('translate3d(40px, 200px, 0)');
    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transition)
      .toBe('transform var(--mndw-duration-base) var(--mndw-easing)');

    vi.advanceTimersByTime(SETTLE_MS + 39);

    expect(document.querySelector('.mndw-reorder-layer')).not.toBeNull();

    vi.advanceTimersByTime(1);

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
  });

  it('removes a settling preview at once when reduced motion is enabled', () => {
    const list = document.createElement('ul');
    const source = row();
    const layer = new DragLayer(
      list,
      source,
      {clientX: 30, clientY: 60},
      {
        onMove: () => undefined,
        reducedMotion: () => true,
      },
    );

    layer.land({top: 200, bottom: 230, left: 40, right: 240, width: 200, height: 30});

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    expect(frames).toEqual([]);
  });
});

describe('DragLayer styles', () => {
  it('gives the layer inherited text color and zero-specificity author rules', () => {
    const list = document.createElement('ul');
    const source = row();

    ensureReorderStyles(list);

    const layer = new DragLayer(list, source, {clientX: 30, clientY: 60}, {onMove: () => undefined});
    const style = document.querySelector<HTMLStyleElement>('#mndw-reorder-styles');

    expect(style?.textContent).toContain('.mndw-reorder-layer {');
    expect(style?.textContent).toMatch(/\.mndw-reorder-layer\s*\{[^}]*color:\s*inherit;/u);
    expect(style?.textContent).toContain(':where([data-mndw-reorder-root] [data-mndw-reorder-handle])');
    expect(style?.textContent).toContain(':where([data-mndw-reorder-root] [data-mndw-reorder-dragging])');
    // The pointer stays captured by the handle, so its own cursor decides what is shown during the drag.
    expect(style?.textContent).toMatch(
      /\[data-mndw-reorder-active\] \[data-mndw-reorder-dragging\] \[data-mndw-reorder-handle\]\)\s*\{[^}]*cursor:\s*grabbing;/u,
    );
    // A `mndw-button` handle draws its own pointer cursor on the inner button, so the inner part is named too, and the
    // dragging rule comes after the resting one.
    expect(style?.textContent).toMatch(
      /\[data-mndw-reorder-handle\]\)::part\(button\)\s*\{[^}]*cursor:\s*grab;[\s\S]*\[data-mndw-reorder-dragging\] \[data-mndw-reorder-handle\]\)::part\(button\)\s*\{[^}]*cursor:\s*grabbing;/u,
    );
    expect(style?.textContent).toContain(':where([data-mndw-reorder-root] [data-mndw-reorder-target])');
    layer.remove();
  });
});
