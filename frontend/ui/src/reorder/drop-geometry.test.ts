// @vitest-environment happy-dom
import {afterEach, describe, expect, it} from 'vitest';
import {layoutReorderList} from '../testing/reorder.js';
import {readReorderEntries, reorderPlaces, resolveDrop} from './drop-geometry.js';

const makeList = (markup: string, top = 0): HTMLElement => {
  const list = document.createElement('ul');

  list.innerHTML = markup;

  document.body.append(list);
  layoutReorderList(list, {top});

  return list;
};

const leaf = (id: string): {id: string; isGroup: false} => {
  return {id, isGroup: false};
};

const sourceLayout = (): HTMLElement => {
  return makeList(`
    <li data-mndw-reorder-id="a"></li>
    <li data-mndw-reorder-id="b"></li>
    <li data-mndw-reorder-id="g">
      <div data-mndw-reorder-header></div>
      <ul data-mndw-reorder-container>
        <li data-mndw-reorder-id="c"></li>
        <li data-mndw-reorder-id="d"></li>
      </ul>
    </li>
    <li data-mndw-reorder-id="e"></li>
    <li data-mndw-reorder-id="h">
      <div data-mndw-reorder-header></div>
      <div data-mndw-reorder-container></div>
    </li>
    <li data-mndw-reorder-id="f"></li>
  `);
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('resolveDrop', () => {
  it('uses row middles and does not count the moved row in the destination index', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="a"></li><li data-mndw-reorder-id="b"></li><li data-mndw-reorder-id="c"></li>',
    );
    const entries = readReorderEntries(list);

    expect(resolveDrop({clientX: 100, clientY: 0}, entries, leaf('c'), 4)).toMatchObject({parentId: null, index: 0});
    expect(resolveDrop({clientX: 100, clientY: 35}, entries, leaf('a'), 4)).toMatchObject({parentId: null, index: 1});
    expect(resolveDrop({clientX: 100, clientY: 60}, entries, leaf('a'), 4)).toMatchObject({parentId: null, index: 2});
  });

  it('puts a row from outside into a group over its rows at the handle x', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li>'
        + '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li>'
        + '<li data-mndw-reorder-id="b"></li></ul></li>',
    );
    const target = resolveDrop({clientX: 5, clientY: 62}, readReorderEntries(list), leaf('f'), 4);

    expect(target).toMatchObject({parentId: 'g', index: 1, line: {top: 70, left: 24, right: 300}});
  });

  it('puts a row into an empty group wherever the pointer is across it, left of the note too', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li>'
        + '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<div data-mndw-reorder-container></div></li>',
    );
    const entries = readReorderEntries(list);

    expect(resolveDrop({clientX: 5, clientY: 60}, entries, leaf('f'), 4))
      .toMatchObject({parentId: 'g', index: 0, line: {top: 46, left: 24, right: 300}});
    expect(resolveDrop({clientX: 290, clientY: 64}, entries, leaf('f'), 4)?.parentId).toBe('g');
  });

  it('puts a row of a group right after it when the pointer is left of the group rows', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li></ul></li>'
        + '<li data-mndw-reorder-id="z"></li>',
    );
    const target = resolveDrop({clientX: 5, clientY: 40}, readReorderEntries(list), leaf('a'), 4);

    expect(target).toMatchObject({parentId: null, index: 1, line: {top: 46, left: 0, right: 300}});
  });
});

describe('keyboard own-place geometry', () => {
  it('draws the own place at the pointer drop line under the moved row', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="a"></li><li data-mndw-reorder-id="b"></li><li data-mndw-reorder-id="c"></li>',
    );
    const entries = readReorderEntries(list);
    const row = entries.find((entry) => entry.id === 'b');

    if (row === undefined) {
      throw new Error('Missing row b.');
    }

    const ownPlace = reorderPlaces(entries, 'b', 4).find((place) => {
      return place.parentId === null && place.index === 1;
    });
    const pointerPlace = resolveDrop(
      {clientX: row.rect.left + (row.rect.right - row.rect.left) / 2, clientY: row.rect.bottom},
      entries,
      leaf('b'),
      4,
    );

    expect(pointerPlace).toEqual({parentId: null, index: 1, line: {top: 46, left: 0, right: 300}});
    expect(ownPlace).toEqual(pointerPlace);
  });
});

