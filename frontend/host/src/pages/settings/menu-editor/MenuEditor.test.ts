// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {readFileSync} from 'node:fs';
import {dirname, resolve as resolvePath} from 'node:path';
import {fileURLToPath} from 'node:url';
import {flushSync, unmount} from 'svelte';
import type {MenuLayoutV1} from '../../../layout/menu/menu-layout.js';
import {type MenuKit, createMenuKit} from './menu-editor-test-kit.js';
import {layoutList, pointerEvent} from './pointer-reorder-test-kit.js';

type Control = HTMLElement & {disabled: boolean; value: string};

const LAYOUT: MenuLayoutV1 = {
  version: 1,
  items: [
    {kind: 'item', id: 'host:dashboard'},
    {kind: 'item', id: 'host:packages'},
    {kind: 'separator', id: 's-one'},
    {
      kind: 'group',
      id: 'g-net',
      title: 'Network',
      items: [{kind: 'item', id: 'plugin:backup'}, {kind: 'item', id: 'plugin:wifi'}],
    },
    {kind: 'group', id: 'g-tools', title: 'Tools', items: []},
    {kind: 'separator', id: 's-end'},
  ],
};

let kit: MenuKit;
let target: HTMLElement;
let instance: ReturnType<MenuKit['mountSettings']>['instance'];

async function open(stored: MenuLayoutV1 | null = LAYOUT): Promise<void> {
  kit = createMenuKit({stored, pages: [['backup', 'Backup'], ['wifi', 'Wi-Fi system']]});

  await kit.menu.load();

  ({instance, target} = kit.mountSettings());
}

const control = (rowId: string, name: string): Control | null => {
  return target.querySelector<Control>(`[data-row-id="${rowId}"][data-control="${name}"]`);
};

const press = (rowId: string, name: string): void => {
  control(rowId, name)?.click();

  flushSync();
};

/** Labels in list order, the nested ones of a group right after it. */
const labels = (): string[] => {
  return [...target.querySelectorAll('.menu-row__label')].map((label) => label.textContent?.trim() ?? '');
};

// The list moves focus after it has been drawn again.
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve));

const announcement = (): string =>
  (target.querySelector('.menu-editor [role="status"]')?.textContent ?? '').replace(/\u200b/gu, '');

beforeAll(() => {
  defineMndwUi();
});

beforeEach(async () => {
  await open();
});

afterEach(() => {
  void unmount(instance);

  document.body.innerHTML = '';
  window.localStorage.clear();
});

