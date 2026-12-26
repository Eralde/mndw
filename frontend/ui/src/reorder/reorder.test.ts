// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {layoutReorderList, reorderPointerEvent} from '../testing/reorder.js';
import {SETTLE_MS} from './drag-layer.js';
import {type ReorderMove, attachReorder} from './reorder.js';

const makeList = (): HTMLElement => {
  const list = document.createElement('ul');

  list.innerHTML = ['a', 'b', 'c'].map((id) => {
    return `<li data-mndw-reorder-id="${id}" data-mndw-reorder-label="${id.toUpperCase()}">`
      + `<button data-mndw-reorder-handle>${id}</button></li>`;
  }).join('');

  document.body.append(list);
  layoutReorderList(list);

  return list;
};

const makeButtonList = (): HTMLElement => {
  const list = document.createElement('ul');

  list.innerHTML = ['a', 'b', 'c'].map((id) => {
    return `<li data-mndw-reorder-id="${id}" data-mndw-reorder-label="${id.toUpperCase()}">`
      + `<button type="button" data-mndw-reorder-handle>${id}</button>`
      + '<button type="button" data-mndw-reorder-move="up">Up</button>'
      + '<button type="button" data-mndw-reorder-move="down">Down</button></li>';
  }).join('');

  document.body.append(list);
  layoutReorderList(list);

  return list;
};

const activate = (element: HTMLElement): void => {
  element.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 0}));
};

const pressKey = (element: HTMLElement, key: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const event = new KeyboardEvent('keydown', {bubbles: true, cancelable: true, key, ...init});

  element.dispatchEvent(event);

  return event;
};

const applyMove = (list: HTMLElement, move: ReorderMove): void => {
  const row = list.querySelector<HTMLElement>(`[data-mndw-reorder-id="${move.id}"]`);
  const container = move.to.parentId === null
    ? list
    : list.querySelector<HTMLElement>(`[data-mndw-reorder-id="${move.to.parentId}"] [data-mndw-reorder-container]`);
  const before = move.beforeId === null
    ? null
    : list.querySelector<HTMLElement>(`[data-mndw-reorder-id="${move.beforeId}"]`);

  if (row !== null && container !== null) {
    container.insertBefore(row, before);
    layoutReorderList(list);
  }
};

const dimensions = (element: HTMLElement, scrollHeight: number, clientHeight: number): void => {
  Object.defineProperties(
    element,
    {
      scrollHeight: {configurable: true, value: scrollHeight},
      clientHeight: {configurable: true, value: clientHeight},
    },
  );
};

const findHandle = (list: HTMLElement, id = 'c'): HTMLElement | null => {
  return list.querySelector<HTMLElement>(`[data-mndw-reorder-id="${id}"] [data-mndw-reorder-handle]`);
};

const requireHandle = (list: HTMLElement, id: string): HTMLElement => {
  const handle = findHandle(list, id);

  if (handle === null) {
    throw new Error(`Missing reorder handle for ${id}.`);
  }

  return handle;
};

const pointerDown = (list: HTMLElement, id = 'c', init: PointerEventInit = {}): void => {
  findHandle(list, id)?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60, ...init}));
};

const pointerMove = (init: PointerEventInit = {}): void => {
  document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0, ...init}));
};

const pointerUp = (init: PointerEventInit = {}): void => {
  document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 10, clientY: 0, ...init}));
};

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

const makeScrolledList = (): {list: HTMLElement; scroller: HTMLElement} => {
  const list = makeList();
  const scroller = document.createElement('div');

  scroller.style.overflowY = 'auto';

  dimensions(scroller, 1000, 300);
  scroller.append(list);
  document.body.append(scroller);

  scroller.scrollTop = 100;

  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({top: 0, bottom: 300} as DOMRect);

  for (const row of list.querySelectorAll<HTMLElement>('[data-mndw-reorder-id]')) {
    const initial = row.getBoundingClientRect();

    Object.defineProperty(
      row,
      'getBoundingClientRect',
      {
        configurable: true,
        value: () => {
          const offset = scroller.scrollTop - 100;

          return {...initial, top: initial.top - offset, bottom: initial.bottom - offset};
        },
      },
    );
  }

  return {list, scroller};
};

afterEach(() => {
  vi.useRealTimers();

  document.body.innerHTML = '';

  vi.restoreAllMocks();
});

describe('pointer drop', () => {
  it('moves a row once at pointer release, then announces and focuses its new handle', async () => {
    const list = makeList();
    const moved: ReorderMove[] = [];
    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          moved.push(move);

          const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
          const before = move.beforeId === null
            ? null
            : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

          if (row !== null) {
            list.insertBefore(row, before);
            layoutReorderList(list);
          }
        },
      },
    );
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 10, clientY: 0}));
    await Promise.resolve();
    await Promise.resolve();

    expect(moved).toEqual([{
      id: 'c',
      from: {parentId: null, index: 2},
      to: {parentId: null, index: 0},
      beforeId: 'a',
      via: 'pointer',
    }]);
    expect(list.firstElementChild?.getAttribute('data-mndw-reorder-id')).toBe('c');
    expect(document.activeElement).toBe(list.querySelector('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]'));
    expect(document.querySelector('[role="status"]')?.textContent).toContain('C moved to position 1 of 3');
    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transform)
      .toBe('translate3d(0px, 0px, 0)');
    expect(requestFrame).toHaveBeenCalled();

    controller.detach();
  });
});

