// @vitest-environment happy-dom
import type {GridItemHTMLElement, GridStack} from 'gridstack';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const notifyWidgetTileResized = vi.hoisted(() => vi.fn());

vi.mock('./tile-controller.js', () => ({notifyWidgetTileResized}));

import {createTileFitHandler, fitRows} from './tile-fit.js';

interface Fixture {
  controller: {id: string; handle: object; mount: HTMLElement; fitHeightHandler?: () => void};
  grid: Pick<GridStack, 'getCellHeight' | 'update'>;
  item: GridItemHTMLElement;
  node: {w: number; h: number; minH: number};
  update: ReturnType<typeof vi.fn>;
  isControllerCurrent: ReturnType<typeof vi.fn>;
}

const frameCallbacks: FrameRequestCallback[] = [];

function rect(height: number): DOMRect {
  return {height} as DOMRect;
}

function createFixture(): Fixture {
  const item = document.createElement('div');
  const mount = document.createElement('div');
  const node = {w: 4, h: 3, minH: 2};

  item.append(mount);
  document.body.append(item);
  Object.assign(item, {gridstackNode: node});
  Object.defineProperty(item, 'clientHeight', {configurable: true, value: 120});
  vi.spyOn(item, 'getBoundingClientRect').mockReturnValue(rect(180));
  vi.spyOn(mount, 'getBoundingClientRect').mockImplementation(() => {
    return rect(mount.style.height === 'auto' && mount.style.display === 'flow-root' ? 200 : 100);
  });

  const controller: {id: string; handle: object; mount: HTMLElement; fitHeightHandler?: () => void} = {
    id: 'widget-traffic:1',
    handle: {},
    mount,
  };
  const update = vi.fn((_item: GridItemHTMLElement, size: {h: number}) => {
    node.h = size.h;
  });
  const grid = {
    getCellHeight: vi.fn(() => 60),
    update,
  } as unknown as Pick<GridStack, 'getCellHeight' | 'update'>;
  const isControllerCurrent = vi.fn(() => true);
  const fitHeightHandler = createTileFitHandler({controller, grid, item, isControllerCurrent});

  controller.fitHeightHandler = fitHeightHandler;

  return {controller, grid, item, node, update, isControllerCurrent};
}

function flushFrame(): void {
  frameCallbacks.shift()?.(0);
}

describe('fitRows', () => {
  it.each([
    {name: 'grows to content', input: {itemPx: 180, mountPx: 130, contentPx: 150, cellPx: 60}, rows: 4},
    {name: 'shrinks to content', input: {itemPx: 170, mountPx: 150, contentPx: 5, cellPx: 60}, rows: 1},
    {name: 'keeps the minimum height', input: {itemPx: 100, mountPx: 95, contentPx: 5, cellPx: 60, minH: 3}, rows: 3},
    {name: 'tolerates a half pixel', input: {itemPx: 110, mountPx: 100, contentPx: 50.5, cellPx: 60}, rows: 1},
    {name: 'rounds fractional chrome correctly', input: {itemPx: 130.8, mountPx: 100, contentPx: 89.69, cellPx: 60},
      rows: 2},
    {name: 'does not cap tall content', input: {itemPx: 100, mountPx: 80, contentPx: 2300, cellPx: 60}, rows: 39},
  ])('$name', ({input, rows}) => {
    expect(fitRows(input)).toBe(rows);
  });
});

beforeEach(() => {
  frameCallbacks.length = 0;

  notifyWidgetTileResized.mockReset();
  vi.stubGlobal(
    'requestAnimationFrame',
    vi.fn((callback: FrameRequestCallback) => {
      frameCallbacks.push(callback);

      return frameCallbacks.length;
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();

  document.body.innerHTML = '';
});

describe('tile fit measurement', () => {
  it('updates grid height before notifying the mounted plugin and restores inline measurement styles', () => {
    const fixture = createFixture();
    const events: string[] = [];

    fixture.controller.mount.style.setProperty('height', '35%', 'important');
    fixture.controller.mount.style.setProperty('display', 'inline-flex', 'important');
    fixture.update.mockImplementation((_item: GridItemHTMLElement, size: {h: number}) => {
      events.push('update');

      fixture.node.h = size.h;
    });
    notifyWidgetTileResized.mockImplementation(() => {
      events.push('resize');
    });

    fixture.controller.fitHeightHandler?.();
    flushFrame();

    expect(fixture.update).toHaveBeenCalledWith(fixture.item, {h: 5});
    expect(notifyWidgetTileResized).toHaveBeenCalledWith('widget-traffic:1', {w: 4, h: 5});
    expect(events).toEqual(['update', 'resize']);
    expect(fixture.controller.mount.style.getPropertyValue('height')).toBe('35%');
    expect(fixture.controller.mount.style.getPropertyPriority('height')).toBe('important');
    expect(fixture.controller.mount.style.getPropertyValue('display')).toBe('inline-flex');
    expect(fixture.controller.mount.style.getPropertyPriority('display')).toBe('important');
  });
});

describe('tile fit guards', () => {
  it.each([
    {name: 'dragging', className: 'ui-draggable-dragging'},
    {name: 'resizing', className: 'ui-resizable-resizing'},
  ])('does nothing while $name', ({className}) => {
    const fixture = createFixture();

    fixture.item.classList.add(className);
    fixture.controller.fitHeightHandler?.();
    flushFrame();

    expect(fixture.update).not.toHaveBeenCalled();
    expect(notifyWidgetTileResized).not.toHaveBeenCalled();
  });

  it('does nothing while the item is hidden', () => {
    const fixture = createFixture();

    Object.defineProperty(fixture.item, 'clientHeight', {configurable: true, value: 0});
    fixture.controller.fitHeightHandler?.();
    flushFrame();

    expect(fixture.update).not.toHaveBeenCalled();
  });

  it.each([
    'mobile cleared the handler',
    'controller was removed',
    'mount handle changed before the frame',
    'mount element changed before the frame',
  ])(
    'does nothing when %s',
    (reason) => {
      const fixture = createFixture();

      fixture.controller.fitHeightHandler?.();

      if (reason === 'mobile cleared the handler') {
        fixture.controller.fitHeightHandler = undefined;
      } else if (reason === 'controller was removed') {
        fixture.isControllerCurrent.mockReturnValue(false);
      } else if (reason === 'mount handle changed before the frame') {
        fixture.controller.handle = {};
      } else {
        fixture.controller.mount = document.createElement('div');
      }

      flushFrame();

      expect(fixture.update).not.toHaveBeenCalled();
      expect(notifyWidgetTileResized).not.toHaveBeenCalled();
    },
  );
});

describe('tile fit frame batching', () => {
  it('merges calls made during one animation frame', () => {
    const fixture = createFixture();

    notifyWidgetTileResized.mockImplementation(() => fixture.controller.fitHeightHandler?.());
    fixture.controller.fitHeightHandler?.();
    fixture.controller.fitHeightHandler?.();

    expect(frameCallbacks).toHaveLength(1);

    flushFrame();

    expect(frameCallbacks).toHaveLength(0);
    expect(fixture.update).toHaveBeenCalledOnce();
    expect(notifyWidgetTileResized).toHaveBeenCalledOnce();
  });
});