describe('nested keyboard own-place geometry', () => {
  it('draws a nested own place at the pointer drop line under the moved row', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li>'
        + '<li data-mndw-reorder-id="b"></li></ul></li>',
    );
    const entries = readReorderEntries(list);
    const group = entries.find((entry) => entry.id === 'g')?.group;
    const row = group?.children.find((entry) => entry.id === 'b');

    if (group === undefined || row === undefined) {
      throw new Error('Missing group g or row b.');
    }

    const ownPlace = reorderPlaces(entries, 'b', 4).find((place) => {
      return place.parentId === 'g' && place.index === 1;
    });
    const pointerPlace = resolveDrop(
      {clientX: group.childrenLeft + 1, clientY: row.rect.bottom},
      entries,
      leaf('b'),
      4,
    );

    expect(pointerPlace?.parentId).toBe('g');
    expect(pointerPlace?.index).toBe(1);
    expect(ownPlace).toEqual(pointerPlace);
  });
});

describe('keyboard reorder places', () => {
  it('lists top-level and grouped insertions once in document order', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="a"></li>'
        + '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="b"></li>'
        + '<li data-mndw-reorder-id="c"></li></ul></li>'
        + '<li data-mndw-reorder-id="z"></li>',
    );
    const places = reorderPlaces(readReorderEntries(list), 'a', 4);

    expect(places.map(({parentId, index}) => [parentId, index])).toEqual([
      [null, 0],
      ['g', 0],
      ['g', 1],
      ['g', 2],
      [null, 1],
      [null, 2],
    ]);
    expect(places[1]?.line).toEqual({top: 46, left: 24, right: 300});
  });

  it('gives an empty group one destination and removes the dragged row from its source slots', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<div data-mndw-reorder-container></div></li>'
        + '<li data-mndw-reorder-id="a"></li>',
    );
    const places = reorderPlaces(readReorderEntries(list), 'a', 4);

    expect(places.filter((place) => place.parentId === 'g')).toHaveLength(1);
    expect(places.map(({parentId, index}) => [parentId, index])).toEqual([
      [null, 0],
      ['g', 0],
      [null, 1],
    ]);
  });

  it('does not give a group row destinations inside another group', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li></ul></li>'
        + '<li data-mndw-reorder-id="h"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="b"></li></ul></li>',
    );

    expect(reorderPlaces(readReorderEntries(list), 'g', 4).every((place) => place.parentId === null)).toBe(true);
  });
});

