// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  type DropTarget,
  EDGE_SCROLL_ZONE,
  PointerReorder,
  type ReorderState,
  edgeScrollSpeed,
  findScrollParent,
  readDragEntries,
  resolveDrop,
} from './pointer-reorder.js';
import {layoutList, pointerEvent} from './pointer-reorder-test-kit.js';

// Rows are 20 high and 4 apart. a 0-20, b 24-44, group g 48-116 (header 48-68, rows c 72-92 and d 96-116, indented
// by 24), e 120-140, empty group h 144-188 (header 144-164, note 168-188), f 192-212.
const LIST_HTML = `
  <li class="menu-row" data-row-id="a"></li>
  <li class="menu-row" data-row-id="b"></li>
  <li class="menu-group" data-row-id="g">
    <div class="menu-row menu-row--group"></div>
    <ul class="menu-children">
      <li class="menu-row" data-row-id="c"></li>
      <li class="menu-row" data-row-id="d"></li>
    </ul>
  </li>
  <li class="menu-row" data-row-id="e"></li>
  <li class="menu-group" data-row-id="h">
    <div class="menu-row menu-row--group"></div>
    <p class="menu-group__empty"></p>
  </li>
  <li class="menu-row" data-row-id="f"></li>
`;

const buildList = (): HTMLElement => {
  const list = document.createElement('ul');

  list.innerHTML = LIST_HTML;
  document.body.append(list);
  layoutList(list);

  return list;
};

// The rows are 4 apart (the test kit's layout).
const ROW_GAP = 4;

const leaf = (id: string) => ({id, isGroup: false});

afterEach(() => {
  document.body.innerHTML = '';
});

