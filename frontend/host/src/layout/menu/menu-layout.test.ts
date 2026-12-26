import {describe, expect, it} from 'vitest';
import {
  MENU_LIMITS,
  MENU_SETTINGS_ID,
  type MenuAvailableItem,
  type MenuGroup,
  type MenuGroupEntry,
  type MenuLayoutV1,
  type MenuTopEntry,
  type ResolvedEntry,
  addGroup,
  addSeparator,
  checkGroupTitle,
  defaultMenuLayout,
  deleteGroup,
  deleteRow,
  dropIconRef,
  hiddenIds,
  layoutsEqual,
  locateEntry,
  menuLayoutSchema,
  moveDown,
  moveTo,
  moveToIndex,
  moveUp,
  newMenuId,
  normalizeMenuLayout,
  pruneDeleted,
  reconcileMenuLayout,
  resolveMenu,
  updateGroup,
} from './menu-layout.js';

const item = (name: string): MenuTopEntry & {kind: 'item'} => ({kind: 'item', id: `plugin:${name}`});

const sep = (name: string): MenuTopEntry & {kind: 'separator'} => ({kind: 'separator', id: `s-${name}`});

const group = (name: string, items: MenuGroupEntry[] = [], icon?: string): MenuGroup => {
  return {kind: 'group', id: `g-${name}`, title: name.toUpperCase(), ...(icon === undefined ? {} : {icon}), items};
};

const layout = (...items: MenuTopEntry[]): MenuLayoutV1 => ({version: 1, items});

/** Modules run in strict mode, so an operation that writes into a frozen input throws and fails its test. */
const deepFreeze = <T extends object>(value: T): T => {
  Object.values(value).forEach((child) => {
    if (typeof child === 'object' && child !== null) {
      deepFreeze(child);
    }
  });

  return Object.freeze(value);
};

/** `a b [g: c d] e` style text for assertions. */
const shape = (value: MenuLayoutV1): string => {
  const text = (entry: MenuTopEntry): string => {
    if (entry.kind === 'group') {
      return `[${entry.id.slice(2)}: ${entry.items.map(text).join(' ')}]`;
    }

    return entry.kind === 'separator' ? `-${entry.id.slice(2)}` : entry.id.replace('plugin:', '');
  };

  return value.items.map(text).join(' ');
};

const available = (...names: string[]): MenuAvailableItem[] => {
  return names.map((name) => ({id: name.includes(':') ? name : `plugin:${name}`, label: name}));
};

// The helpers sit outside `describe` so the cases stay readable.
const resolve = (value: MenuLayoutV1, names: string[], icons: string[] = []): ResolvedEntry<MenuAvailableItem>[] => {
  return resolveMenu(value, available(...names), new Set(icons));
};

/** The plugins a layout mentions, minus the ones named `off*`: available exactly as the layout has them. */
const namesIn = (value: MenuLayoutV1): string[] => {
  const ids = value.items.flatMap((entry) => entry.kind === 'group' ? entry.items : [entry]);

  return ids.filter((entry) => entry.kind === 'item').map(({id}) => id.slice('plugin:'.length))
    .filter((name) => !name.startsWith('off'));
};

/** `a -x b` where a separator shows as `-x` when drawn and `~x` when not. */
const drawn = (rows: ResolvedEntry<MenuAvailableItem>[]): string => {
  const text = (row: ResolvedEntry<MenuAvailableItem>): string => {
    if (row.kind === 'group') {
      return `${row.drawn ? '' : '!'}[${row.id.slice(2)}: ${row.items.map(text).join(' ')}]`;
    }

    if (row.kind === 'separator') {
      return `${row.drawn ? '-' : '~'}${row.id.slice(2)}`;
    }

    return `${row.item.label}${row.stored ? '' : '*'}`;
  };

  return rows.map(text).join(' ');
};

