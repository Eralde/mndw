// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {type MndwTooltip, defineMndwUi} from '@mndw/ui';
import {createOverlayRuntime, createPluginOverlayService} from '../services/overlay/overlay-manager.svelte.js';
import {type HeaderActionsMeasurement, createHeaderActions, splitHeaderActions} from './header-actions.js';

beforeAll(() => {
  defineMndwUi();
});

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(measurement: HeaderActionsMeasurement | null = null, moreLabel = (): string => 'More actions') {
  const runtime = createOverlayRuntime();
  const header = document.createElement('div');
  const title = document.createElement('h2');
  const actionsElement = document.createElement('div');
  const bundle = createPluginOverlayService('demo', 'header:1', runtime);
  const actions = createHeaderActions({
    header,
    actionsElement,
    focusFallback: title,
    measure: () => measurement,
    moreLabel,
    overlay: bundle.service,
    describe: (actionId) => `Demo action "${actionId}"`,
    describeUnknownIcon: (icon) => `Demo uses unknown icon "${icon}"`,
  });

  title.tabIndex = -1;
  header.append(title, actionsElement);
  document.body.append(header);

  return {runtime, title, actionsElement, actions};
}

const THREE_ACTIONS = [
  {id: 'first', icon: 'settings', label: 'First', onClick: vi.fn()},
  {id: 'second', icon: 'eye', label: 'Second', onClick: vi.fn()},
  {id: 'third', icon: 'refresh-cw', label: 'Third', onClick: vi.fn()},
];

describe('header action splitting', () => {
  it.each([
    {name: 'everything fits', input: {count: 3, availablePx: 90, buttonPx: 28, gapPx: 2}, expected: 3},
    {name: 'the more button takes the last slot', input: {count: 3, availablePx: 60, buttonPx: 28, gapPx: 2},
      expected: 1},
    {name: 'nothing fits inline', input: {count: 3, availablePx: 28, buttonPx: 28, gapPx: 2}, expected: 0},
    {name: 'no actions', input: {count: 0, availablePx: 28, buttonPx: 28, gapPx: 2}, expected: 0},
  ])('$name', ({input, expected}) => {
    expect(splitHeaderActions(input)).toBe(expected);
  });
});

describe('header actions', () => {
  it('keeps focus on a retained action that stays inline', () => {
    const {actionsElement, actions} = setup({availablePx: 60, buttonPx: 28, gapPx: 2});

    actions.setActions(THREE_ACTIONS);
    actionsElement.querySelector<HTMLElement>('mndw-button')?.focus();
    actions.setActions(THREE_ACTIONS.slice(0, 1));

    expect(document.activeElement).toBe(actionsElement.querySelector('mndw-button'));
  });

  it('moves focus to the more button when the focused action is pushed into the menu', () => {
    const [first, second, third] = THREE_ACTIONS;
    const {actionsElement, actions} = setup({availablePx: 60, buttonPx: 28, gapPx: 2});

    actions.setActions(THREE_ACTIONS);
    actionsElement.querySelector<HTMLElement>('mndw-button')?.focus();
    actions.setActions([third, second, first]);

    expect(document.activeElement).toBe(actionsElement.querySelector('mndw-button[aria-haspopup="menu"]'));
  });

  it('gives focus to the fallback when the focused action is removed', () => {
    const {title, actionsElement, actions} = setup();

    actions.setActions(THREE_ACTIONS);
    actionsElement.querySelectorAll<HTMLElement>('mndw-button')[2]?.focus();
    actions.setActions(THREE_ACTIONS.slice(0, 2));

    expect(document.activeElement).toBe(title);
  });

  it('removes the buttons and closes the open menu on clear', async () => {
    const {runtime, actionsElement, actions} = setup({availablePx: 60, buttonPx: 28, gapPx: 2});

    actions.setActions(THREE_ACTIONS);
    actionsElement.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]')?.click();

    expect(runtime.store.layers).toHaveLength(1);

    actions.clear();
    await Promise.resolve();
    await Promise.resolve();

    expect(runtime.store.layers).toHaveLength(0);
    expect(actionsElement.children).toHaveLength(0);
    expect(actionsElement.hidden).toBe(true);

    actions.setActions(THREE_ACTIONS);

    expect(actionsElement.children).toHaveLength(0);
  });

  it('names the failing action with the owner description', () => {
    const {actionsElement, actions} = setup();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('boom');

    actions.setActions([{
      id: 'broken',
      icon: 'settings',
      label: 'Broken',
      onClick: () => {
        throw failure;
      },
    }]);
    actionsElement.querySelector<HTMLElement>('mndw-button')?.click();

    expect(error).toHaveBeenCalledWith('[mndw] Demo action "broken" failed:', failure);
  });

  it('re-reads the more label on refresh', () => {
    let label = 'More actions';
    const {actionsElement, actions} = setup({availablePx: 60, buttonPx: 28, gapPx: 2}, () => label);

    actions.setActions(THREE_ACTIONS);

    const moreButton = actionsElement.querySelector('mndw-button[aria-haspopup="menu"]');
    const moreTooltip = actionsElement.querySelector<MndwTooltip>('mndw-tooltip:last-child');

    label = 'Weitere Aktionen';
    actions.refresh();

    expect(moreButton?.getAttribute('aria-label')).toBe('Weitere Aktionen');
    expect(moreTooltip?.text).toBe('Weitere Aktionen');
  });

  it('warns once per owner text about an unknown icon and draws the fallback icon', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {actionsElement, actions} = setup();
    const unknown = {id: 'odd', icon: 'no-such-icon-for-header-actions', label: 'Odd', onClick: vi.fn()};

    actions.setActions([unknown]);
    actions.setActions([{...unknown, label: 'Odd again'}]);

    expect(actionsElement.querySelector('mndw-icon')?.getAttribute('name')).toBe('circle-question-mark');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[mndw] Demo uses unknown icon "no-such-icon-for-header-actions".');
  });

  it('stops observing the header on clear', () => {
    const observe = vi.fn();
    const disconnect = vi.fn();

    vi.stubGlobal(
      'ResizeObserver',
      class {
        public observe = observe;
        public disconnect = disconnect;
      },
    );

    const {actions} = setup();

    actions.setActions(THREE_ACTIONS);

    expect(observe).toHaveBeenCalledTimes(1);

    disconnect.mockClear();
    actions.clear();

    expect(disconnect).toHaveBeenCalled();
  });
});