describe('resolveDrop', () => {
  let list: HTMLElement;

  beforeEach(() => {
    list = buildList();
  });

  const drop = (dragged: {id: string; isGroup: boolean}, clientX: number, clientY: number): DropTarget | undefined => {
    return resolveDrop({clientX, clientY}, readDragEntries(list), dragged, ROW_GAP);
  };

  it.each([
    ['before the first row, above the list', -5, {parentId: null, index: 0}],
    ['before a row, in its upper half', 26, {parentId: null, index: 1}],
    ['after a row, in its lower half', 40, {parentId: null, index: 2}],
    ['before a group, in its header\'s upper half', 52, {parentId: null, index: 2}],
    ['at the end, below the list', 300, {parentId: null, index: 5}],
  ])('puts an item at the top level %s', (_name, clientY, expected) => {
    expect(drop(leaf('f'), 100, clientY)).toMatchObject(expected);
  });

  it.each([
    ['from the header\'s lower half, first', 62, {parentId: 'g', index: 0}],
    ['before the first row of the group', 76, {parentId: 'g', index: 0}],
    ['between two rows of the group', 100, {parentId: 'g', index: 1}],
    ['after the last row of the group', 114, {parentId: 'g', index: 2}],
    ['into an empty group, from its header', 160, {parentId: 'h', index: 0}],
    ['into an empty group, over its note', 176, {parentId: 'h', index: 0}],
  ])('puts an item into a group %s', (_name, clientY, expected) => {
    expect(drop(leaf('f'), 100, clientY)).toMatchObject(expected);
  });

  it('puts a row of the group right after it when the pointer is left of the group\'s rows, below its header', () => {
    // It is how a row leaves a group at its end.
    expect(drop(leaf('d'), 5, 80)).toMatchObject({parentId: null, index: 3});
    expect(drop(leaf('c'), 5, 110)).toMatchObject({parentId: null, index: 3});
  });

  it('puts a row from outside into a group over its rows wherever the pointer is, left of the rows too', () => {
    // A row dragged straight down from its handle is left of where the rows of the group start (24).
    expect(drop(leaf('f'), 5, 76)).toMatchObject({parentId: 'g', index: 0});
    expect(drop(leaf('f'), 5, 100)).toMatchObject({parentId: 'g', index: 1});
    expect(drop(leaf('a'), 5, 114)).toMatchObject({parentId: 'g', index: 2});
  });

  it('puts an item into an empty group wherever the pointer is across it, left of the note too', () => {
    // A row dragged straight down from its handle is left of where the rows of a group start (24).
    expect(drop(leaf('f'), 5, 176)).toMatchObject({parentId: 'h', index: 0});
    expect(drop(leaf('a'), 5, 186)).toMatchObject({parentId: 'h', index: 0});
  });

  it('counts the index without the dragged row: the same place is the row\'s own index', () => {
    // Between the rows c and d, for c itself: it stays first. Below d: it goes last.
    expect(drop(leaf('c'), 100, 100)).toMatchObject({parentId: 'g', index: 0});
    expect(drop(leaf('c'), 100, 114)).toMatchObject({parentId: 'g', index: 1});
    // At the top level the row's own row is skipped the same way: below b, for e, is where it would be above g.
    expect(drop(leaf('b'), 100, 40)).toMatchObject({parentId: null, index: 1});
    expect(drop(leaf('b'), 100, 300)).toMatchObject({parentId: null, index: 5});
  });

  it('takes an item out of its group onto the top level', () => {
    expect(drop(leaf('c'), 100, 26)).toMatchObject({parentId: null, index: 1});
  });

  it('never puts a group into a group: over a group\'s rows it goes before or after that group', () => {
    expect(drop({id: 'h', isGroup: true}, 100, 76)).toMatchObject({parentId: null, index: 2});
    expect(drop({id: 'h', isGroup: true}, 100, 114)).toMatchObject({parentId: null, index: 3});
    // Over its own empty-group note it stays where it is.
    expect(drop({id: 'h', isGroup: true}, 100, 176)).toMatchObject({parentId: null, index: 4});
  });

  it('draws the line between the rows it falls between, and at the rows\' own left edge', () => {
    expect(drop(leaf('f'), 100, 26)?.line).toEqual({top: 22, left: 0, right: 300});
    expect(drop(leaf('f'), 100, 100)?.line).toEqual({top: 94, left: 24, right: 300});
  });

  it.each([
    ['the end of the group g, at its rows\' left edge', leaf('f'), 100, 114, {top: 118, left: 24, right: 300}],
    ['the place after the group g, at the list\'s left edge', leaf('d'), 5, 80, {top: 118, left: 0, right: 300}],
    ['the end of the list, under its last row', leaf('b'), 100, 300, {top: 214, left: 0, right: 300}],
  ])(
    'draws %s half a gap (2) below the block, not on its bottom border (116, 212)',
    (_name, dragged, clientX, clientY, line) => {
      expect(drop(dragged, clientX, clientY)?.line).toEqual(line);
    },
  );

  it('draws the end of the last group of the list and the place after it apart, clear of its last row', () => {
    document.body.innerHTML = '';

    const last = document.createElement('ul');

    last.innerHTML = `
      <li class="menu-row" data-row-id="x"></li>
      <li class="menu-group" data-row-id="y">
        <div class="menu-row menu-row--group"></div>
        <ul class="menu-children"><li class="menu-row" data-row-id="z"></li></ul>
      </li>
    `;
    document.body.append(last);
    layoutList(last);

    // x 0-20, y 24-68: header 24-44, z 48-68, the group ends at 68.
    expect(resolveDrop({clientX: 100, clientY: 66}, readDragEntries(last), leaf('x'), ROW_GAP)?.line)
      .toEqual({top: 70, left: 24, right: 300});
    expect(resolveDrop({clientX: 5, clientY: 60}, readDragEntries(last), leaf('z'), ROW_GAP)?.line)
      .toEqual({top: 70, left: 0, right: 300});
  });

  it.each([
    ['an empty group', 176, 166],
    ['a group with rows', 62, 70],
  ])(
    'draws the first place of %s in the gap under its header, clear of the header\'s bottom border',
    (_name, y, top) => {
      // The headers end at 164 and 68; the first row (or the note) starts 4 below.
      const line = drop(leaf('f'), 100, y)?.line;

      expect(line).toEqual({top, left: 24, right: 300});
    },
  );

  it('has no place to drop on an empty list', () => {
    expect(resolveDrop({clientX: 0, clientY: 0}, [], leaf('a'))).toBeUndefined();
  });
});