it('announces keyboard pickup and positions, skips the current place, and cancels on Escape', () => {
  const list = makeButtonList();
  const messages: string[] = [];
  const onMove = vi.fn();
  const controller = attachReorder(
    list,
    {
      onMove,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'b');

  handle.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));

  expect(messages).toEqual([]);
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);

  activate(handle);

  expect(messages).toEqual([
    'picked-up:B picked up. Position 2 of 3. Arrow keys move it, Space drops it, Escape cancels.',
  ]);
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);
  expect(list.querySelector('[data-mndw-reorder-id="b"]')?.hasAttribute('data-mndw-reorder-dragging')).toBe(true);
  expect(document.querySelector('.mndw-reorder-preview')).toBeNull();

  const arrow = pressKey(handle, 'ArrowDown');

  expect(arrow.defaultPrevented).toBe(true);
  expect(messages.at(-1)).toBe('position:Position 3 of 3');
  pressKey(handle, 'ArrowUp');
  expect(messages.at(-1)).toBe('position:Position 1 of 3');
  pressKey(handle, 'Home');
  expect(messages.at(-1)).toBe('position:Position 1 of 3');
  pressKey(handle, 'End');
  expect(messages.at(-1)).toBe('position:Position 3 of 3');

  const firstHandle = requireHandle(list, 'a');

  pressKey(handle, 'Escape');
  activate(firstHandle);
  pressKey(firstHandle, 'Home');
  expect(messages.at(-1)).toBe('position:Position 2 of 3');

  const parentKeydown = vi.fn();

  list.parentElement?.addEventListener('keydown', parentKeydown);

  const escape = pressKey(firstHandle, 'Escape');

  expect(escape.defaultPrevented).toBe(true);
  expect(parentKeydown).not.toHaveBeenCalled();
  expect(onMove).not.toHaveBeenCalled();
  expect(messages.at(-1)).toBe('canceled:A not moved');
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
  expect(list.querySelector('[data-mndw-reorder-dragging]')).toBeNull();
  expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
  list.parentElement?.removeEventListener('keydown', parentKeydown);
  controller.detach();
});

it('moves keyboard reorder into a group once and announces the applied position', async () => {
  const list = document.createElement('ul');

  list.innerHTML = '<li data-mndw-reorder-id="a" data-mndw-reorder-label="A">'
    + '<button data-mndw-reorder-handle>A</button></li>'
    + '<li data-mndw-reorder-id="g" data-mndw-reorder-label="Group">'
    + '<div data-mndw-reorder-header>Group</div><ul data-mndw-reorder-container>'
    + '<li data-mndw-reorder-id="b" data-mndw-reorder-label="B">'
    + '<button data-mndw-reorder-handle>B</button></li></ul></li>';

  document.body.append(list);
  layoutReorderList(list);

  const moves: ReorderMove[] = [];
  const messages: string[] = [];
  const controller = attachReorder(
    list,
    {
      onMove: (move) => {
        moves.push(move);
        applyMove(list, move);
      },
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );

  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callback(0);

    return 1;
  });

  const handle = requireHandle(list, 'a');

  activate(handle);
  pressKey(handle, 'ArrowDown');

  expect(messages.at(-1)).toBe('position:Position 1 of 2 in group Group');

  activate(handle);
  await flushMicrotasks();

  expect(moves).toEqual([{
    id: 'a',
    from: {parentId: null, index: 0},
    to: {parentId: 'g', index: 0},
    beforeId: 'b',
    via: 'keyboard',
  }]);
  expect(list.querySelector('[data-mndw-reorder-id="g"] > [data-mndw-reorder-container]')?.firstElementChild)
    .toBe(list.querySelector('[data-mndw-reorder-id="a"]'));
  expect(messages.at(-1)).toBe('moved:A moved to position 1 of 2 in group Group');
  expect(document.activeElement).toBe(findHandle(list, 'a'));
  controller.detach();
});

it('keeps the selected drop line inside its scroll container', () => {
  const scroller = document.createElement('div');
  const list = document.createElement('ul');

  scroller.style.overflowY = 'auto';

  dimensions(scroller, 1000, 100);
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    bottom: 100,
    left: 0,
    right: 300,
    width: 300,
    height: 100,
  } as DOMRect);

  list.innerHTML = ['a', 'b', 'c'].map((id) => {
    return `<li data-mndw-reorder-id="${id}"><button data-mndw-reorder-handle>${id}</button></li>`;
  }).join('');

  scroller.append(list);
  document.body.append(scroller);
  layoutReorderList(list, {top: 200});

  for (const row of list.querySelectorAll<HTMLElement>('[data-mndw-reorder-id]')) {
    const initial = row.getBoundingClientRect();

    Object.defineProperty(
      row,
      'getBoundingClientRect',
      {
        configurable: true,
        value: () => ({...initial, top: initial.top - scroller.scrollTop, bottom: initial.bottom - scroller.scrollTop}),
      },
    );
  }

  const controller = attachReorder(list, {onMove: () => undefined});
  const handle = requireHandle(list, 'b');

  activate(handle);
  pressKey(handle, 'ArrowUp');

  expect(scroller.scrollTop).toBe(100);
  expect(document.querySelector<HTMLElement>('.mndw-reorder-line')?.style.top).toBe('100px');
  controller.cancel();
  controller.detach();
});

it('leaves modified arrows alone and cancels keyboard reorder when Tab leaves the handle', () => {
  const list = makeButtonList();
  const messages: string[] = [];
  const controller = attachReorder(
    list,
    {
      onMove: () => undefined,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'b');

  activate(handle);

  const modified = pressKey(handle, 'ArrowDown', {ctrlKey: true});

  expect(modified.defaultPrevented).toBe(false);
  expect(messages).toHaveLength(1);

  const tab = pressKey(handle, 'Tab');

  expect(tab.defaultPrevented).toBe(false);
  expect(messages.at(-1)).toBe('canceled:B not moved');
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
  controller.detach();
});

it('restores focus when the handle is re-rendered and cancels when disabled', async () => {
  const list = makeButtonList();
  const messages: string[] = [];
  const controller = attachReorder(
    list,
    {
      onMove: () => undefined,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'b');
  const replacement = document.createElement('button');

  replacement.dataset.mndwReorderHandle = '';
  replacement.textContent = 'B';

  activate(handle);
  handle.replaceWith(replacement);
  await Promise.resolve();

  expect(document.activeElement).toBe(replacement);
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);

  controller.update({onMove: () => undefined, disabled: true, announce: (text, kind) =>
    messages.push(`${kind}:${text}`)});

  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
  expect(messages.at(-1)).toBe('canceled:B not moved');
  controller.detach();
});

it('ends keyboard pickup when handle.blur leaves focus on body', async () => {
  const list = makeButtonList();
  const controller = attachReorder(list, {onMove: () => undefined});
  const handle = requireHandle(list, 'b');

  handle.focus();
  activate(handle);
  handle.blur();
  await Promise.resolve();

  expect(document.activeElement).toBe(document.body);
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);

  const arrow = pressKey(document.body, 'ArrowDown');

  expect(arrow.defaultPrevented).toBe(false);
  controller.detach();
});

