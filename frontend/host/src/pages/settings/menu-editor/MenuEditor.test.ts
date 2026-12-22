// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import {afterEach, beforeAll, beforeEach, describe, expect, it} from 'vitest';
import {flushSync, unmount} from 'svelte';
import type {MenuLayoutV1} from '../../../layout/menu/menu-layout.js';
import {type MenuKit, createMenuKit} from './menu-editor-test-kit.js';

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
    expect(target.querySelector('.menu-group__empty')?.textContent).toContain('No items');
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