describe('edgeScrollSpeed', () => {
  it('does not scroll away from the edges', () => {
    expect(edgeScrollSpeed(150, 0, 300)).toBe(0);
  });

  it('scrolls up near the top edge and down near the bottom edge, faster the closer to it', () => {
    const slowTop = edgeScrollSpeed(EDGE_SCROLL_ZONE - 5, 0, 300);
    const fastTop = edgeScrollSpeed(5, 0, 300);

    expect(slowTop).toBeLessThan(0);
    expect(fastTop).toBeLessThan(slowTop);
    expect(edgeScrollSpeed(300 - EDGE_SCROLL_ZONE + 5, 0, 300)).toBeGreaterThan(0);
    expect(edgeScrollSpeed(295, 0, 300)).toBeGreaterThan(edgeScrollSpeed(250, 0, 300));
  });

  it('scrolls at full speed with the pointer past the edge, and toward the nearer edge in a short area', () => {
    expect(edgeScrollSpeed(-100, 0, 300)).toBe(edgeScrollSpeed(-500, 0, 300));
    expect(edgeScrollSpeed(30, 0, 80)).toBeLessThan(0);
    expect(edgeScrollSpeed(50, 0, 80)).toBeGreaterThan(0);
  });
});

describe('findScrollParent', () => {
  it('finds the nearest ancestor that scrolls vertically', () => {
    const outer = document.createElement('div');
    const scroller = document.createElement('div');
    const inner = document.createElement('div');
    const child = document.createElement('div');

    outer.style.overflowY = 'scroll';
    scroller.style.overflowY = 'auto';
    inner.style.overflowY = 'hidden';
    outer.append(scroller);
    scroller.append(inner);
    inner.append(child);
    document.body.append(outer);

    expect(findScrollParent(child)).toBe(scroller);
    expect(findScrollParent(outer)).toBeUndefined();
    expect(findScrollParent(undefined)).toBeUndefined();
  });
});