describe('source geometry slots', () => {
  it('uses the top-level slots from the a/b/g/e/h/f layout', () => {
    const list = sourceLayout();
    const entries = readReorderEntries(list);

    expect(resolveDrop({clientX: 100, clientY: -5}, entries, leaf('f'), 4)).toMatchObject({parentId: null, index: 0});
    expect(resolveDrop({clientX: 100, clientY: 26}, entries, leaf('f'), 4)).toMatchObject({parentId: null, index: 1});
    expect(resolveDrop({clientX: 100, clientY: 40}, entries, leaf('f'), 4)).toMatchObject({parentId: null, index: 2});
    expect(resolveDrop({clientX: 100, clientY: 52}, entries, leaf('f'), 4)).toMatchObject({parentId: null, index: 2});
    expect(resolveDrop({clientX: 100, clientY: 300}, entries, leaf('f'), 4)).toMatchObject({parentId: null, index: 5});
  });

  it('uses the group and empty-group slots from the a/b/g/e/h/f layout', () => {
    const entries = readReorderEntries(sourceLayout());

    expect(resolveDrop({clientX: 100, clientY: 62}, entries, leaf('f'), 4)).toMatchObject({parentId: 'g', index: 0});
    expect(resolveDrop({clientX: 100, clientY: 76}, entries, leaf('f'), 4)).toMatchObject({parentId: 'g', index: 0});
    expect(resolveDrop({clientX: 100, clientY: 100}, entries, leaf('f'), 4)).toMatchObject({parentId: 'g', index: 1});
    expect(resolveDrop({clientX: 100, clientY: 114}, entries, leaf('f'), 4)).toMatchObject({parentId: 'g', index: 2});
    expect(resolveDrop({clientX: 100, clientY: 160}, entries, leaf('f'), 4)).toMatchObject({parentId: 'h', index: 0});
    expect(resolveDrop({clientX: 100, clientY: 176}, entries, leaf('f'), 4)).toMatchObject({parentId: 'h', index: 0});
  });

  it('keeps the row own index when it is the dragged row', () => {
    const entries = readReorderEntries(sourceLayout());

    expect(resolveDrop({clientX: 100, clientY: 100}, entries, leaf('c'), 4)).toMatchObject({parentId: 'g', index: 0});
    expect(resolveDrop({clientX: 100, clientY: 114}, entries, leaf('c'), 4)).toMatchObject({parentId: 'g', index: 1});
    expect(resolveDrop({clientX: 100, clientY: 40}, entries, leaf('b'), 4)).toMatchObject({parentId: null, index: 1});
    expect(resolveDrop({clientX: 100, clientY: 300}, entries, leaf('b'), 4)).toMatchObject({parentId: null, index: 5});
  });

  it('moves a row out of its group onto the top level', () => {
    const entries = readReorderEntries(sourceLayout());

    expect(resolveDrop({clientX: 100, clientY: 26}, entries, leaf('c'), 4)).toMatchObject({parentId: null, index: 1});
  });

  it('never puts a group into another group', () => {
    const entries = readReorderEntries(sourceLayout());
    const dragged = {id: 'h', isGroup: true};

    expect(resolveDrop({clientX: 100, clientY: 76}, entries, dragged, 4)).toMatchObject({parentId: null, index: 2});
    expect(resolveDrop({clientX: 100, clientY: 114}, entries, dragged, 4)).toMatchObject({parentId: null, index: 3});
    expect(resolveDrop({clientX: 100, clientY: 176}, entries, dragged, 4)).toMatchObject({parentId: null, index: 4});
  });
});

describe('source line and direction rules', () => {
  it('draws lines between rows and at the rows’ own start edge', () => {
    const entries = readReorderEntries(sourceLayout());

    expect(resolveDrop({clientX: 100, clientY: 26}, entries, leaf('f'), 4)?.line)
      .toEqual({top: 22, left: 0, right: 300});
    expect(resolveDrop({clientX: 100, clientY: 100}, entries, leaf('f'), 4)?.line)
      .toEqual({top: 94, left: 24, right: 300});
  });

  it.each([
    ['end of group g at its row start edge', leaf('f'), 100, 114, {top: 118, left: 24, right: 300}],
    ['after group g at the list start edge', leaf('d'), 5, 80, {top: 118, left: 0, right: 300}],
    ['end of list below its last row', leaf('b'), 100, 300, {top: 214, left: 0, right: 300}],
  ])('draws the %s half a row gap below the block', (_name, dragged, clientX, clientY, line) => {
    const entries = readReorderEntries(sourceLayout());

    expect(resolveDrop({clientX, clientY}, entries, dragged, 4)?.line).toEqual(line);
  });

  it('keeps the last group end and after-group lines apart from its last row', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="x"></li><li data-mndw-reorder-id="y">'
        + '<div data-mndw-reorder-header></div><ul data-mndw-reorder-container>'
        + '<li data-mndw-reorder-id="z"></li></ul></li>',
    );
    const entries = readReorderEntries(list);

    expect(resolveDrop({clientX: 100, clientY: 66}, entries, leaf('x'), 4)?.line)
      .toEqual({top: 70, left: 24, right: 300});
    expect(resolveDrop({clientX: 5, clientY: 60}, entries, leaf('z'), 4)?.line)
      .toEqual({top: 70, left: 0, right: 300});
  });

  it('lets a grouped row leave from the right start edge in RTL', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li><li data-mndw-reorder-id="g">'
        + '<div data-mndw-reorder-header></div><ul data-mndw-reorder-container>'
        + '<li data-mndw-reorder-id="a"></li><li data-mndw-reorder-id="b"></li></ul></li>'
        + '<li data-mndw-reorder-id="z"></li>',
    );
    const container = list.querySelector<HTMLElement>('[data-mndw-reorder-container]');
    const a = list.querySelector<HTMLElement>('[data-mndw-reorder-id="a"]');
    const b = list.querySelector<HTMLElement>('[data-mndw-reorder-id="b"]');

    list.style.direction = 'rtl';

    for (
      const [element, top, bottom, left, right] of [
        [container, 48, 92, 0, 276],
        [a, 48, 68, 0, 276],
        [b, 72, 92, 0, 276],
      ] as const
    ) {
      if (element !== null) {
        Object.defineProperty(
          element,
          'getBoundingClientRect',
          {
            configurable: true,
            value: () => ({top, bottom, left, right, width: right - left, height: bottom - top} as DOMRect),
          },
        );
      }
    }

    const target = resolveDrop({clientX: 290, clientY: 80}, readReorderEntries(list), leaf('a'), 4);

    expect(target).toMatchObject({parentId: null, index: 2, line: {top: 94, left: 0, right: 300}});
  });
});