describe('menuLayoutSchema', () => {
  it('accepts every kind and field the daemon stores', () => {
    const stored = layout(
      {kind: 'item', id: 'host:dashboard'},
      sep('default'),
      group('net', [item('wifi'), sep('x1')], 'wifi'),
      group('up', [], 'upload:0123456789ab'),
    );

    expect(menuLayoutSchema.parse(stored)).toEqual(stored);
  });

  it.each([
    ['an unknown field', {...layout(), extra: 1}],
    ['a version other than 1', {version: 2, items: []}],
    ['host:settings', layout({kind: 'item', id: 'host:settings'})],
    ['a plugin id with upper case', layout({kind: 'item', id: 'plugin:Wifi'})],
    ['a plugin id over the length limit', layout({kind: 'item', id: `plugin:${'a'.repeat(MENU_LIMITS.maxIdLength)}`})],
    ['a group inside a group', layout(group('a', [group('b')] as unknown as MenuGroupEntry[]))],
    ['a title with spaces around it', layout({...group('a'), title: ' A '})],
    ['an empty title', layout({...group('a'), title: ''})],
    ['a title over 40 characters', layout({...group('a'), title: 'x'.repeat(41)})],
    ['a title with a control character', layout({...group('a'), title: 'A\nB'})],
    ['an icon that is neither a name nor an upload', layout(group('a', [], 'upload:XYZ'))],
    ['a duplicate id across levels', layout(item('a'), group('g', [item('a')]))],
    [
      'more groups than allowed',
      layout(...Array.from({length: MENU_LIMITS.maxGroups + 1}, (_, index) => group(`a${index}`))),
    ],
    [
      'more entries than allowed',
      layout(...Array.from({length: MENU_LIMITS.maxEntries + 1}, (_, index) => item(`a${index}`))),
    ],
  ])('refuses %s', (_name, value) => {
    expect(menuLayoutSchema.safeParse(value).success).toBe(false);
  });

  it('counts items and separators at every level as entries and groups only as groups', () => {
    // 32 groups with 3 children each and 32 top-level entries: 128 entries, 32 groups.
    const filled = (extraChildren: number): MenuLayoutV1 => {
      const groups = Array.from(
        {length: MENU_LIMITS.maxGroups},
        (_, index) => {
          const count = 3 + (index === 0 ? extraChildren : 0);

          return group(`a${index}`, Array.from({length: count}, (_unused, child) => item(`c${index}x${child}`)));
        },
      );
      const top = Array.from({length: MENU_LIMITS.maxGroups}, (_, index) => sep(`t${index}`));

      return layout(...groups, ...top);
    };

    expect(menuLayoutSchema.safeParse(filled(0)).success).toBe(true);
    expect(menuLayoutSchema.safeParse(filled(1)).success).toBe(false);
  });

  it('counts a title in Unicode code points, not UTF-16 units', () => {
    const emoji = '😀'.repeat(MENU_LIMITS.maxTitleLength);

    expect(menuLayoutSchema.safeParse(layout({...group('a'), title: emoji})).success).toBe(true);
    expect(checkGroupTitle(`${emoji}x`)).toEqual({ok: false, problem: 'too-long'});
  });
});

describe('checkGroupTitle', () => {
  it('trims and names the problem', () => {
    expect(checkGroupTitle('  Net  ')).toEqual({ok: true, title: 'Net'});
    expect(checkGroupTitle('   ')).toEqual({ok: false, problem: 'empty'});
    expect(checkGroupTitle('a\u0007b')).toEqual({ok: false, problem: 'control-characters'});
    // A lone surrogate would come back from the daemon as another text; a surrogate pair is one character.
    expect(checkGroupTitle('Net\ud800work')).toEqual({ok: false, problem: 'malformed'});
    expect(checkGroupTitle('Net\ud83d\ude00work')).toEqual({ok: true, title: 'Net\ud83d\ude00work'});
  });
});

describe('newMenuId', () => {
  it('makes a prefixed 8-character base36 id that the schema accepts', () => {
    const id = newMenuId('group', () => 0.999);

    expect(id).toMatch(/^g-[a-z0-9]{8}$/);
    expect(newMenuId('separator')).toMatch(/^s-[a-z0-9]{8}$/);
    expect(menuLayoutSchema.safeParse(layout({kind: 'group', id, title: 'T', items: []})).success).toBe(true);
  });
});

describe('defaultMenuLayout', () => {
  it('is Dashboard, Entware, the default separator, then the plugins by label', () => {
    const value = defaultMenuLayout([
      ...available('zeta', 'alpha'),
      {id: 'host:packages', label: 'Entware'},
      {id: 'host:dashboard', label: 'Dashboard'},
    ]);

    expect(shape(value)).toBe('host:dashboard host:packages -default alpha zeta');
    expect(menuLayoutSchema.safeParse(value).success).toBe(true);
  });
});