describe('PointerReorder', () => {
  let list: HTMLElement;
  let handle: HTMLElement;
  let scroller: HTMLElement;
  let reorder: PointerReorder;
  let log: string[];
  let states: Array<ReorderState | undefined>;
  let frames: Map<number, (time: number) => void>;
  let frameCount: number;
  let capture: ReturnType<typeof vi.fn>;
  let release: ReturnType<typeof vi.fn>;

  const send = (type: string, init: PointerEventInit = {}): void => {
    handle.dispatchEvent(pointerEvent(type, init));
  };

  // Runs the oldest scheduled frame.
  const runFrame = (time: number): void => {
    const [id, callback] = [...frames.entries()][0] ?? [];

    if (id !== undefined) {
      frames.delete(id);
      callback?.(time);
    }
  };

  beforeEach(() => {
    list = buildList();
    handle = document.createElement('button');
    scroller = document.createElement('div');
    log = [];
    states = [];
    frames = new Map();
    frameCount = 0;
    capture = vi.fn();
    release = vi.fn();

    document.body.append(handle, scroller);
    Object.assign(handle, {
      setPointerCapture: capture,
      releasePointerCapture: release,
      hasPointerCapture: () => true,
    });
    Object.defineProperties(scroller, {
      scrollHeight: {value: 1000},
      clientHeight: {value: 300},
    });
    scroller.scrollTop = 100;
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({top: 0, bottom: 300} as DOMRect);

    reorder = new PointerReorder({
      list: () => list,
      scroller: () => scroller,
      onChange: (state) => {
        states.push(state);
        log.push(state === undefined ? 'end' : 'change');
      },
      onDrop: (rowId, target) => log.push(`drop ${rowId} ${target.parentId ?? 'top'} ${target.index}`),
      requestFrame: (callback) => {
        frameCount += 1;
        frames.set(frameCount, callback);

        return frameCount;
      },
      cancelFrame: (id) => {
        frames.delete(id);
      },
    });
    handle.addEventListener('pointerdown', (event) => reorder.start(event, 'f'));
  });

  afterEach(() => {
    reorder.destroy();
  });

  it.each(['mouse', 'pen', 'touch'])('drags with a %s: one drop on release, the state cleared first', (pointerType) => {
    send('pointerdown', {pointerType, clientX: 10, clientY: 200});
    send('pointermove', {pointerType, clientX: 100, clientY: 114});
    send('pointerup', {pointerType, clientX: 100, clientY: 114});

    expect(capture).toHaveBeenCalledWith(1);
    expect(states[0]).toMatchObject({rowId: 'f', target: {parentId: 'g', index: 2}});
    expect(log).toEqual(['change', 'change', 'end', 'drop f g 2']);
    expect(release).toHaveBeenCalledWith(1);
  });

  it('drops where the pointer is released, not where it last moved', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    send('pointerup', {clientX: 100, clientY: 26});

    expect(log.at(-1)).toBe('drop f top 1');
  });

  it('lets Escape through while the press is not a drag yet, and ends the press', () => {
    send('pointerdown', {clientX: 10, clientY: 200});

    const escape = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});

    document.body.dispatchEvent(escape);
    send('pointermove', {clientX: 100, clientY: 114});
    send('pointerup', {clientX: 100, clientY: 114});

    expect(escape.defaultPrevented).toBe(false);
    expect(log).toEqual([]);
  });

  it('is not a drag until the pointer moved a few pixels: a tap changes nothing', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 12, clientY: 201});
    send('pointerup', {clientX: 12, clientY: 201});

    expect(log).toEqual([]);
  });

  it.each(['pointercancel', 'lostpointercapture'])('ends without a drop on %s', (type) => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    send(type);
    send('pointerup', {clientX: 100, clientY: 114});

    expect(log).toEqual(['change', 'end']);
  });

  it('ends without a drop on Escape, and eats the key', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});

    const escape = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});

    document.body.dispatchEvent(escape);
    send('pointerup', {clientX: 100, clientY: 114});

    expect(escape.defaultPrevented).toBe(true);
    expect(log).toEqual(['change', 'end']);
  });

  it('starts only with the main button of a mouse or a pen, and follows one pointer', () => {
    send('pointerdown', {button: 2, clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    send('pointerdown', {pointerType: 'pen', button: 5, clientX: 10, clientY: 200});
    send('pointermove', {pointerType: 'pen', clientX: 100, clientY: 114});

    expect(log).toEqual([]);

    send('pointerdown', {clientX: 10, clientY: 200});
    // A second finger neither moves nor ends the drag of the first.
    send('pointermove', {pointerId: 2, isPrimary: false, clientX: 100, clientY: 26});
    send('pointerup', {pointerId: 2, isPrimary: false, clientX: 100, clientY: 26});
    send('pointermove', {clientX: 100, clientY: 114});
    send('pointerup', {clientX: 100, clientY: 114});

    expect(log).toEqual(['change', 'change', 'end', 'drop f g 2']);
  });

  it('ends a drag whose handle was replaced, from the events the browser sends to the document', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});

    // The menu was drawn again: the handle is gone, and its pointer events go to the document and what is under it.
    handle.remove();
    document.dispatchEvent(pointerEvent('lostpointercapture'));
    document.body.dispatchEvent(pointerEvent('pointermove', {clientX: 100, clientY: 100}));
    document.body.dispatchEvent(pointerEvent('pointerup', {clientX: 100, clientY: 100}));

    expect(log).toEqual(['change', 'end']);

    // The next drag is not blocked by the one that was lost.
    document.body.append(handle);
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    send('pointerup', {clientX: 100, clientY: 114});

    expect(log.at(-1)).toBe('drop f g 2');
  });

  it('drops from a release heard on the document when the handle is gone but the pointer capture is not', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    handle.remove();
    document.body.dispatchEvent(pointerEvent('pointerup', {clientX: 100, clientY: 114}));

    expect(log.at(-1)).toBe('drop f g 2');
  });

  it('ends a drag when the mouse button is found released, the window loses focus or the page is hidden', () => {
    const begin = (): void => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 114});
    };

    begin();
    send('pointermove', {buttons: 0, clientX: 100, clientY: 100});

    begin();
    window.dispatchEvent(new Event('blur'));

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    begin();
    document.dispatchEvent(new Event('visibilitychange'));
    hidden.mockRestore();
    send('pointerup', {clientX: 100, clientY: 114});

    expect(log).toEqual(['change', 'end', 'change', 'end', 'change', 'end']);
  });

  it('ends without a drop when the dragged row is gone', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    list.querySelector('[data-row-id="f"]')?.remove();
    send('pointermove', {clientX: 100, clientY: 100});
    send('pointerup', {clientX: 100, clientY: 100});

    expect(log).toEqual(['change', 'end']);
  });

  it('can be canceled and destroyed in the middle of a drag', () => {
    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    reorder.cancel();
    send('pointerup', {clientX: 100, clientY: 114});

    expect(log).toEqual(['change', 'end']);

    send('pointerdown', {clientX: 10, clientY: 200});
    send('pointermove', {clientX: 100, clientY: 114});
    reorder.destroy();

    expect(log).toEqual(['change', 'end', 'change', 'end']);
  });

  describe('near the edge of the scrolled area', () => {
    it('scrolls toward the pointer frame by frame, and looks for the drop place again after each step', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 290});

      expect(frames.size).toBe(1);

      const before = states.length;

      runFrame(0);
      runFrame(16);

      expect(scroller.scrollTop).toBeGreaterThan(100);
      expect(states.length).toBe(before + 2);
      expect(frames.size).toBe(1);
    });

    it('stops when the pointer leaves the edge zone, and does not start without it', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 150});

      expect(frames.size).toBe(0);

      send('pointermove', {clientX: 100, clientY: 290});
      send('pointermove', {clientX: 100, clientY: 150});
      runFrame(0);

      expect(scroller.scrollTop).toBe(100);
      expect(frames.size).toBe(0);
    });

    it('stops at the end of the scroll range', () => {
      scroller.scrollTop = 700;
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 295});
      runFrame(0);

      expect(scroller.scrollTop).toBe(700);
      expect(frames.size).toBe(0);
    });

    it('scrolls up near the top edge', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 5});
      runFrame(0);

      expect(scroller.scrollTop).toBeLessThan(100);
    });

    it('stops scrolling when the drag ends', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 290});
      send('pointerup', {clientX: 100, clientY: 290});

      expect(frames.size).toBe(0);
    });
  });

  describe('the floating copy of the row', () => {
    let animationFrames: Array<() => void>;

    const copy = (): HTMLElement | null => document.querySelector<HTMLElement>('.menu-drag-preview');
    const runAnimationFrame = (): void => animationFrames.splice(0).forEach((callback) => callback());

    beforeEach(() => {
      animationFrames = [];
      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
        animationFrames.push(() => callback(0));

        return animationFrames.length;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
        animationFrames = [];
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('appears with the first move, not with the press, and stays out of the list and the page\'s content', () => {
      send('pointerdown', {clientX: 10, clientY: 200});

      expect(copy()).toBeNull();

      send('pointermove', {clientX: 12, clientY: 201});

      expect(copy()).toBeNull();

      send('pointermove', {clientX: 100, clientY: 150});

      expect(copy()?.parentElement).toBe(document.body);
      expect(copy()?.getAttribute('aria-hidden')).toBe('true');
      expect(list.contains(copy())).toBe(false);
      expect(document.querySelectorAll('[data-row-id="f"]').length).toBe(1);
    });

    it('keeps the grab offset: it sits where the row would be, moved with the pointer', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 10, clientY: 150});

      // The row's corner is at (0, 192): the pointer was 10 right and 8 below it.
      expect(copy()?.style.transform).toBe('translate3d(0px, 142px, 0)');
      expect(copy()?.style.width).toBe('300px');

      send('pointermove', {clientX: 110, clientY: 90});

      expect(copy()?.style.transform).toBe('translate3d(100px, 82px, 0)');
    });

    it('makes one copy only: a second finger pressing, moving and lifting makes none and does not end the drag', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 150});
      send('pointerdown', {pointerId: 2, isPrimary: false, pointerType: 'touch', clientX: 40, clientY: 60});
      send('pointermove', {pointerId: 2, isPrimary: false, pointerType: 'touch', clientX: 60, clientY: 80});
      send('pointerup', {pointerId: 2, isPrimary: false, pointerType: 'touch', clientX: 60, clientY: 80});

      expect(document.querySelectorAll('.menu-drag-preview').length).toBe(1);

      send('pointermove', {clientX: 110, clientY: 140});

      expect(copy()?.style.transform).toBe('translate3d(100px, 132px, 0)');
    });

    it.each([
      ['pointercancel', () => send('pointercancel')],
      ['lostpointercapture', () => send('lostpointercapture')],
      ['the page losing focus', () => window.dispatchEvent(new Event('blur'))],
      ['cancel()', () => reorder.cancel()],
      ['destroy()', () => reorder.destroy()],
    ])('is removed at once on %s', (_name, end) => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 150});

      expect(copy()).not.toBeNull();

      end();

      expect(copy()).toBeNull();
      expect(animationFrames).toEqual([]);
    });

    it('settles on the row\'s new place after a drop and is gone after the transition', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 114});
      send('pointerup', {clientX: 100, clientY: 114});

      // The drop is done; the copy waits for the page to draw it, then moves to where the row is now.
      expect(copy()).not.toBeNull();

      vi.spyOn(list.querySelector('[data-row-id="f"]') as Element, 'getBoundingClientRect').mockReturnValue(
        {top: 100, bottom: 120, left: 24, right: 300} as DOMRect,
      );
      runAnimationFrame();

      expect(copy()?.style.transform).toBe('translate3d(24px, 100px, 0)');
      expect(copy()?.style.transition).toContain('transform');

      vi.advanceTimersByTime(300);

      expect(copy()).toBeNull();
    });

    it('goes back to the row on Escape, and is gone after the transition', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 114});
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));

      expect(copy()).not.toBeNull();

      runAnimationFrame();

      expect(copy()?.style.transform).toBe('translate3d(0px, 192px, 0)');

      vi.advanceTimersByTime(300);

      expect(copy()).toBeNull();
    });

    it('does not animate with reduced motion: it follows the pointer and is removed at once on release', () => {
      reorder.destroy();
      reorder = new PointerReorder({
        list: () => list,
        scroller: () => scroller,
        onChange: () => undefined,
        onDrop: () => undefined,
        reducedMotion: () => true,
      });
      handle.addEventListener('pointerdown', (event) => reorder.start(event, 'f'));
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 150});

      expect(copy()?.style.transform).toBe('translate3d(90px, 142px, 0)');

      send('pointerup', {clientX: 100, clientY: 150});

      expect(copy()).toBeNull();
      expect(animationFrames).toEqual([]);
    });

    it('removes a copy that is still settling when the next drag starts, and when the editor is destroyed', () => {
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 114});
      send('pointerup', {clientX: 100, clientY: 114});

      expect(document.querySelectorAll('.menu-drag-preview').length).toBe(1);

      send('pointerdown', {clientX: 10, clientY: 200});

      expect(copy()).toBeNull();

      send('pointermove', {clientX: 100, clientY: 114});
      send('pointerup', {clientX: 100, clientY: 114});
      reorder.destroy();

      expect(copy()).toBeNull();
    });

    it('is made without ids, row ids, control marks or focus stops', () => {
      const row = list.querySelector('[data-row-id="f"]') as HTMLElement;

      row.id = 'row-f';
      row.innerHTML = '<button id="b" data-control="up" data-row-id="f" tabindex="0">x</button>';
      send('pointerdown', {clientX: 10, clientY: 200});
      send('pointermove', {clientX: 100, clientY: 150});

      const made = copy() as HTMLElement;

      expect(made.hasAttribute('inert')).toBe(true);
      expect(made.querySelectorAll('[id], [data-row-id], [data-control], [tabindex]').length).toBe(0);
      expect(made.textContent).toBe('x');
    });
  });
});