describe('container gap measurement', () => {
  it('uses measured row spacing for a populated container instead of its row-gap fallback', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li><li data-mndw-reorder-id="g">'
        + '<div data-mndw-reorder-header></div><ul data-mndw-reorder-container>'
        + '<li data-mndw-reorder-id="a"></li><li data-mndw-reorder-id="b"></li></ul></li>',
    );
    const group = list.querySelector<HTMLElement>('[data-mndw-reorder-id="g"]');
    const container = list.querySelector<HTMLElement>('[data-mndw-reorder-container]');
    const b = list.querySelector<HTMLElement>('[data-mndw-reorder-id="b"]');

    if (group !== null) {
      Object.defineProperty(
        group,
        'getBoundingClientRect',
        {
          configurable: true,
          value: () => ({top: 24, bottom: 108, left: 0, right: 300, width: 300, height: 84} as DOMRect),
        },
      );
    }

    if (container !== null) {
      container.style.rowGap = '4px';

      Object.defineProperty(
        container,
        'getBoundingClientRect',
        {
          configurable: true,
          value: () => ({top: 48, bottom: 108, left: 24, right: 300, width: 276, height: 60} as DOMRect),
        },
      );
    }

    if (b !== null) {
      Object.defineProperty(
        b,
        'getBoundingClientRect',
        {
          configurable: true,
          value: () => ({top: 88, bottom: 108, left: 24, right: 300, width: 276, height: 20} as DOMRect),
        },
      );
    }

    const target = resolveDrop({clientX: 5, clientY: 106}, readReorderEntries(list), leaf('f'), 4);

    expect(target?.line.top).toBe(118);
  });

  it('uses row-gap when a container has fewer than two rows', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li></ul></li>',
    );
    const container = list.querySelector<HTMLElement>('[data-mndw-reorder-container]');

    if (container !== null) {
      container.style.rowGap = '12px';
    }

    const target = resolveDrop({clientX: 100, clientY: 40}, readReorderEntries(list), leaf('a'), 4);

    expect(target?.line.top).toBe(50);
  });
});