describe('MenuEditor', () => {
  it('lists items, separators and groups in menu order, and Settings as a fixed row', () => {
    expect(labels()).toEqual([
      'Dashboard',
      'Entware',
      'Separator',
      'Network',
      'Backup',
      'Wi-Fi system',
      'Tools',
      'Separator',
    ]);
    expect(target.querySelector('.menu-group__empty')?.textContent).toBe(
      'Empty group, not shown in the menu. Drag an item here, or pick this group in "Move to".',
    );
    // Only the group without rows is drawn as empty (muted title, dashed drop area).
    expect([...target.querySelectorAll('.menu-group--empty')].map((group) => (group as HTMLElement).dataset.rowId))
      .toEqual(['g-tools']);
    expect(target.querySelector('.menu-locked')?.textContent).toContain('Settings always stays at the bottom');
  });

  it('dims a separator the sidebar would not draw and says why', () => {
    const rows = [...target.querySelectorAll('.menu-row')].filter((row) => row.textContent?.includes('Separator'));

    expect(rows[0]?.textContent).not.toContain('Not shown');
    expect(rows[1]?.textContent).toContain('Not shown in the menu');
  });

  it('moves a row with its buttons, announces the new place and keeps focus on the button', async () => {
    press('host:dashboard', 'down');

    await settle();

    expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);
    expect(announcement()).toBe('Dashboard moved to position 2 of 6');
    expect(document.activeElement).toBe(control('host:dashboard', 'down'));
  });

  it('leaves a group through the edge button, keeps focus on the rebuilt row and counts the new container', async () => {
    press('plugin:backup', 'up');

    await settle();

    expect(labels()).toEqual([
      'Dashboard',
      'Entware',
      'Separator',
      'Backup',
      'Network',
      'Wi-Fi system',
      'Tools',
      'Separator',
    ]);
    expect(announcement()).toBe('Backup moved to position 4 of 7');
    expect(document.activeElement).toBe(control('plugin:backup', 'up'));
  });

  it('disables the buttons that cannot go further at the top level only', () => {
    expect(control('host:dashboard', 'up')?.disabled).toBe(true);
    expect(control('host:dashboard', 'down')?.disabled).toBe(false);
    expect(control('s-end', 'down')?.disabled).toBe(true);
    expect(control('plugin:backup', 'up')?.disabled).toBe(false);
    expect(control('plugin:wifi', 'down')?.disabled).toBe(false);
  });

  it('moves a row with the arrow keys on its handle', () => {
    control('host:packages', 'handle')?.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowUp', bubbles: true}));
    flushSync();

    expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);

    control('host:packages', 'handle')?.dispatchEvent(
      new KeyboardEvent('keydown', {key: 'ArrowDown', ctrlKey: true, bubbles: true}),
    );
    flushSync();

    expect(labels().slice(0, 2)).toEqual(['Entware', 'Dashboard']);
  });

  it('offers the other groups and the top level in "Move to", and a group is not movable that way', () => {
    const options = (rowId: string): string[] => {
      return [...(control(rowId, 'move-to')?.querySelectorAll('mndw-option') ?? [])]
        .map((option) => option.textContent?.trim() ?? '');
    };

    expect(options('host:dashboard')).toEqual(['Network', 'Tools']);
    expect(options('plugin:backup')).toEqual(['Top level', 'Tools']);
    expect(control('g-net', 'move-to')).toBeNull();
  });

  it('sends a row to the end of the chosen group, tells where it went and keeps focus on its "Move to"', async () => {
    const select = control('host:dashboard', 'move-to');

    if (select === null) {
      throw new Error('no select');
    }

    select.value = 'g-tools';
    select.dispatchEvent(new Event('change', {bubbles: true}));
    flushSync();

    expect(labels()).toEqual([
      'Entware',
      'Separator',
      'Network',
      'Backup',
      'Wi-Fi system',
      'Tools',
      'Dashboard',
      'Separator',
    ]);
    expect(announcement()).toBe('Dashboard moved to position 1 of 1 in group Tools');

    await settle();

    expect(document.activeElement).toBe(control('host:dashboard', 'move-to'));
  });

  it('hides "Move to" while there is no group to move to', async () => {
    void unmount(instance);
    document.body.innerHTML = '';

    await open(null);

    expect(control('host:dashboard', 'move-to')).toBeNull();
  });

  it('gives the handle of every row the shortcut keys, for the screen reader', () => {
    expect(control('host:dashboard', 'handle')?.getAttribute('aria-keyshortcuts')).toBe('ArrowUp ArrowDown');
  });

  it('deletes a separator from its own button', async () => {
    press('s-one', 'delete');

    await settle();

    expect(document.activeElement).toBe(target.querySelector('ul.menu-list'));

    expect(labels().filter((label) => label === 'Separator')).toHaveLength(1);
    expect(announcement()).toBe('Separator deleted');
  });

  it('turns every control off when the stored menu could not be read', async () => {
    void unmount(instance);
    document.body.innerHTML = '';

    kit = createMenuKit({stored: LAYOUT});
    kit.mgmtClient.getMenu.mockRejectedValue(new Error('offline'));

    await kit.menu.load();

    ({instance, target} = kit.mountSettings());

    const controls = [...target.querySelectorAll<Control>('.menu-editor [data-control]')];

    expect(controls.length).toBeGreaterThan(0);
    expect(controls.every((element) => element.disabled)).toBe(true);
  });
});