it('restores focus to the moved row after a structure cancel when focus was lost', async () => {
  const list = makeButtonList();
  const controller = attachReorder(list, {onMove: () => undefined});
  const handle = requireHandle(list, 'b');

  handle.focus();
  activate(handle);

  list.innerHTML = ['b', 'a', 'c'].map((id) => {
    return `<li data-mndw-reorder-id="${id}"><button data-mndw-reorder-handle>${id}</button></li>`;
  }).join('');

  layoutReorderList(list);
  await Promise.resolve();

  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
  expect(document.activeElement).toBe(requireHandle(list, 'b'));
  controller.detach();
});

it('cancels keyboard mode when the window blurs or the list is removed', async () => {
  const list = makeButtonList();
  const messages: string[] = [];
  const controller = attachReorder(
    list,
    {
      onMove: () => undefined,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'b');

  activate(handle);
  window.dispatchEvent(new Event('blur'));

  expect(messages.at(-1)).toBe('canceled:B not moved');
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);

  activate(handle);
  list.remove();
  await Promise.resolve();

  expect(messages.at(-1)).toBe('canceled:B not moved');
  expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
  controller.detach();
});

it('cancels keyboard mode on the next key when the list is removed from a shadow root', () => {
  const host = document.createElement('div');
  const root = host.attachShadow({mode: 'open'});
  const list = document.createElement('ul');
  const messages: string[] = [];

  list.innerHTML = ['a', 'b', 'c'].map((id) => {
    return `<li data-mndw-reorder-id="${id}" data-mndw-reorder-label="${id.toUpperCase()}">`
      + `<button type="button" data-mndw-reorder-handle>${id}</button></li>`;
  }).join('');

  root.append(list);
  document.body.append(host);
  layoutReorderList(list);

  const controller = attachReorder(
    list,
    {
      onMove: () => undefined,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'b');

  activate(handle);
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);

  list.remove();

  const arrow = new KeyboardEvent('keydown', {bubbles: true, cancelable: true, composed: true, key: 'ArrowDown'});

  document.body.dispatchEvent(arrow);

  expect(arrow.defaultPrevented).toBe(false);
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
  expect(root.querySelector('.mndw-reorder-layer')).toBeNull();
  expect(messages.at(-1)).toBe('canceled:B not moved');
  controller.detach();
});

it('announces an unchanged keyboard drop and cancels on focus or structure changes', async () => {
  const list = makeButtonList();
  const messages: string[] = [];
  const onMove = vi.fn();
  const controller = attachReorder(
    list,
    {
      onMove,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'b');

  activate(handle);
  activate(handle);

  expect(onMove).not.toHaveBeenCalled();
  expect(messages.at(-1)).toBe('canceled:B not moved');

  activate(handle);

  const outside = document.createElement('button');

  document.body.append(outside);
  outside.focus();

  expect(messages.at(-1)).toBe('canceled:B not moved');
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);

  activate(handle);
  list.append(document.createElement('li'));

  const added = list.lastElementChild;

  added?.setAttribute('data-mndw-reorder-id', 'new');
  await Promise.resolve();

  expect(onMove).not.toHaveBeenCalled();
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
  expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
  controller.detach();
});

it('cancels keyboard pickup before a pointer press starts a pointer drag', () => {
  const list = makeButtonList();
  const messages: string[] = [];
  const controller = attachReorder(
    list,
    {
      onMove: () => undefined,
      announce: (text, kind) => messages.push(`${kind}:${text}`),
    },
  );
  const handle = requireHandle(list, 'c');

  activate(handle);
  pointerDown(list);
  pointerMove();

  expect(messages.at(-1)).toBe('canceled:C not moved');
  expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);
  expect(document.querySelector('.mndw-reorder-preview')).not.toBeNull();
  controller.cancel();
  controller.detach();
});

describe('move buttons', () => {
  it('moves one place and focuses the other button when the activated one becomes disabled', async () => {
    const list = makeButtonList();
    const moves: ReorderMove[] = [];
    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          moves.push(move);
          applyMove(list, move);

          const row = list.querySelector<HTMLElement>(`[data-mndw-reorder-id="${move.id}"]`);

          if (row !== null) {
            row.querySelector<HTMLButtonElement>('[data-mndw-reorder-move="up"]')?.toggleAttribute(
              'disabled',
              row.previousElementSibling === null,
            );
            row.querySelector<HTMLButtonElement>('[data-mndw-reorder-move="down"]')?.toggleAttribute(
              'disabled',
              row.nextElementSibling === null,
            );
          }
        },
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });

    const up = list.querySelector<HTMLElement>('[data-mndw-reorder-id="b"] [data-mndw-reorder-move="up"]');

    up?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));
    await flushMicrotasks();

    expect(moves).toMatchObject([{id: 'b', from: {index: 1}, to: {index: 0}, beforeId: 'a', via: 'button'}]);
    expect(list.firstElementChild?.getAttribute('data-mndw-reorder-id')).toBe('b');
    expect(document.activeElement)
      .toBe(list.querySelector('[data-mndw-reorder-id="b"] [data-mndw-reorder-move="down"]'));
    expect(document.querySelector('[role="status"]')?.textContent).toContain('B moved to position 1 of 3');
    controller.detach();
  });

  it('keeps focus on the activated button when it remains enabled', async () => {
    const list = makeButtonList();
    const controller = attachReorder(
      list,
      {
        onMove: (move) => applyMove(list, move),
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });

    const down = list.querySelector<HTMLElement>('[data-mndw-reorder-id="a"] [data-mndw-reorder-move="down"]');

    down?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));
    await flushMicrotasks();

    expect(list.querySelector('[data-mndw-reorder-id="a"]')?.nextElementSibling?.getAttribute('data-mndw-reorder-id'))
      .toBe('c');
    expect(document.activeElement).toBe(down);
    controller.detach();
  });
});