describe('normalizeMenuLayout', () => {
  it('drops duplicates, bad ids and entries over the limits, and trims titles', () => {
    const many = Array.from({length: MENU_LIMITS.maxEntries}, (_, index) => item(`p${index}`));
    const value = normalizeMenuLayout(layout(
      item('a'),
      item('a'),
      {kind: 'item', id: 'host:settings'},
      {...group('x', [item('a'), item('b')]), title: '  X  '},
      ...many,
    ));

    expect(shape(value).startsWith('a [x: b] p0 p1')).toBe(true);
    expect(value.items[1]).toMatchObject({title: 'X'});
    expect(menuLayoutSchema.safeParse(value).success).toBe(true);
  });

  it('keeps the children of a group whose title is bad, in its place', () => {
    const value = normalizeMenuLayout(layout(item('a'), {...group('x', [item('b')]), title: ' '}, item('c')));

    expect(shape(value)).toBe('a b c');
  });

  it('hands the children up of a group dropped for its id or the group limit, separators included', () => {
    const groups = Array.from({length: MENU_LIMITS.maxGroups}, (_, index) => group(`a${index}`));
    const value = normalizeMenuLayout(layout(
      item('a'),
      group('first', [item('b')]),
      {...group('second', [item('c'), sep('x')]), id: 'g-first'},
      {...group('third', [item('d')]), id: 'bad id'},
      ...groups,
      group('over', [item('e'), sep('y')]),
    ));

    expect(shape(value).startsWith('a [first: b] c -x d ')).toBe(true);
    expect(shape(value).endsWith('e -y')).toBe(true);
  });

  it('drops an entry of an unknown kind instead of making it a separator', () => {
    const odd = {kind: 'spacer', id: 's-q'} as unknown as MenuTopEntry;
    const inGroup = {kind: 'spacer', id: 's-r'} as unknown as MenuGroupEntry;

    expect(shape(normalizeMenuLayout(layout(item('a'), odd, group('g', [inGroup, item('b')]))))).toBe('a [g: b]');
  });

  it('drops groups over the group limit and a bad icon reference', () => {
    const groups = Array.from({length: MENU_LIMITS.maxGroups + 1}, (_, index) => group(`a${index}`));
    const value = normalizeMenuLayout(layout(...groups, group('z', [], 'Bad Icon')));

    expect(value.items).toHaveLength(MENU_LIMITS.maxGroups);
    expect(normalizeMenuLayout(layout(group('z', [], 'Bad Icon'))).items[0]).not.toHaveProperty('icon');
  });
});

describe('reconcileMenuLayout and pruneDeleted', () => {
  it('appends new plugins at the end of the top level, once, in label order', () => {
    const value = layout(item('a'), group('g', [item('b')]));
    const next = reconcileMenuLayout(value, available('a', 'b', 'd', 'c'));

    expect(shape(next)).toBe('a [g: b] c d');
    expect(reconcileMenuLayout(next, available('a', 'b', 'c', 'd'))).toBe(next);
  });

  it('does not store an item the stored format cannot hold', () => {
    const long = {id: `plugin:${'a'.repeat(MENU_LIMITS.maxIdLength)}`, label: 'long'};
    const value = layout(item('a'));

    expect(reconcileMenuLayout(value, [long])).toBe(value);
  });

  it('does not store a new item when the menu is full', () => {
    const full = layout(...Array.from({length: MENU_LIMITS.maxEntries}, (_, index) => item(`a${index}`)));

    expect(reconcileMenuLayout(full, [...available(...namesIn(full)), ...available('new')])).toBe(full);
  });

  it('drops plugins that are not installed any more, from groups too, and keeps host items', () => {
    const value = layout(
      {kind: 'item', id: 'host:dashboard'},
      item('gone'),
      group('g', [item('gone'), item('kept')]),
    );
    const next = pruneDeleted(value, new Set(['plugin:kept']));

    expect(shape(next)).toBe('host:dashboard [g: kept]');
    expect(pruneDeleted(next, new Set(['plugin:kept']))).toBe(next);
  });
});