// The rows, laid out as `layoutList` does: Dashboard 0-20, Entware 24-44, a separator 48-68, group Network 72-140 (its
// header 72-92, Backup 96-116, Wi-Fi system 120-140), group Tools 144-188 (header 144-164, note 168-188), a separator
// 192-212.
describe('MenuEditor spacing', () => {
  // The component's styles are not applied in this environment, so the rule is read from the file.
  it('takes the settings page\'s list item padding and border off a group, so the gap above it is the one between rows', () => {
    const source = readFileSync(resolvePath(dirname(fileURLToPath(import.meta.url)), 'MenuEditor.svelte'), 'utf8');
    const rule = /^\.menu-group \{([^}]*)\}/mu.exec(source)?.[1] ?? '';

    expect(rule).toMatch(/padding:\s*0;/u);
    expect(rule).toMatch(/border:\s*0;/u);
  });
});

describe('MenuEditor drag', () => {
  const handleOf = (rowId: string): HTMLElement => {
    const handle = control(rowId, 'handle');

    if (handle === null) {
      throw new Error(`no handle for ${rowId}`);
    }

    return handle;
  };

  const pointer = (rowId: string, type: string, clientY: number, init: PointerEventInit = {}): void => {
    handleOf(rowId).dispatchEvent(pointerEvent(type, {clientX: 100, clientY, ...init}));
    flushSync();
  };

  const drag = (rowId: string, clientY: number, init: PointerEventInit = {}): void => {
    layoutList(target.querySelector<HTMLElement>('ul.menu-list') as HTMLElement);

    pointer(rowId, 'pointerdown', 10, init);
    pointer(rowId, 'pointermove', clientY, init);
  };

  const drop = (rowId: string, clientY: number, init: PointerEventInit = {}): void => {
    pointer(rowId, 'pointerup', clientY, init);
  };

  it('drops a row between the rows of a group in one step, says where it went and keeps focus on its handle', async () => {
    drag('host:dashboard', 124);
    drop('host:dashboard', 124);

    await settle();

    expect(labels()).toEqual([
      'Entware',
      'Separator',
      'Network',
      'Backup',
      'Dashboard',
      'Wi-Fi system',
      'Tools',
      'Separator',
    ]);
    expect(announcement()).toBe('Dashboard moved to position 2 of 3 in group Network');
    expect(document.activeElement).toBe(handleOf('host:dashboard'));
    expect(kit.menu.undo()).toBe(true);

    flushSync();

    expect(labels()[0]).toBe('Dashboard');
    expect(kit.menu.undo()).toBe(false);
  });

  it('changes nothing while the pointer is down, and draws the drop line and the group it would go into', () => {
    drag('host:dashboard', 124);

    expect(labels()[0]).toBe('Dashboard');
    expect(target.querySelector('.menu-drop-line')).not.toBeNull();
    expect(target.querySelector('[data-row-id="host:dashboard"]')?.classList.contains('menu-row--dragging')).toBe(true);
    expect(target.querySelector('[data-row-id="g-net"]')?.classList.contains('menu-group--target')).toBe(true);

    drop('host:dashboard', 124);
    flushSync();

    expect(target.querySelector('.menu-drop-line')).toBeNull();
    expect(target.querySelector('.menu-row--dragging')).toBeNull();
  });

  it('puts the row back on Escape, with no step and nothing said', () => {
    drag('host:dashboard', 124);
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
    flushSync();
    drop('host:dashboard', 124);

    expect(labels()[0]).toBe('Dashboard');
    expect(target.querySelector('.menu-drop-line')).toBeNull();
    expect(announcement()).toBe('');
    expect(kit.menu.undo()).toBe(false);
  });

  it('shows a copy of the dragged row under the pointer, and takes it away when the pointer is released', () => {
    drag('host:dashboard', 124);

    const copies = document.querySelectorAll('.menu-drag-preview');

    expect(copies.length).toBe(1);
    expect(copies[0]?.textContent).toContain('Dashboard');
    expect(copies[0]?.querySelectorAll('[data-row-id], [id]').length).toBe(0);
    expect(target.querySelectorAll('[data-row-id="host:dashboard"]').length).toBeGreaterThan(0);

    drop('host:dashboard', 124);
    // The copy settles for a moment; with the next drag it is gone for good.
    pointer('host:dashboard', 'pointerdown', 10);

    expect(document.querySelector('.menu-drag-preview')).toBeNull();
  });

  it('leaves no copy behind when the editor is closed in the middle of a drag, or the menu changes under it', () => {
    drag('host:dashboard', 124);
    drop('host:dashboard', 124);
    drag('host:dashboard', 26);

    expect(document.querySelector('.menu-drag-preview')).not.toBeNull();

    kit.menu.undo();
    flushSync();

    expect(document.querySelector('.menu-drag-preview')).toBeNull();

    drag('host:packages', 124);

    expect(document.querySelector('.menu-drag-preview')).not.toBeNull();

    void unmount(instance);

    expect(document.querySelector('.menu-drag-preview')).toBeNull();

    // The cleanup after each test unmounts what is mounted.
    ({instance, target} = kit.mountSettings());
  });

  it('takes a row out of a group onto the top level with a finger', () => {
    drag('plugin:backup', 26, {pointerType: 'touch'});
    drop('plugin:backup', 26, {pointerType: 'touch'});

    expect(labels().slice(0, 4)).toEqual(['Dashboard', 'Backup', 'Entware', 'Separator']);
    expect(announcement()).toBe('Backup moved to position 2 of 7');
  });

  it('drops a row into an empty group', () => {
    drag('host:dashboard', 176);

    expect(target.querySelector('[data-row-id="g-tools"]')?.classList.contains('menu-group--target')).toBe(true);

    drop('host:dashboard', 176);

    expect(labels()).toEqual([
      'Entware',
      'Separator',
      'Network',
      'Backup',
      'Wi-Fi system',
      'Tools',
      'Dashboard',
      'Separator',
    ]);
    expect(target.querySelector('.menu-group__empty')).toBeNull();
  });

  it('drops a row into an empty group when the pointer is where its handle is, left of the dashed box', () => {
    // A row is dragged straight down from its handle, which is to the left of where a group's rows start.
    drag('host:dashboard', 176, {clientX: 20});

    expect(target.querySelector('[data-row-id="g-tools"]')?.classList.contains('menu-group--target')).toBe(true);
    // The line is in the gap between the header (ends at 164) and the dashed box (starts at 168), not on the border.
    expect(target.querySelector<HTMLElement>('.menu-drop-line')?.style.top).toBe('166px');

    drop('host:dashboard', 176, {clientX: 20});

    expect(labels().slice(-3)).toEqual(['Tools', 'Dashboard', 'Separator']);
  });

  // The dashed box of the empty group Tools is 24 to 300 across and 168 to 188 down.
  it.each([
    ['at its center', 162, 178],
    ['near its left edge', 26, 178],
    ['near its right edge', 298, 186],
    ['near its top edge', 100, 169],
  ])('drops a row on the empty group\'s dashed box, %s', (_name, clientX, clientY) => {
    drag('host:dashboard', clientY, {clientX});

    expect(target.querySelector('[data-row-id="g-tools"]')?.classList.contains('menu-group--target')).toBe(true);

    drop('host:dashboard', clientY, {clientX});

    expect(labels().slice(-3)).toEqual(['Tools', 'Dashboard', 'Separator']);
    expect(target.querySelector('.menu-group__empty')).toBeNull();
  });

  // Network ends at 140 and Tools starts at 144: both lines are in the middle of that gap, not on the last row's
  // border, and they differ by the indent of the group's rows.
  it.each([
    ['the end of the group, at its rows\' left edge', 'host:dashboard', 100, 136, '24px'],
    ['the place right after the group, at the list\'s left edge', 'plugin:backup', 5, 130, '0px'],
  ])('draws %s', (_name, rowId, clientX, clientY, left) => {
    drag(rowId, clientY, {clientX});

    const line = target.querySelector<HTMLElement>('.menu-drop-line');

    expect([line?.style.top, line?.style.left]).toEqual(['142px', left]);
  });

  it('keeps the drag when the rows are only worked out again (the icon library is read again)', async () => {
    drag('host:dashboard', 124);

    await kit.menu.loadIcons();
    flushSync();

    expect(target.querySelector('.menu-drop-line')).not.toBeNull();
    expect(document.querySelector('.menu-drag-preview')).not.toBeNull();

    drop('host:dashboard', 124);

    expect(labels().slice(2, 6)).toEqual(['Network', 'Backup', 'Dashboard', 'Wi-Fi system']);
  });

  it('drops a row over the rows of a group from the handle\'s x, and takes one out of the group from there', () => {
    drag('host:dashboard', 124, {clientX: 20});
    drop('host:dashboard', 124, {clientX: 20});

    expect(labels().slice(2, 6)).toEqual(['Network', 'Backup', 'Dashboard', 'Wi-Fi system']);

    // A row of the group, left of the group's rows and below its header: right after the group.
    drag('plugin:backup', 130, {clientX: 20});
    drop('plugin:backup', 130, {clientX: 20});

    expect(labels().slice(2, 6)).toEqual(['Network', 'Dashboard', 'Wi-Fi system', 'Backup']);
  });

  it.each([
    ['up to the top', 2, ['Tools', 'Dashboard']],
    ['down to the end', 210, ['Separator', 'Tools']],
  ])('moves an empty group like any other row, %s', (_name, clientY, expected) => {
    drag('g-tools', clientY);
    drop('g-tools', clientY);

    const names = labels();

    expect(clientY < 100 ? names.slice(0, 2) : names.slice(-2)).toEqual(expected);
    expect(announcement()).toContain('Tools moved');
  });

  it('moves a group with its rows, and never into another group', () => {
    drag('g-net', 180);
    drop('g-net', 180);

    expect(labels()).toEqual([
      'Dashboard',
      'Entware',
      'Separator',
      'Tools',
      'Network',
      'Backup',
      'Wi-Fi system',
      'Separator',
    ]);
    expect(announcement()).toBe('Network moved to position 5 of 6');
  });

  it('keeps focus on the handle and makes no step when the row is dropped where it was', async () => {
    drag('host:packages', 40);
    drop('host:packages', 40);

    await settle();

    expect(labels().slice(0, 2)).toEqual(['Dashboard', 'Entware']);
    expect(kit.menu.undo()).toBe(false);
    expect(document.activeElement).toBe(handleOf('host:packages'));
  });

  it('ends the drag when the menu changes under it, drops nothing, and lets the next drag start', () => {
    drag('host:dashboard', 124);
    drop('host:dashboard', 124);
    drag('host:dashboard', 26);

    expect(target.querySelector('.menu-drop-line')).not.toBeNull();

    // Ctrl+Z: the dragged row is drawn again in another list, and its old handle is gone.
    kit.menu.undo();
    flushSync();

    expect(target.querySelector('.menu-drop-line')).toBeNull();
    expect(target.querySelector('.menu-editor--dragging')).toBeNull();
    expect(target.querySelector('.menu-row--dragging')).toBeNull();

    drop('host:dashboard', 26);

    expect(labels()[0]).toBe('Dashboard');

    drag('host:packages', 124);

    expect(target.querySelector('.menu-drop-line')).not.toBeNull();
  });

  it('does not start a drag when the stored menu could not be read', async () => {
    void unmount(instance);
    document.body.innerHTML = '';

    kit = createMenuKit({stored: LAYOUT});
    kit.mgmtClient.getMenu.mockRejectedValue(new Error('offline'));

    await kit.menu.load();

    ({instance, target} = kit.mountSettings());

    drag('host:dashboard', 124);

    expect(target.querySelector('.menu-drop-line')).toBeNull();
    expect(target.querySelector('.menu-row--dragging')).toBeNull();
  });
});