describe('group line placement', () => {
  it.each([
    ['an empty group', '<div data-mndw-reorder-container></div>', 46],
    ['a group with rows', '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li></ul>', 46],
  ])('draws the first place of %s in the gap under its header', (_name, content, top) => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li><li data-mndw-reorder-id="g">'
        + `<div data-mndw-reorder-header></div>${content}</li>`,
    );
    const target = resolveDrop({clientX: 100, clientY: 50}, readReorderEntries(list), leaf('f'), 4);

    expect(target?.line).toEqual({top, left: 24, right: 300});
  });

  it('draws the end of a group and the place after it half a gap below the block', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li></ul></li>',
    );
    const entries = readReorderEntries(list);
    const endOfGroup = resolveDrop({clientX: 100, clientY: 40}, entries, leaf('a'), 4);
    const afterGroup = resolveDrop({clientX: 5, clientY: 40}, entries, leaf('a'), 4);

    expect(endOfGroup?.line).toEqual({top: 46, left: 24, right: 300});
    expect(afterGroup?.line).toEqual({top: 46, left: 0, right: 300});
  });

  it('keeps the end-of-group and after-group lines aligned when another row follows', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="g"><div data-mndw-reorder-header></div>'
        + '<ul data-mndw-reorder-container><li data-mndw-reorder-id="a"></li></ul></li>'
        + '<li data-mndw-reorder-id="z"></li>',
    );
    const entries = readReorderEntries(list);
    const endOfGroup = resolveDrop({clientX: 100, clientY: 40}, entries, leaf('a'), 4);
    const afterGroup = resolveDrop({clientX: 5, clientY: 40}, entries, leaf('a'), 4);

    expect(endOfGroup?.line.top).toBe(46);
    expect(afterGroup?.line.top).toBe(46);
    expect(endOfGroup?.line.left).toBe(24);
    expect(afterGroup?.line.left).toBe(0);
  });
});

describe('block and direction cases', () => {
  it('measures a row and its associated detail as one block', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="a"></li><li data-mndw-reorder-with="a"></li>'
        + '<li data-mndw-reorder-id="b"></li>',
    );
    const target = resolveDrop({clientX: 10, clientY: 30}, readReorderEntries(list), leaf('b'), 4);

    expect(target?.line.top).toBe(42);
    expect(target?.index).toBe(1);
  });

  it('does not use a group whose container has no visible rectangle as a drop target', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li><li data-mndw-reorder-id="g">'
        + '<div data-mndw-reorder-header></div><ul data-mndw-reorder-container></ul></li>',
    );
    const container = list.querySelector('[data-mndw-reorder-container]');

    if (container !== null) {
      Object.defineProperty(
        container,
        'getBoundingClientRect',
        {
          configurable: true,
          value: () => ({top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0} as DOMRect),
        },
      );
      Object.defineProperty(
        container,
        'getClientRects',
        {
          configurable: true,
          value: () => [],
        },
      );
    }

    expect(resolveDrop({clientX: 100, clientY: 60}, readReorderEntries(list), leaf('f'), 4)?.parentId).toBeNull();
  });

  it('keeps a visible zero-height empty container as a group drop target', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li><li data-mndw-reorder-id="g">'
        + '<div data-mndw-reorder-header></div><ul data-mndw-reorder-container></ul></li>',
    );
    const container = list.querySelector<HTMLElement>('[data-mndw-reorder-container]');

    if (container !== null) {
      Object.defineProperty(
        container,
        'getBoundingClientRect',
        {
          configurable: true,
          value: () => ({top: 48, bottom: 48, left: 24, right: 300, width: 276, height: 0} as DOMRect),
        },
      );
      Object.defineProperty(
        container,
        'getClientRects',
        {
          configurable: true,
          value: () => [{top: 48, bottom: 48, left: 24, right: 300, width: 276, height: 0} as DOMRect],
        },
      );
    }

    expect(resolveDrop({clientX: 100, clientY: 50}, readReorderEntries(list), leaf('f'), 4)?.parentId).toBe('g');
  });

  it('uses the right edge as the start side in a right-to-left group', () => {
    const list = makeList(
      '<li data-mndw-reorder-id="f"></li><li data-mndw-reorder-id="g">'
        + '<div data-mndw-reorder-header></div><ul data-mndw-reorder-container>'
        + '<li data-mndw-reorder-id="a"></li></ul></li>',
    );

    list.style.direction = 'rtl';

    expect(resolveDrop({clientX: 100, clientY: 50}, readReorderEntries(list), leaf('f'), 4)?.line)
      .toEqual({top: 46, left: 0, right: 300});
  });

  it('has no place to drop on an empty list', () => {
    expect(resolveDrop({clientX: 0, clientY: 0}, [], leaf('a'))).toBeUndefined();
  });
});