describe('moving rows', () => {
  const base = deepFreeze(layout(item('a'), item('b'), group('g', [item('c'), item('d')]), item('e')));

  it('swaps with the neighbor inside its container', () => {
    expect(shape(moveUp(base, 'plugin:b'))).toBe('b a [g: c d] e');
    expect(shape(moveDown(base, 'plugin:c'))).toBe('a b [g: d c] e');
  });

  it('does nothing at the first and the last position of the top level', () => {
    expect(moveUp(base, 'plugin:a')).toBe(base);
    expect(moveDown(base, 'plugin:e')).toBe(base);
    expect(moveUp(base, 'plugin:unknown')).toBe(base);
  });

  it('lets the edge row of a group leave it, next to the group', () => {
    expect(shape(moveUp(base, 'plugin:c'))).toBe('a b c [g: d] e');
    expect(shape(moveDown(base, 'plugin:d'))).toBe('a b [g: c] d e');
  });

  it('jumps a top-level row over a whole group, and moves a group with its items', () => {
    expect(shape(moveDown(base, 'plugin:b'))).toBe('a [g: c d] b e');
    expect(shape(moveUp(base, 'plugin:e'))).toBe('a b e [g: c d]');
    expect(shape(moveUp(base, 'g-g'))).toBe('a [g: c d] b e');
    expect(shape(moveDown(base, 'g-g'))).toBe('a b e [g: c d]');
  });

  it('moves a separator like an item, into a group too', () => {
    const value = layout(item('a'), sep('x'), group('g', [item('c')]));

    expect(shape(moveUp(value, 's-x'))).toBe('-x a [g: c]');
    expect(shape(moveTo(value, 's-x', 'g-g'))).toBe('a [g: c -x]');
  });

  it('sends a row to the end of the top level or of a group, and refuses a group inside a group', () => {
    expect(shape(moveTo(base, 'plugin:a', 'g-g'))).toBe('b [g: c d a] e');
    expect(shape(moveTo(base, 'plugin:c', null))).toBe('a b [g: d] e c');
    expect(moveTo(base, 'g-g', 'g-g')).toBe(base);
    expect(shape(moveTo(layout(group('p'), group('q')), 'g-p', 'g-q'))).toBe('[p: ] [q: ]');
    expect(moveTo(base, 'plugin:a', 'g-none')).toBe(base);
  });

  it('puts a dragged row at a position of a container, counted without the row', () => {
    expect(shape(moveToIndex(base, 'plugin:a', 'g-g', 1))).toBe('b [g: c a d] e');
    expect(shape(moveToIndex(base, 'plugin:e', null, 0))).toBe('e a b [g: c d]');
    expect(shape(moveToIndex(base, 'plugin:a', null, 99))).toBe('b [g: c d] e a');
    expect(shape(moveToIndex(base, 'plugin:a', 'g-g', -3))).toBe('b [g: a c d] e');
    expect(moveToIndex(base, 'plugin:b', null, 1)).toBe(base);
  });

  it('steps over unavailable items and keeps their entries where they are', () => {
    const value = layout(item('a'), item('hidden'), item('b'), group('g', [item('hidden2'), item('c')]));
    const unavailable = new Set(['plugin:hidden', 'plugin:hidden2']);

    expect(shape(moveUp(value, 'plugin:b', unavailable))).toBe('b a hidden [g: hidden2 c]');
    expect(shape(moveDown(value, 'plugin:a', unavailable))).toBe('hidden b a [g: hidden2 c]');
    expect(shape(moveUp(value, 'plugin:c', unavailable))).toBe('a hidden b c [g: hidden2]');
    expect(locateEntry(value, 'plugin:c', unavailable)).toEqual({parentId: 'g-g', index: 0, count: 1});
    expect(locateEntry(value, 'plugin:hidden', unavailable)).toBeUndefined();
  });

  it('hides exactly the rows resolveMenu leaves out, also a deleted plugin that is not pruned yet', () => {
    const value = layout(item('a'), item('deleted'), item('b'), group('g', [item('late'), item('c')]));
    const listed = available('a', 'b', 'c');
    const hidden = hiddenIds(value, listed);

    expect([...hidden].sort()).toEqual(['plugin:deleted', 'plugin:late']);
    expect(shape(moveUp(value, 'plugin:b'))).toBe('a b deleted [g: late c]');
    expect(shape(moveUp(value, 'plugin:b', hidden))).toBe('b a deleted [g: late c]');
    expect(drawn(resolveMenu(moveUp(value, 'plugin:b', hidden), listed, new Set()))).toBe('b a [g: c]');
  });
});