describe('group move buttons', () => {
  it('lets a grouped row leave its group with the previous-place button', async () => {
    const list = document.createElement('ul');

    list.innerHTML = '<li data-mndw-reorder-id="g" data-mndw-reorder-label="Group">'
      + '<div data-mndw-reorder-header>Group</div><ul data-mndw-reorder-container>'
      + '<li data-mndw-reorder-id="a" data-mndw-reorder-label="A">'
      + '<button data-mndw-reorder-handle>A</button>'
      + '<button data-mndw-reorder-move="up">Up</button>'
      + '<button data-mndw-reorder-move="down">Down</button></li></ul></li>'
      + '<li data-mndw-reorder-id="z"></li>';

    document.body.append(list);
    layoutReorderList(list);

    const moves: ReorderMove[] = [];
    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          moves.push(move);
          applyMove(list, move);
        },
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });

    list.querySelector<HTMLElement>('[data-mndw-reorder-id="a"] [data-mndw-reorder-move="up"]')
      ?.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true, detail: 1}));
    await flushMicrotasks();

    expect(moves).toMatchObject([{
      id: 'a',
      from: {parentId: 'g', index: 0},
      to: {parentId: null, index: 0},
      beforeId: 'g',
      via: 'button',
    }]);
    expect(list.firstElementChild?.getAttribute('data-mndw-reorder-id')).toBe('a');
    controller.detach();
  });
});

describe('pointer capture and release', () => {
  it.each(['mouse', 'pen', 'touch'])('captures and releases a %s pointer', async (pointerType) => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = findHandle(list);
    const capture = vi.fn();
    const release = vi.fn();

    if (handle !== null) {
      Object.defineProperties(
        handle,
        {
          setPointerCapture: {configurable: true, value: capture},
          hasPointerCapture: {configurable: true, value: () => true},
          releasePointerCapture: {configurable: true, value: release},
        },
      );
    }

    pointerDown(list, 'c', {pointerType});
    pointerMove({pointerType});
    pointerUp({pointerType});
    await flushMicrotasks();

    expect(capture).toHaveBeenCalledWith(1);
    expect(release).toHaveBeenCalledWith(1);
    expect(onMove).toHaveBeenCalledOnce();
    controller.detach();
  });

  it('uses the release point instead of the last move point', async () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    pointerDown(list);
    pointerMove({clientY: 0});
    pointerUp({clientY: 24});
    await flushMicrotasks();

    expect(onMove).toHaveBeenCalledWith(expect.objectContaining({to: {parentId: null, index: 1}, beforeId: 'b'}));
    controller.detach();
  });

  it('starts only from the main button', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    pointerDown(list, 'c', {button: 2});
    pointerMove();
    pointerDown(list, 'c', {pointerType: 'pen', button: 5});
    pointerMove({pointerType: 'pen'});

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });
});

describe('handle capture loss', () => {
  it('ends when a captured handle is replaced and allows a later drag', async () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = findHandle(list);

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    pointerDown(list);
    pointerMove();
    handle?.remove();
    document.dispatchEvent(reorderPointerEvent('lostpointercapture'));

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();

    const row = list.querySelector('[data-mndw-reorder-id="c"]');

    row?.append(handle ?? document.createElement('button'));
    pointerDown(list);
    pointerMove();
    pointerUp();
    await flushMicrotasks();

    expect(onMove).toHaveBeenCalledOnce();
    controller.detach();
  });

  it('drops from document pointerup after its handle is removed', async () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    pointerDown(list);
    pointerMove();
    findHandle(list)?.remove();
    pointerUp();
    await flushMicrotasks();

    expect(onMove).toHaveBeenCalledOnce();
    controller.detach();
  });
});

describe('nested row focus', () => {
  it('focuses a row own handle when a nested list handle comes first', async () => {
    const list = document.createElement('ul');
    const row = document.createElement('li');
    const nestedList = document.createElement('ul');
    const nestedRow = document.createElement('li');
    const nestedHandle = document.createElement('button');
    const ownHandle = document.createElement('button');
    const next = document.createElement('li');

    row.dataset.mndwReorderId = 'a';
    nestedRow.dataset.mndwReorderId = 'nested';
    nestedHandle.dataset.mndwReorderHandle = '';
    ownHandle.dataset.mndwReorderHandle = '';

    nestedRow.append(nestedHandle);
    nestedList.append(nestedRow);
    row.append(nestedList, ownHandle);

    next.dataset.mndwReorderId = 'b';
    next.innerHTML = '<button data-mndw-reorder-handle>B</button>';

    list.append(row, next);
    document.body.append(list);
    layoutReorderList(list);

    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          const moved = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);

          if (moved !== null) {
            list.append(moved);
            layoutReorderList(list);
          }
        },
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    ownHandle.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 10}));
    pointerMove({clientY: 80});
    pointerUp({clientY: 80});
    await flushMicrotasks();

    expect(document.activeElement).toBe(ownHandle);
    controller.detach();
  });
});

describe('pointer cancellation', () => {
  it('cancels when a mouse reports no buttons or the page becomes hidden', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    pointerDown(list);
    pointerMove({buttons: 0});

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);

    pointerDown(list);
    pointerMove();
    document.dispatchEvent(new Event('visibilitychange'));
    hidden.mockRestore();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });

  it('ends without a move when the dragged row disappears', async () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    pointerDown(list);
    pointerMove();
    list.querySelector('[data-mndw-reorder-id="c"]')?.remove();
    await Promise.resolve();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });

  it('detaches during a drag and removes its floating layer', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    pointerDown(list);
    pointerMove();
    controller.detach();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
  });
});

describe('focus after an unchanged pointer drop', () => {
  it('puts focus back on the handle one frame after a no-op pointer drop', () => {
    const list = makeList();
    const external = document.createElement('button');
    const onMove = vi.fn();
    const frames: Array<FrameRequestCallback> = [];

    document.body.append(external);
    external.focus();

    const controller = attachReorder(list, {onMove});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);

      return frames.length;
    });
    pointerDown(list);
    pointerMove({clientY: 80});
    pointerUp({clientY: 80});

    expect(onMove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(external);
    frames.shift()?.(0);

    expect(document.activeElement).toBe(findHandle(list));
    controller.detach();
  });
});

