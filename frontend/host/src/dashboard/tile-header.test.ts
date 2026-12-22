// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {defineMndwUi} from '@mndw/ui';
import {createTileHeader} from './tile-header.js';

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function makeHeader(): ReturnType<typeof createTileHeader> {
  return createTileHeader({
    id: 'widget-demo:1',
    pluginName: 'demo',
    label: 'Demo',
    onRemove: vi.fn(),
    hostT: (key) => key,
  });
}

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

    let ancestor: HTMLElement | null = button ?? null;

    while (ancestor !== null && ancestor !== header.element) {
      expect(ancestor.hasAttribute('aria-hidden')).toBe(false);
      ancestor = ancestor.parentElement;
    }

    expect(ancestor).toBe(header.element);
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
