// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createOverlayRuntime, createPluginOverlayService} from '../services/overlay/overlay-manager.svelte.js';
import {type TileMenuController, type TileMenuItem, createTileMenu} from './tile-menu.js';

const items: readonly TileMenuItem[] = [
  {id: 'settings', icon: 'settings', label: 'Settings'},
  {id: 'details', icon: 'eye', label: 'Show details', checked: false},
  {id: 'disabled', icon: 'x', label: 'Unavailable', disabled: true},
];

let animationFrames: FrameRequestCallback[];

beforeEach(() => {
  document.body.replaceChildren();

  animationFrames = [];

  vi.stubGlobal(
    'requestAnimationFrame',
    (callback: FrameRequestCallback): number => {
      animationFrames.push(callback);

      return animationFrames.length;
    },
  );
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function makeMenu(): {
  anchor: HTMLButtonElement;
  menu: TileMenuController;
  runtime: ReturnType<typeof createOverlayRuntime>;
} {
  const runtime = createOverlayRuntime();
  const overlay = createPluginOverlayService('demo', 'demo:1:tile-header', runtime);
  const anchor = document.createElement('button');

  anchor.setAttribute('aria-label', 'More actions');
  document.body.append(anchor);

  return {
    anchor,
    menu: createTileMenu(overlay.service, anchor, () => 'More actions', () => {}),
    runtime,
  };
}

function openMenu(menu: TileMenuController, runtime: ReturnType<typeof createOverlayRuntime>): HTMLElement {
  menu.open(items, vi.fn());

  const layer = runtime.store.layers[0];

  if (layer === undefined) {
    throw new Error('Expected the tile menu overlay to open.');
  }

  document.body.append(layer.hostElement);
  animationFrames[0]?.(0);

  return layer.contentElement;
}

function press(element: HTMLElement, key: string): void {
  element.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true, cancelable: true}));
}

describe('tile menu', () => {
  it('uses menu roles, preserves checked state, and marks disabled items', () => {
    const {menu, runtime} = makeMenu();
    const content = openMenu(menu, runtime);
    const layer = runtime.store.layers[0];
    const menuRoot = content.querySelector('[role="menu"]');
    const [action, toggle, disabled] = content.querySelectorAll('button');

    expect(layer?.placement).toBe('bottom-end');
    expect(layer?.closeOnEscape).toBe(true);
    expect(layer?.closeOnOutsideClick).toBe(true);
    expect(menuRoot?.getAttribute('aria-label')).toBe('More actions');
    expect(action?.getAttribute('role')).toBe('menuitem');
    expect(action?.textContent).toContain('Settings');
    expect(toggle?.getAttribute('role')).toBe('menuitemcheckbox');
    expect(toggle?.getAttribute('aria-checked')).toBe('false');
    expect(disabled?.getAttribute('aria-disabled')).toBe('true');
    expect(disabled?.disabled).toBe(false);
  });

  it('draws a text-only item without an icon name and marks a danger item', () => {
    const {menu, runtime} = makeMenu();

    menu.open(
      [
        {id: 'plain', label: 'Plain'},
        {id: 'clear', icon: 'x', label: 'Clear', danger: true},
      ],
      vi.fn(),
    );

    const content = runtime.store.layers[0]?.contentElement;
    const [plain, clear] = content?.querySelectorAll('button') ?? [];

    expect(plain?.querySelector('mndw-icon')?.hasAttribute('name')).toBe(false);
    expect(plain?.classList.contains('mndw-grid-tile-menu__item--danger')).toBe(false);
    expect(clear?.classList.contains('mndw-grid-tile-menu__item--danger')).toBe(true);
  });

  it('wraps arrow navigation and supports Home, End, Enter, and Space', () => {
    const {menu, runtime} = makeMenu();
    const onSelect = vi.fn();

    menu.open(items, onSelect);

    const layer = runtime.store.layers[0];

    if (layer === undefined) {
      throw new Error('Expected the tile menu overlay to open.');
    }

    document.body.append(layer.hostElement);

    const buttons = layer.contentElement.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]');
    const [first, second, third] = [...buttons];

    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('Expected three tile menu items.');
    }

    first.focus();
    press(first, 'ArrowUp');
    expect(document.activeElement).toBe(third);

    press(third, 'Home');
    expect(document.activeElement).toBe(first);

    press(first, 'End');
    expect(document.activeElement).toBe(third);

    first.focus();
    press(first, 'Enter');

    expect(onSelect).toHaveBeenCalledWith('settings');
    expect(menu.isOpen).toBe(false);

    menu.open(items, onSelect);

    const reopenedLayer = runtime.store.layers.at(-1);

    if (reopenedLayer === undefined) {
      throw new Error('Expected the tile menu overlay to reopen.');
    }

    document.body.append(reopenedLayer.hostElement);

    const reopenedItems = reopenedLayer.contentElement.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]');
    const reopenedToggle = reopenedItems.item(1);

    reopenedToggle.focus();
    press(reopenedToggle, ' ');

    expect(onSelect).toHaveBeenCalledWith('details');
    expect(menu.isOpen).toBe(false);
  });

  it('closes on Escape and returns focus to the anchor', () => {
    const {anchor, menu, runtime} = makeMenu();
    const content = openMenu(menu, runtime);
    const menuItem = content.querySelector<HTMLButtonElement>('[role="menuitem"]');

    menuItem?.focus();
    press(menuItem ?? content, 'Escape');

    expect(menu.isOpen).toBe(false);
    expect(document.activeElement).toBe(anchor);
  });

  it('updates open items and keeps focus on the matching item', () => {
    const {menu, runtime} = makeMenu();
    const content = openMenu(menu, runtime);
    const focused = content.querySelector<HTMLButtonElement>('[data-menu-item-id="details"]');

    focused?.focus();
    menu.update([{id: 'details', icon: 'eye', label: 'Updated details', checked: true}], vi.fn());

    expect(menu.isOpen).toBe(true);
    expect(menu.containsFocus()).toBe(true);
    expect(document.activeElement?.textContent).toContain('Updated details');
    expect(document.activeElement?.getAttribute('aria-checked')).toBe('true');
  });

  it('closes on an outside dismissal and on Tab', async () => {
    const {menu, runtime} = makeMenu();

    openMenu(menu, runtime);

    const layer = runtime.store.layers[0];

    if (layer === undefined) {
      throw new Error('Expected the tile menu overlay to open.');
    }

    layer.closeWithReason('outside-click');
    await Promise.resolve();
    expect(menu.isOpen).toBe(false);

    menu.open(items, vi.fn());

    const reopenedLayer = runtime.store.layers.at(-1);

    if (reopenedLayer === undefined) {
      throw new Error('Expected the tile menu overlay to reopen.');
    }

    document.body.append(reopenedLayer.hostElement);

    const menuRoot = reopenedLayer.contentElement.querySelector<HTMLElement>('[role="menu"]');

    press(menuRoot ?? reopenedLayer.contentElement, 'Tab');
    await Promise.resolve();

    expect(menu.isOpen).toBe(false);
  });
});