describe('structure changes', () => {
  it('keeps the drag through an equivalent rerender and cancels when row structure changes', async () => {
    const list = makeList();
    let count = 0;
    const controller = attachReorder(
      list,
      {onMove: () => {
        count += 1;
      }},
    );
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));

    const old = list.querySelector('[data-mndw-reorder-id="b"]');
    const replacement = old?.cloneNode(true);

    old?.replaceWith(replacement ?? document.createElement('li'));
    layoutReorderList(list);
    await Promise.resolve();
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 20, clientY: 0}));
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 20, clientY: 0}));
    await Promise.resolve();

    expect(count).toBe(1);

    list.querySelector('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]')
      ?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));
    list.querySelector('[data-mndw-reorder-id="b"]')?.remove();
    await Promise.resolve();
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 20, clientY: 0}));
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 20, clientY: 0}));
    await Promise.resolve();

    expect(count).toBe(1);
    controller.detach();
  });
});

describe('pointer cancellation', () => {
  it('does not treat a tap or an Escape before the threshold as a move', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));

    const escape = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});

    document.dispatchEvent(escape);
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 12, clientY: 61}));
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 12, clientY: 61}));

    expect(escape.defaultPrevented).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });
});

describe('pointer cancellation cases', () => {
  it('does not start from a disabled handle', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = list.querySelector<HTMLButtonElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    if (handle !== null) {
      handle.disabled = true;

      handle.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    }

    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });

  it('cancels a started drag on Escape and eats the key', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));

    const escape = new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true});

    document.dispatchEvent(escape);

    expect(escape.defaultPrevented).toBe(true);
    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });

  it.each(['pointercancel', 'lostpointercapture'])('cancels without a move on %s', (type) => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));
    document.dispatchEvent(reorderPointerEvent(type));

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });
});

describe('second pointer and blur', () => {
  it('ignores a second pointer, then stops the first drag when the window blurs', () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(
      reorderPointerEvent('pointermove', {pointerId: 2, isPrimary: false, clientX: 10, clientY: 0}),
    );

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);

    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);
    window.dispatchEvent(new Event('blur'));

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });
});

describe('row blocks', () => {
  it('dims an associated detail row with the row being dragged and clears both markers', () => {
    const list = document.createElement('ul');

    document.body.append(list);

    const controller = attachReorder(list, {onMove: () => undefined});

    list.innerHTML = '<li data-mndw-reorder-id="a"><button data-mndw-reorder-handle>A</button></li>'
      + '<li data-mndw-reorder-with="a">Detail</li>';

    layoutReorderList(list);

    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-handle]');
    const detail = list.querySelector<HTMLElement>('[data-mndw-reorder-with]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 10}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 20, clientY: 20}));

    expect(list.querySelector('[data-mndw-reorder-id]')?.hasAttribute('data-mndw-reorder-dragging')).toBe(true);
    expect(detail?.hasAttribute('data-mndw-reorder-dragging')).toBe(true);

    controller.cancel();

    expect(detail?.hasAttribute('data-mndw-reorder-dragging')).toBe(false);
    controller.detach();
  });
});

describe('controller preview creation', () => {
  it('creates one floating copy on the first drag move and ignores a second finger', () => {
    const list = makeList();
    const controller = attachReorder(list, {onMove: () => undefined});

    pointerDown(list);

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();

    pointerMove({clientY: 62});

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();

    pointerMove({clientY: 90});

    const layer = document.querySelector<HTMLElement>('.mndw-reorder-layer');
    const preview = document.querySelector<HTMLElement>('.mndw-reorder-preview');

    expect(layer?.parentElement).toBe(document.body);
    expect(layer?.getAttribute('aria-hidden')).toBe('true');
    expect(list.contains(layer)).toBe(false);
    expect(list.querySelectorAll('[data-mndw-reorder-id="c"]')).toHaveLength(1);
    expect(document.querySelectorAll('.mndw-reorder-preview')).toHaveLength(1);

    findHandle(list)?.dispatchEvent(reorderPointerEvent(
      'pointerdown',
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: false,
        clientX: 40,
        clientY: 60,
      },
    ));
    document.dispatchEvent(reorderPointerEvent(
      'pointermove',
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: false,
        clientX: 60,
        clientY: 80,
      },
    ));
    document.dispatchEvent(reorderPointerEvent(
      'pointerup',
      {
        pointerId: 2,
        pointerType: 'touch',
        isPrimary: false,
        clientX: 60,
        clientY: 80,
      },
    ));

    expect(document.querySelectorAll('.mndw-reorder-preview')).toHaveLength(1);
    pointerMove({clientX: 110, clientY: 100});

    expect(preview?.style.transform).toBe('translate3d(100px, 88px, 0)');
    controller.detach();
  });
});

describe('controller preview cancellation', () => {
  it.each(['pointercancel', 'lostpointercapture', 'blur', 'cancel()', 'detach()'])(
    'removes the floating copy immediately on %s',
    (end) => {
      const list = makeList();
      const controller = attachReorder(list, {onMove: () => undefined});

      pointerDown(list);
      pointerMove();

      expect(document.querySelector('.mndw-reorder-layer')).not.toBeNull();

      if (end === 'pointercancel' || end === 'lostpointercapture') {
        document.dispatchEvent(reorderPointerEvent(end));
      } else if (end === 'blur') {
        window.dispatchEvent(new Event('blur'));
      } else if (end === 'cancel()') {
        controller.cancel();
      } else {
        controller.detach();
      }

      expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    },
  );
});

describe('controller preview after drop', () => {
  it('lands after an accepted drop and removes the copy after the transition timeout', async () => {
    const list = makeList();
    const frames: Array<FrameRequestCallback> = [];

    layoutReorderList(list, {top: 200});

    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
          const before = move.beforeId === null
            ? null
            : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

          if (row !== null) {
            list.insertBefore(row, before);
            layoutReorderList(list);
          }
        },
      },
    );

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);

      return frames.length;
    });
    pointerDown(list, 'c', {clientY: 260});
    pointerMove({clientY: 200});
    pointerUp({clientY: 200});
    await flushMicrotasks();

    expect(document.querySelector('.mndw-reorder-layer')).not.toBeNull();
    frames.shift()?.(0);
    await flushMicrotasks();

    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transform)
      .toBe('translate3d(0px, 0px, 0)');
    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transition)
      .toBe('transform var(--mndw-duration-base) var(--mndw-easing)');

    vi.advanceTimersByTime(SETTLE_MS + 40);

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    controller.detach();
    vi.useRealTimers();
  });
});