describe('groups and separators', () => {
  const base = deepFreeze(layout(item('a'), group('g', [item('c'), sep('x'), item('d')], 'wifi'), item('e')));

  it('adds a group at the end with a trimmed title and a valid icon only', () => {
    const next = addGroup(base, 'g-new', {title: ' New ', icon: 'upload:0123456789ab'});

    expect(next.items.at(-1)).toEqual({kind: 'group', id: 'g-new', title: 'New', icon: 'upload:0123456789ab',
      items: []});
    expect(addGroup(base, 'g-new', {title: 'N', icon: 'Bad Icon'}).items.at(-1)).not.toHaveProperty('icon');
  });

  it.each([
    ['an empty title', 'g-new', ' '],
    ['a used id', 'g-g', 'T'],
    ['a malformed id', 'new', 'T'],
  ])('refuses a group with %s', (_name, id, title) => {
    expect(addGroup(base, id, {title})).toBe(base);
  });

  it('refuses a group over the group limit and a separator over the entry limit', () => {
    const groups = layout(...Array.from({length: MENU_LIMITS.maxGroups}, (_, index) => group(`a${index}`)));
    const entries = layout(...Array.from({length: MENU_LIMITS.maxEntries}, (_, index) => item(`a${index}`)));

    expect(addGroup(groups, 'g-more', {title: 'T'})).toBe(groups);
    expect(addSeparator(entries, 's-more')).toBe(entries);
  });

  it('renames a group and replaces or clears its icon; no change returns the same layout', () => {
    expect(updateGroup(base, 'g-g', {title: 'Renamed', icon: 'globe'}).items[1]).toMatchObject({
      title: 'Renamed',
      icon: 'globe',
    });
    expect(updateGroup(base, 'g-g', {title: 'G'}).items[1]).not.toHaveProperty('icon');
    expect(updateGroup(base, 'g-g', {title: 'G', icon: 'wifi'})).toBe(base);
    expect(updateGroup(base, 'g-g', {title: ''})).toBe(base);
    expect(updateGroup(base, 'plugin:a', {title: 'T'})).toBe(base);
  });

  it('deletes a group and puts its items and separators in its place, in order', () => {
    expect(shape(deleteGroup(base, 'g-g'))).toBe('a c -x d e');
    expect(deleteGroup(base, 'plugin:a')).toBe(base);
  });

  it('adds a separator at the end of the top level and deletes only separators', () => {
    expect(shape(addSeparator(base, 's-new'))).toBe('a [g: c -x d] e -new');
    expect(addSeparator(base, 's-x')).toBe(base);
    expect(shape(deleteRow(base, 's-x'))).toBe('a [g: c d] e');
    expect(deleteRow(base, 'plugin:a')).toBe(base);
    expect(deleteRow(base, 'g-g')).toBe(base);
  });

  it('clears one icon reference from the groups that use it and nothing else', () => {
    const value = layout(group('a', [], 'upload:0123456789ab'), group('b', [], 'wifi'));
    const next = dropIconRef(value, 'upload:0123456789ab');

    expect(next.items[0]).toEqual({kind: 'group', id: 'g-a', title: 'A', items: []});
    expect(next.items[1]).toBe(value.items[1]);
    expect(dropIconRef(next, 'upload:0123456789ab')).toBe(next);
  });
});

describe('edit operations', () => {
  const base = deepFreeze(
    layout(item('a'), item('b'), group('g', [item('c'), sep('x'), item('d')], 'wifi'), item('e')),
  );

  it('do not change the layout they are given, whichever operation runs', () => {
    const hidden = new Set(['plugin:c']);

    moveUp(base, 'plugin:c', hidden);
    moveUp(base, 'plugin:b');
    moveDown(base, 'plugin:d');
    moveTo(base, 'plugin:a', 'g-g');
    moveToIndex(base, 'plugin:e', 'g-g', 1);
    addGroup(base, 'g-new', {title: 'New', icon: 'globe'});
    updateGroup(base, 'g-g', {title: 'Renamed'});
    deleteGroup(base, 'g-g');
    addSeparator(base, 's-new');
    deleteRow(base, 's-x');
    dropIconRef(base, 'wifi');
    pruneDeleted(base, new Set(['plugin:a']));
    reconcileMenuLayout(base, available('a', 'new'));
    normalizeMenuLayout(base);
  });
});

describe('layoutsEqual', () => {
  it('compares by value, treats an absent icon as undefined, and null only equals null', () => {
    expect(layoutsEqual(layout(group('a', [item('b')])), layout(group('a', [item('b')])))).toBe(true);
    expect(layoutsEqual(layout(group('a', [], 'wifi')), layout(group('a')))).toBe(false);
    expect(layoutsEqual(layout(item('a')), layout(item('b')))).toBe(false);
    expect(layoutsEqual(null, null)).toBe(true);
    expect(layoutsEqual(null, layout())).toBe(false);
  });
});

