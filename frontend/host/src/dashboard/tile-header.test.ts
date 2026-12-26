// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {type MndwTooltip, defineMndwUi} from '@mndw/ui';
import {createOverlayRuntime} from '../services/overlay/overlay-manager.svelte.js';
import {createTileHeader, splitTileActions} from './tile-header.js';

let resizeCallback: ResizeObserverCallback | undefined;

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeHeader(
  overlayRuntime = createOverlayRuntime(),
  hostT: (key: string) => string = (key) => key === 'dashboard.more-actions' ? 'More actions' : key,
): ReturnType<typeof createTileHeader> {
  return createTileHeader({
    id: 'widget-demo:1',
    pluginName: 'demo',
    label: 'Demo',
    onRemove: vi.fn(),
    hostT,
    overlayRuntime,
  });
}

// Action buttons have no box in happy-dom; the header measures each one, so give them the size CSS gives them.
function stubButtonWidth(width: number): void {
  const original = Reflect.get(Element.prototype, 'getBoundingClientRect') as (this: Element) => DOMRect;

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function(this: Element): DOMRect {
    return this.localName === 'mndw-button' ? {width} as DOMRect : original.call(this);
  });
}

function setOverflowGeometry(header: ReturnType<typeof createTileHeader>): void {
  vi.spyOn(header.element, 'getBoundingClientRect').mockReturnValue({width: 128} as DOMRect);
  vi.spyOn(header.closeButton, 'getBoundingClientRect').mockReturnValue({width: 20} as DOMRect);
  stubButtonWidth(28);
}

describe('tile action splitting', () => {
  it.each([
    {name: 'everything fits', input: {count: 3, availablePx: 90, buttonPx: 28, gapPx: 2}, expected: 3},
    {name: 'two actions move to the menu', input: {count: 3, availablePx: 60, buttonPx: 28, gapPx: 2}, expected: 1},
    {name: 'nothing fits inline', input: {count: 3, availablePx: 28, buttonPx: 28, gapPx: 2}, expected: 0},
    {
      name: 'a 2-column tile has less than the close button and title floor: only the "⋯" button is left',
      input: {count: 2, availablePx: -19, buttonPx: 28, gapPx: 2},
      expected: 0,
    },
    {name: 'no actions', input: {count: 0, availablePx: 28, buttonPx: 28, gapPx: 2}, expected: 0},
  ])('$name', ({input, expected}) => {
    expect(splitTileActions(input)).toBe(expected);
  });
});