describe('controller preview after Escape', () => {
  it('lands back on the row after Escape and respects reduced motion', () => {
    const list = makeList();
    const frames: Array<FrameRequestCallback> = [];
    const controller = attachReorder(list, {onMove: () => undefined});

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);

      return frames.length;
    });
    pointerDown(list);
    pointerMove({clientY: 200});
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
    frames.shift()?.(0);

    expect(document.querySelector<HTMLElement>('.mndw-reorder-preview')?.style.transform)
      .toBe('translate3d(0px, 48px, 0)');
    vi.advanceTimersByTime(SETTLE_MS + 40);

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    controller.detach();
    vi.useRealTimers();

    const reducedList = makeList();
    const reduced = attachReorder(reducedList, {onMove: () => undefined, reducedMotion: () => true});

    pointerDown(reducedList);
    pointerMove({clientY: 200});
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    reduced.detach();
  });
});

describe('controller settling cleanup', () => {
  it.each(['next drag', 'detach'])('removes a landed copy on %s', async (end) => {
    const list = makeList();
    const frames: Array<FrameRequestCallback> = [];

    layoutReorderList(list, {top: 200});

    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
          const before = move.beforeId === null
            ? null
            : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

          if (row !== null) {
            list.insertBefore(row, before);
            layoutReorderList(list);
          }
        },
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);

      return frames.length;
    });
    pointerDown(list, 'c', {clientY: 260});
    pointerMove({clientY: 200});
    pointerUp({clientY: 200});
    await flushMicrotasks();
    frames.shift()?.(0);
    await flushMicrotasks();

    expect(document.querySelector('.mndw-reorder-layer')).not.toBeNull();

    if (end === 'next drag') {
      pointerDown(list, 'a');
    } else {
      controller.detach();
    }

    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    controller.detach();
  });
});

describe('disabled before a scroll frame', () => {
  it('cancels the drag when the getter turns true before a scroll frame runs', () => {
    const scroller = document.createElement('div');
    const list = makeList();
    const frames = new Map<number, FrameRequestCallback>();
    const onMove = vi.fn();
    let nextFrame = 0;
    let disabled = false;
    const row = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"]');

    scroller.style.overflowY = 'auto';

    dimensions(scroller, 1000, 300);
    scroller.append(list);
    document.body.append(scroller);

    scroller.scrollTop = 100;

    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({top: 0, bottom: 300} as DOMRect);

    const controller = attachReorder(
      list,
      {
        onMove,
        get disabled() {
          return disabled;
        },
        reducedMotion: () => true,
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });

    row?.querySelector('[data-mndw-reorder-handle]')
      ?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 200}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 100, clientY: 295}));

    const [frameId, scheduled] = [...frames.entries()][0] ?? [];

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    disabled = true;

    scheduled?.(0);

    expect(scroller.scrollTop).toBe(100);
    expect(onMove).not.toHaveBeenCalled();
    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    expect(frames.size).toBe(0);
    controller.detach();
  });
});

describe('edge scrolling and geometry refresh', () => {
  it('edge scrolls a real scroller and reads the drop place again after a frame', () => {
    const scroller = document.createElement('div');
    const list = makeList();
    const frames = new Map<number, (time: number) => void>();
    let nextFrame = 0;
    const row = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"]');

    scroller.style.overflowY = 'auto';

    dimensions(scroller, 1000, 300);
    scroller.append(list);
    document.body.append(scroller);

    scroller.scrollTop = 100;

    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({top: 0, bottom: 300} as DOMRect);

    const controller = attachReorder(list, {onMove: () => undefined});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });

    row?.querySelector('[data-mndw-reorder-handle]')
      ?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 200}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 100, clientY: 295}));

    const [frameId, scheduled] = [...frames.entries()][0] ?? [];

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    scheduled?.(0);

    expect(scroller.scrollTop).toBeGreaterThan(100);
    expect(frames.size).toBe(1);
    controller.detach();
  });
});

describe('edge scroll boundaries', () => {
  it('stops when the pointer leaves the edge zone', () => {
    const {list, scroller} = makeScrolledList();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const controller = attachReorder(list, {onMove: () => undefined, scroller: () => scroller});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id);
    });
    pointerDown(list);
    pointerMove({clientY: 295});
    pointerMove({clientY: 150});

    const [frameId, callback] = [...frames.entries()][0] ?? [];

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    callback?.(0);

    expect(scroller.scrollTop).toBe(100);
    expect(frames.size).toBe(0);
    controller.detach();
  });
});

describe('edge scroll range stop', () => {
  it('stops at the end of the scroll range', () => {
    const {list, scroller} = makeScrolledList();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const controller = attachReorder(list, {onMove: () => undefined, scroller: () => scroller});

    scroller.scrollTop = 700;

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });
    pointerDown(list);
    pointerMove({clientY: 295});

    const [frameId, callback] = [...frames.entries()][0] ?? [];

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    callback?.(0);

    expect(scroller.scrollTop).toBe(700);
    expect(frames.size).toBe(0);
    controller.detach();
  });
});

describe('edge scroll direction and cancellation', () => {
  it('scrolls up near the top edge', () => {
    const {list, scroller} = makeScrolledList();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const controller = attachReorder(list, {onMove: () => undefined, scroller: () => scroller});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });
    pointerDown(list);
    pointerMove({clientY: 5});

    const [frameId, callback] = [...frames.entries()][0] ?? [];

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    callback?.(0);

    expect(scroller.scrollTop).toBeLessThan(100);
    controller.detach();
  });

  it('cancels the scheduled scroll frame when the drag ends', () => {
    const {list, scroller} = makeScrolledList();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const canceled = vi.fn((id: number) => {
      frames.delete(id);
    });
    const controller = attachReorder(list, {onMove: () => undefined, scroller: () => scroller});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(canceled);
    pointerDown(list);
    pointerMove({clientY: 295});

    const edgeFrameId = [...frames.keys()][0];

    pointerUp({clientY: 295});

    expect(edgeFrameId).toBeDefined();
    expect(canceled).toHaveBeenCalledWith(edgeFrameId);
    expect(frames.has(edgeFrameId ?? -1)).toBe(false);
    controller.detach();
  });
});