describe('resolveMenu', () => {
  it('leaves out unavailable items and appends available ones the layout lacks', () => {
    expect(drawn(resolve(layout(item('a'), item('off'), item('b')), ['a', 'b', 'new']))).toBe('a b new');
  });

  it('flags an item the layout cannot hold, and still draws it last', () => {
    const long = `plugin:${'a'.repeat(MENU_LIMITS.maxIdLength)}`;
    const rows = resolveMenu(layout(item('a')), [...available('a'), {id: long, label: 'long'}], new Set());

    expect(drawn(rows)).toBe('a long*');
  });

  it.each([
    ['first in its container', ['~x a b'], layout(sep('x'), item('a'), item('b'))],
    ['last in its container', ['a b ~x'], layout(item('a'), item('b'), sep('x'))],
    ['between two items', ['a -x b'], layout(item('a'), sep('x'), item('b'))],
    ['the second of two in a row', ['a -x ~y b'], layout(item('a'), sep('x'), sep('y'), item('b'))],
    ['before an empty group at the end', ['a ~x ![g: ]'], layout(item('a'), sep('x'), group('g'))],
    ['after an empty group at the end', ['a ![g: ] ~x'], layout(item('a'), group('g'), sep('x'))],
    ['around an empty group between two items', ['a -x ![g: ] b'], layout(item('a'), sep('x'), group('g'), item('b'))],
    [
      'after an empty group that follows an item',
      ['a ![g: ] -x b'],
      layout(item('a'), group('g'), sep('x'), item('b')),
    ],
    ['between an item and a drawn group', ['a -x [g: c]'], layout(item('a'), sep('x'), group('g', [item('c')]))],
    ['with only unavailable items after it', ['a ~x'], layout(item('a'), sep('x'), item('off'))],
  ])('draws a separator %s as expected', (_name, [expected], value) => {
    expect(drawn(resolve(value, namesIn(value)))).toBe(expected);
  });

  it('judges a separator inside a group within the group alone', () => {
    const value = layout(group('g', [sep('x'), item('a'), sep('y'), item('b'), sep('z')]));

    expect(drawn(resolve(value, ['a', 'b']))).toBe('[g: ~x a -y b ~z]');
  });

  it('draws the default separator only when plugins follow it', () => {
    const host = [{id: 'host:dashboard', label: 'Dashboard'}, {id: 'host:packages', label: 'Entware'}];
    const withPlugin = [...host, ...available('wifi')];

    expect(drawn(resolveMenu(defaultMenuLayout(host), host, new Set()))).toBe('Dashboard Entware ~default');
    expect(drawn(resolveMenu(defaultMenuLayout(withPlugin), withPlugin, new Set()))).toBe(
      'Dashboard Entware -default wifi',
    );
  });

  it('does not draw a group whose items are all unavailable, but still lists it', () => {
    const rows = resolve(layout(item('a'), group('g', [item('off')])), ['a']);

    expect(drawn(rows)).toBe('a ![g: ]');
  });

  it('resolves icons: a curated name, an uploaded icon, and unknown references to none', () => {
    const value = layout(
      group('a', [], 'wifi'),
      group('b', [], 'upload:0123456789ab'),
      group('c', [], 'upload:ffffffffffff'),
      group('d', [], 'no-such-icon'),
      group('e'),
    );
    const icons = resolve(value, [], ['wifi', 'upload:0123456789ab']).map((row) =>
      row.kind === 'group' ? row.icon : null
    );

    expect(icons).toEqual([
      {kind: 'curated', name: 'wifi'},
      {kind: 'upload', id: '0123456789ab'},
      {kind: 'none'},
      {kind: 'none'},
      {kind: 'none'},
    ]);
  });
});

describe('resolveMenu, fixed and unstorable items', () => {
  it('draws an available item last, flagged as not stored, when the menu is full', () => {
    const full = layout(...Array.from({length: MENU_LIMITS.maxEntries}, (_, index) => item(`a${index}`)));
    const rows = resolve(full, [...namesIn(full), 'new']);

    expect(rows).toHaveLength(MENU_LIMITS.maxEntries + 1);
    expect(drawn(rows).endsWith(' a127 new*')).toBe(true);
  });

  it('never draws Settings, even when the caller lists it as available', () => {
    const rows = resolveMenu(
      layout(item('a')),
      [...available('a'), {id: MENU_SETTINGS_ID, label: 'Settings'}],
      new Set(),
    );

    expect(drawn(rows)).toBe('a');
  });
});