describe('tile header', () => {
  it('draws toggles as raised buttons and plain actions as ghost buttons', async () => {
    const header = makeHeader();
    const mount = header.createMount();

    document.body.append(header.element);
    mount.setActions([
      {id: 'toggle', icon: 'eye', label: 'Show details', pressed: false, onClick: vi.fn()},
      {id: 'settings', icon: 'settings', label: 'Settings', onClick: vi.fn()},
    ]);

    const [toggle, settings] = header.element.querySelectorAll('mndw-button');

    await Promise.all([toggle?.updateComplete, settings?.updateComplete]);

    expect(toggle?.getAttribute('variant')).toBe('raised');
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    expect(settings?.getAttribute('variant')).toBe('ghost');
    expect(settings?.hasAttribute('aria-pressed')).toBe(false);
  });

  it('sets the disabled state, accessible name and tooltip text', async () => {
    const header = makeHeader();
    const mount = header.createMount();

    document.body.append(header.element);
    mount.setActions([{id: 'settings', icon: 'settings', label: 'Settings', disabled: true, onClick: vi.fn()}]);

    const button = header.element.querySelector('mndw-button');
    const tooltip = header.element.querySelector('mndw-tooltip');

    await tooltip?.updateComplete;

    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-label')).toBe('Settings');
    expect(tooltip?.text).toBe('Settings');
    // The tooltip says what the name says, so it leaves the button undescribed instead of reading it twice.
    expect(button?.hasAttribute('aria-describedby')).toBe(false);
    expect(button?.hasAttribute('aria-hidden')).toBe(false);
    expect(tooltip?.hasAttribute('aria-hidden')).toBe(false);
  });

  it('updates the more action label, tooltip, and menu when the host language changes', () => {
    const runtime = createOverlayRuntime();
    let moreActionsLabel = 'More actions';
    const header = makeHeader(runtime, (key) => key === 'dashboard.more-actions' ? moreActionsLabel : key);
    const mount = header.createMount();

    document.body.append(header.element);
    setOverflowGeometry(header);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
      {id: 'third', icon: 'refresh-cw', label: 'Third', onClick: vi.fn()},
    ]);

    const moreButton = header.element.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]');
    const tooltip = header.element.querySelector<MndwTooltip>('mndw-tooltip:last-child');

    moreActionsLabel = 'Weitere Aktionen';

    header.setManifestLabel('Demo');

    expect(moreButton?.getAttribute('aria-label')).toBe('Weitere Aktionen');
    expect(tooltip?.text).toBe('Weitere Aktionen');

    moreButton?.click();

    const menu = runtime.store.layers[0]?.contentElement.querySelector('[role="menu"]');

    expect(menu?.getAttribute('aria-label')).toBe('Weitere Aktionen');
  });

  it('calls the action with its button as the anchor', () => {
    const header = makeHeader();
    const mount = header.createMount();
    const onClick = vi.fn();

    document.body.append(header.element);
    mount.setActions([{id: 'settings', icon: 'settings', label: 'Settings', onClick}]);

    const button = header.element.querySelector('mndw-button');

    button?.click();

    expect(onClick).toHaveBeenCalledWith({anchor: button});
  });

  it('moves overflow actions into the overlay menu and calls them with the more button as anchor', () => {
    const runtime = createOverlayRuntime();
    const header = makeHeader(runtime);
    const mount = header.createMount();
    const first = vi.fn();
    const toggle = vi.fn();
    const last = vi.fn();

    document.body.append(header.element);
    setOverflowGeometry(header);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: first},
      {id: 'toggle', icon: 'eye', label: 'Details', pressed: false, onClick: toggle},
      {id: 'last', icon: 'refresh-cw', label: 'Refresh', onClick: last},
    ]);

    const moreButton = header.element.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]');

    expect([...header.element.querySelectorAll('mndw-button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['First', 'More actions']);
    expect(moreButton?.getAttribute('aria-expanded')).toBe('false');

    moreButton?.click();

    const menuItems = runtime.store.layers[0]?.contentElement.querySelectorAll('[role^="menuitem"]');

    expect(moreButton?.getAttribute('aria-expanded')).toBe('true');
    expect(menuItems).toHaveLength(2);
    expect(menuItems?.[0]?.getAttribute('role')).toBe('menuitemcheckbox');
    expect(menuItems?.[0]?.getAttribute('aria-checked')).toBe('false');
    menuItems?.[1]?.dispatchEvent(new MouseEvent('click', {bubbles: true}));

    expect(last).toHaveBeenCalledWith({anchor: moreButton});
    expect(toggle).not.toHaveBeenCalled();
    expect(first).not.toHaveBeenCalled();
  });

  it('recomputes the inline split when the header size changes', () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }

        public observe(): void {}
        public disconnect(): void {}
        public unobserve(): void {}
      },
    );

    const header = makeHeader();
    const mount = header.createMount();

    document.body.append(header.element);

    let width = 128;

    vi.spyOn(header.element, 'getBoundingClientRect').mockImplementation(() => ({width} as DOMRect));
    vi.spyOn(header.closeButton, 'getBoundingClientRect').mockReturnValue({width: 20} as DOMRect);
    stubButtonWidth(28);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
      {id: 'third', icon: 'refresh-cw', label: 'Third', onClick: vi.fn()},
    ]);

    expect(header.element.querySelectorAll('.mndw-grid-tile__actions mndw-tooltip')).toHaveLength(2);

    width = 160;

    resizeCallback?.([], {} as ResizeObserver);

    expect(header.element.querySelectorAll('.mndw-grid-tile__actions mndw-tooltip')).toHaveLength(3);
    expect(header.element.querySelector('mndw-button[aria-haspopup="menu"]')).toBeNull();

    const lastButton = header.element.querySelector<HTMLElement>('mndw-button[aria-label="Third"]');

    lastButton?.focus();

    width = 128;

    resizeCallback?.([], {} as ResizeObserver);

    expect(document.activeElement).toBe(header.element.querySelector('mndw-button[aria-haspopup="menu"]'));
  });

  it('keeps the title floor from the header custom property when it splits the actions', () => {
    const header = makeHeader();
    const mount = header.createMount();

    document.body.append(header.element);
    // happy-dom does not inherit custom properties; the browser reads the header's value through the title.
    header.title.style.setProperty('--mndw-tile-title-min', '80px');
    vi.spyOn(header.element, 'getBoundingClientRect').mockReturnValue({width: 150} as DOMRect);
    vi.spyOn(header.closeButton, 'getBoundingClientRect').mockReturnValue({width: 20} as DOMRect);
    stubButtonWidth(28);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
    ]);

    // 150 - 20 - 80 = 50: the two buttons (58) do not fit, "⋯" and one button (58) do not either.
    expect(header.element.querySelectorAll('.mndw-grid-tile__actions mndw-tooltip')).toHaveLength(1);
    expect(header.element.querySelector('mndw-button[aria-haspopup="menu"]')).not.toBeNull();
  });

  it('updates an open overflow menu when the same action ids receive new values', () => {
    const runtime = createOverlayRuntime();
    const header = makeHeader(runtime);
    const mount = header.createMount();

    document.body.append(header.element);
    setOverflowGeometry(header);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
      {id: 'third', icon: 'refresh-cw', label: 'Third', onClick: vi.fn()},
    ]);
    header.element.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]')?.click();

    const layer = runtime.store.layers[0];

    if (layer === undefined) {
      throw new Error('Expected the tile menu overlay to open.');
    }

    document.body.append(layer.hostElement);
    layer.contentElement.querySelector<HTMLElement>('[data-menu-item-id="third"]')?.focus();
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
      {id: 'third', icon: 'refresh-cw', label: 'Updated third', disabled: true, onClick: vi.fn()},
    ]);

    expect(runtime.store.layers[0]).toBe(layer);
    expect(layer.contentElement.querySelector('[role="menuitem"][data-menu-item-id="third"]')?.textContent)
      .toContain('Updated third');
    expect(layer.contentElement.querySelector('[data-menu-item-id="third"]')?.getAttribute('aria-disabled')).toBe(
      'true',
    );
    expect(document.activeElement?.getAttribute('data-menu-item-id')).toBe('third');
  });

  it('moves focus to the title when resize removes the open menu anchor', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }

        public observe(): void {}
        public disconnect(): void {}
        public unobserve(): void {}
      },
    );

    const runtime = createOverlayRuntime();
    const header = makeHeader(runtime);
    const mount = header.createMount();
    let width = 128;

    document.body.append(header.element);
    vi.spyOn(header.element, 'getBoundingClientRect').mockImplementation(() => ({width} as DOMRect));
    vi.spyOn(header.closeButton, 'getBoundingClientRect').mockReturnValue({width: 20} as DOMRect);
    stubButtonWidth(28);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
      {id: 'third', icon: 'refresh-cw', label: 'Third', onClick: vi.fn()},
    ]);
    header.element.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]')?.click();

    const layer = runtime.store.layers[0];

    if (layer === undefined) {
      throw new Error('Expected the tile menu overlay to open.');
    }

    document.body.append(layer.hostElement);
    layer.contentElement.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();

    width = 160;

    resizeCallback?.([], {} as ResizeObserver);

    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.store.layers).toHaveLength(0);
    expect(header.element.querySelector('mndw-button[aria-haspopup="menu"]')).toBeNull();
    expect(document.activeElement).toBe(header.title);
  });

  it('keeps same-id button elements and focus across updates, then removes them on an empty set', () => {
    const header = makeHeader();
    const mount = header.createMount();
    const onClick = vi.fn();

    document.body.append(header.element);
    mount.setActions([{id: 'settings', icon: 'settings', label: 'Settings', onClick}]);

    const button = header.element.querySelector('mndw-button');

    button?.focus();
    mount.setActions([{id: 'settings', icon: 'eye', label: 'Show details', onClick}]);

    expect(header.element.querySelector('mndw-button')).toBe(button);
    expect(document.activeElement).toBe(button);

    mount.setActions([]);

    expect(header.element.querySelector('mndw-button')).toBeNull();
    expect(document.activeElement).toBe(header.title);
  });

  it('falls back for an unknown icon and warns once per plugin and name', () => {
    const header = makeHeader();
    const mount = header.createMount();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const action = {id: 'future', icon: 'new-icon', label: 'Future action', onClick: vi.fn()};

    mount.setActions([action]);
    mount.setActions([action]);

    expect(header.element.querySelector('mndw-icon')?.getAttribute('name')).toBe('circle-question-mark');
    expect(warning).toHaveBeenCalledTimes(1);
  });

  it('places a themed header slot between the title and close button', () => {
    const header = makeHeader();
    const mount = header.createMount();

    header.setTheme('dark');

    const slot = mount.useHeaderSlot();
    const children = [...header.element.children];

    expect(mount.useHeaderSlot()).toBe(slot);
    expect(children).toEqual([
      header.title,
      header.element.querySelector('.mndw-grid-tile__actions'),
      slot,
      header.closeButton,
    ]);
    expect(slot.dataset.theme).toBe('dark');

    header.setTheme('light');

    expect(slot.dataset.theme).toBe('light');
  });

  it('clears buttons and detaches the slot without removing its content', () => {
    const header = makeHeader();
    const mount = header.createMount();
    const slot = mount.useHeaderSlot();
    const content = document.createElement('span');

    slot.append(content);
    mount.clear();

    expect(header.element.querySelector('.mndw-grid-tile__actions')?.children).toHaveLength(0);
    expect(slot.isConnected).toBe(false);
    expect(content.parentElement).toBe(slot);
  });

  it('closes the overflow menu when its mount is cleared', async () => {
    const runtime = createOverlayRuntime();
    const header = makeHeader(runtime);
    const mount = header.createMount();

    document.body.append(header.element);
    setOverflowGeometry(header);
    mount.setActions([
      {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
      {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
      {id: 'third', icon: 'refresh-cw', label: 'Third', onClick: vi.fn()},
    ]);

    const moreButton = header.element.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]');

    moreButton?.click();

    const layer = runtime.store.layers[0];

    if (layer === undefined) {
      throw new Error('Expected the tile menu overlay to open.');
    }

    mount.clear();
    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.store.layers).toHaveLength(0);
    expect(moreButton?.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps stale mount calls from changing or clearing the remounted header', () => {
    const header = makeHeader();
    const stale = header.createMount();
    const fresh = header.createMount();

    fresh.setActions([{id: 'fresh', icon: 'settings', label: 'Fresh', onClick: vi.fn()}]);
    stale.setActions([{id: 'stale', icon: 'x', label: 'Stale', onClick: vi.fn()}]);
    stale.clear();

    expect([...header.element.querySelectorAll('mndw-button')].map((button) => button.getAttribute('aria-label')))
      .toEqual(['Fresh']);
  });
});
