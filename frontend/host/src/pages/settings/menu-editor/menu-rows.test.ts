import {describe, expect, it} from 'vitest';
import {type MenuAvailableItem, type MenuLayoutV1, resolveMenu} from '../../../layout/menu/menu-layout.js';
import {type RowLocation, canMoveDown, canMoveUp, locateRow, menuCounts, moveTargets} from './menu-rows.js';

const AVAILABLE = [
  {id: 'host:dashboard', label: 'Dashboard'},
  {id: 'plugin:backup', label: 'Backup'},
];

const LAYOUT: MenuLayoutV1 = {
  version: 1,
  items: [
    {
      kind: 'item',
      id: 'host:dashboard',
    },
    {
      kind: 'group',
      id: 'g-net',
      title: 'Network',
      items: [{kind: 'item', id: 'plugin:backup'}, {kind: 'separator', id: 's-in'}],
    },
    {
      kind: 'group',
      id: 'g-tools',
      title: 'Tools',
      items: [],
    },
  ],
};

const rows = resolveMenu(LAYOUT, AVAILABLE, new Set());

const at = (id: string): RowLocation<MenuAvailableItem> => {
  const location = locateRow(rows, id);

  if (location === undefined) {
    throw new Error(`no row ${id}`);
  }

  return location;
};

describe('menu rows', () => {
  it('finds a row at the top level or in a group, counting every listed row of its container', () => {
    expect(locateRow(rows, 'g-tools')).toMatchObject({parent: null, index: 2, count: 3});
    expect(locateRow(rows, 's-in')).toMatchObject({parent: {id: 'g-net'}, index: 1, count: 2});
    expect(locateRow(rows, 'plugin:missing')).toBeUndefined();
  });

  it('lets a row inside a group go either way and stops the top level at its ends', () => {
    const locations = [at('host:dashboard'), at('g-tools'), at('plugin:backup')];

    expect(locations.map((location) => [canMoveUp(location), canMoveDown(location)])).toEqual([
      [false, true],
      [true, false],
      [true, true],
    ]);
  });

  it('offers the top level only to a row in a group and never the row\'s own group', () => {
    const titles = (id: string): Array<string | null> => {
      return moveTargets(rows, at(id)).map((target) => target.title ?? null);
    };

    expect(titles('host:dashboard')).toEqual(['Network', 'Tools']);
    expect(titles('plugin:backup')).toEqual([null, 'Tools']);
    expect(titles('g-net')).toEqual([]);
  });

  it('counts groups and entries as the limits do', () => {
    expect(menuCounts(LAYOUT)).toEqual({groups: 2, entries: 3});
  });
});