describe('scroll-driven line updates', () => {
  it('refreshes the drop line after a scroll not started by the controller', () => {
    const {list, scroller} = makeScrolledList();
    const controller = attachReorder(list, {onMove: () => undefined, scroller: () => scroller});

    pointerDown(list);
    pointerMove({clientY: 295});

    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');
    const before = line?.style.top;

    scroller.scrollTop += 20;

    scroller.dispatchEvent(new Event('scroll', {bubbles: true}));

    expect(line?.style.top).not.toBe(before);
    controller.detach();
  });

  it('refreshes drop geometry after every edge-scroll step', () => {
    const {list, scroller} = makeScrolledList();
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const controller = attachReorder(list, {onMove: () => undefined, scroller: () => scroller});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id);
    });
    pointerDown(list);
    pointerMove({clientY: 295});

    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');
    const before = line?.style.top;
    const [frameId, callback] = [...frames.entries()][0] ?? [];

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    callback?.(0);

    expect(scroller.scrollTop).toBeGreaterThan(100);
    expect(line?.style.top).not.toBe(before);
    controller.detach();
  });
});

describe('page scroll roots', () => {
  it.each(['body', 'scrollingElement'])('uses viewport bounds for page %s scrolling', (rootName) => {
    const list = makeList();
    const pageScroller = (document.scrollingElement ?? document.documentElement) as HTMLElement;
    const root = rootName === 'body' ? document.body : pageScroller;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;

    document.body.style.overflowY = '';
    document.documentElement.style.overflowY = '';
    root.style.overflowY = 'auto';

    for (const element of new Set([document.body, document.documentElement, pageScroller])) {
      dimensions(element, 10_000, window.innerHeight);
      Object.defineProperty(
        element,
        'getBoundingClientRect',
        {
          configurable: true,
          value: () => ({top: 0, bottom: 10_000, left: 0, right: 300, width: 300, height: 10_000} as DOMRect),
        },
      );

      element.scrollTop = 0;
    }

    const controller = attachReorder(list, {onMove: () => undefined});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      nextFrame += 1;

      frames.set(nextFrame, callback);

      return nextFrame;
    });
    pointerDown(list, 'c', {clientY: 100});
    pointerMove({clientY: window.innerHeight - 8});

    const [frameId, callback] = [...frames.entries()][0] ?? [];

    expect(frameId).toBeDefined();

    if (frameId !== undefined) {
      frames.delete(frameId);
    }

    callback?.(0);

    expect(pageScroller.scrollTop).toBeGreaterThan(0);
    controller.detach();
  });
});

describe('attachment options', () => {
  it('reads the latest options object and cancels when disabled', () => {
    const list = makeList();
    const firstMove = vi.fn();
    const secondMove = vi.fn();
    const controller = attachReorder(list, {onMove: firstMove});
    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    controller.update({onMove: secondMove});
    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));
    controller.update({onMove: secondMove, disabled: true});
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 10, clientY: 0}));

    expect(firstMove).not.toHaveBeenCalled();
    expect(secondMove).not.toHaveBeenCalled();
    controller.detach();
  });

  it('reuses an attachment and replaces its options', () => {
    const list = makeList();
    const first = attachReorder(list, {onMove: () => undefined});
    const second = attachReorder(list, {onMove: () => undefined});

    expect(second).toBe(first);
    second.detach();
  });

  it('can detach by calling the attachment', () => {
    const list = makeList();
    const controller = attachReorder(list, {onMove: () => undefined});

    controller();

    expect(list.hasAttribute('data-mndw-reorder-root')).toBe(false);
  });

  it('ignores a stale second detach after a fresh attachment is installed', () => {
    const list = makeList();
    const stale = attachReorder(list, {onMove: () => undefined});

    stale.detach();

    const current = attachReorder(list, {onMove: () => undefined});

    stale.detach();
    expect(list.hasAttribute('data-mndw-reorder-root')).toBe(true);

    pointerDown(list);
    pointerMove();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);
    current.detach();
  });
});

describe('disabled during a pointer drag', () => {
  it.each(['pointermove', 'pointerup'])('cancels a pointer drag on %s when the getter turns true', async (end) => {
    const list = makeList();
    const onMove = vi.fn();
    let disabled = false;
    const controller = attachReorder(
      list,
      {
        onMove,
        get disabled() {
          return disabled;
        },
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    pointerDown(list);
    pointerMove();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(true);

    disabled = true;

    if (end === 'pointermove') {
      pointerMove();
    } else {
      pointerUp();
    }

    await flushMicrotasks();

    expect(onMove).not.toHaveBeenCalled();
    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(document.querySelector<HTMLElement>('.mndw-reorder-line')?.hidden).toBe(true);
    controller.detach();
  });
});

describe('disabled during a keyboard move', () => {
  it('cancels a keyboard move on a handle click (Space/Enter) when the getter turns true', () => {
    const list = makeButtonList();
    const messages: string[] = [];
    const onMove = vi.fn();
    let disabled = false;
    const controller = attachReorder(
      list,
      {
        onMove,
        get disabled() {
          return disabled;
        },
        announce: (text, kind) => messages.push(`${kind}:${text}`),
      },
    );
    const handle = requireHandle(list, 'b');

    activate(handle);
    pressKey(handle, 'ArrowDown');

    disabled = true;

    activate(handle);

    expect(onMove).not.toHaveBeenCalled();
    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(messages.at(-1)).toBe('canceled:B not moved');
    expect(document.activeElement).toBe(handle);
    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    controller.detach();
  });

  it('cancels a keyboard move on ArrowDown when the getter turns true', () => {
    const list = makeButtonList();
    const messages: string[] = [];
    const onMove = vi.fn();
    let disabled = false;
    const controller = attachReorder(
      list,
      {
        onMove,
        get disabled() {
          return disabled;
        },
        announce: (text, kind) => messages.push(`${kind}:${text}`),
      },
    );
    const handle = requireHandle(list, 'b');

    activate(handle);

    disabled = true;

    const event = pressKey(handle, 'ArrowDown');

    expect(event.defaultPrevented).toBe(true);
    expect(onMove).not.toHaveBeenCalled();
    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(messages.at(-1)).toBe('canceled:B not moved');
    expect(document.activeElement).toBe(handle);
    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    controller.detach();
  });
});

describe('disabled keyboard Escape', () => {
  it('prevents Escape from reaching the page when the getter turns true', () => {
    const list = makeButtonList();
    const messages: string[] = [];
    let disabled = false;
    const controller = attachReorder(
      list,
      {
        onMove: () => undefined,
        get disabled() {
          return disabled;
        },
        announce: (text, kind) => messages.push(`${kind}:${text}`),
      },
    );
    const handle = requireHandle(list, 'b');
    const bubbleKeydown = vi.fn();

    list.addEventListener('keydown', bubbleKeydown);
    activate(handle);

    disabled = true;

    const escape = pressKey(handle, 'Escape');

    list.removeEventListener('keydown', bubbleKeydown);

    expect(escape.defaultPrevented).toBe(true);
    expect(bubbleKeydown).not.toHaveBeenCalled();
    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(messages.at(-1)).toBe('canceled:B not moved');
    expect(document.activeElement).toBe(handle);
    controller.detach();
  });
});

describe('announcement callback', () => {
  it('uses the supplied announcement callback instead of creating a region', async () => {
    const list = makeList();
    const messages: string[] = [];
    const controller = attachReorder(
      list,
      {
        onMove: (move) => {
          const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
          const before = move.beforeId === null
            ? null
            : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

          if (row !== null) {
            list.insertBefore(row, before);
          }
        },
        announce: (text, kind) => messages.push(`${kind}:${text}`),
        labels: {moved: ({label, pos, total}) => `${label}:${pos}/${total}`},
      },
    );

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });

    const handle = list.querySelector<HTMLElement>('[data-mndw-reorder-id="c"] [data-mndw-reorder-handle]');

    handle?.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 0}));
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 10, clientY: 0}));
    await Promise.resolve();
    await Promise.resolve();

    expect(messages).toEqual(['moved:C:1/3']);
    expect(document.querySelector('[role="status"]')).toBeNull();
    controller.detach();
  });
});

describe('move acceptance', () => {
  it('focuses after an onMove rejection but does not announce a rejected move', async () => {
    const list = makeList();
    const onMove = vi.fn(() => false);
    const controller = attachReorder(list, {onMove});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    pointerDown(list);
    pointerMove();
    pointerUp();
    await flushMicrotasks();

    expect(onMove).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(findHandle(list));
    expect(document.querySelector('[role="status"]')?.textContent).toBe('');
    controller.detach();
  });

  it('waits for an async onMove result before focus and announcement', async () => {
    const list = makeList();
    let accept = (_accepted: boolean): void => undefined;
    const onMove = vi.fn((move: ReorderMove) => {
      const row = list.querySelector(`[data-mndw-reorder-id="${move.id}"]`);
      const before = move.beforeId === null ? null : list.querySelector(`[data-mndw-reorder-id="${move.beforeId}"]`);

      if (row !== null) {
        list.insertBefore(row, before);
        layoutReorderList(list);
      }

      return new Promise<boolean>((resolve) => {
        accept = resolve;
      });
    });
    const controller = attachReorder(list, {onMove});

    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    pointerDown(list);
    pointerMove();
    pointerUp();
    await flushMicrotasks();

    expect(onMove).toHaveBeenCalledOnce();
    expect(document.activeElement).not.toBe(findHandle(list));
    expect(document.querySelector('[role="status"]')?.textContent).toBe('');

    accept(true);
    await flushMicrotasks();

    expect(document.activeElement).toBe(findHandle(list));
    expect(document.querySelector('[role="status"]')?.textContent).toContain('C moved to position 1 of 3');
    controller.detach();
  });
});

describe('move error reporting', () => {
  it('rethrows an onMove error in a microtask after the pointer session is cleaned up', async () => {
    const list = makeList();
    const error = new Error('move failed');
    const queued: VoidFunction[] = [];
    const controller = attachReorder(
      list,
      {onMove: () => {
        throw error;
      }},
    );

    vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
      queued.push(callback);
    });
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });
    layoutReorderList(list, {top: 200});
    pointerDown(list, 'c', {clientY: 260});
    pointerMove({clientY: 200});
    pointerUp({clientY: 200});
    await flushMicrotasks();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(queued).toHaveLength(1);
    expect(() => queued[0]?.()).toThrow(error);
    controller.detach();
  });
});

describe('live region targets', () => {
  it('places its live region in the nearest dialog', () => {
    const dialog = document.createElement('dialog');
    const list = document.createElement('ul');

    dialog.append(list);
    document.body.append(dialog);

    const controller = attachReorder(list, {onMove: () => undefined});

    expect(dialog.querySelector('[role="status"]')).not.toBeNull();
    controller.detach();
  });

  it('places its live region in the list shadow root', () => {
    const host = document.createElement('div');
    const root = host.attachShadow({mode: 'open'});
    const list = document.createElement('ul');

    root.append(list);
    document.body.append(host);

    const controller = attachReorder(list, {onMove: () => undefined});

    expect(root.querySelector('[role="status"]')).not.toBeNull();
    controller.detach();
  });
});

describe('detached list cleanup', () => {
  it('cancels when the list is detached during a drag', async () => {
    const list = makeList();
    const onMove = vi.fn();
    const controller = attachReorder(list, {onMove});

    pointerDown(list);
    pointerMove();
    list.remove();
    await Promise.resolve();

    expect(list.hasAttribute('data-mndw-reorder-active')).toBe(false);
    expect(document.querySelector('.mndw-reorder-layer')).toBeNull();
    expect(onMove).not.toHaveBeenCalled();
    controller.detach();
  });
});
