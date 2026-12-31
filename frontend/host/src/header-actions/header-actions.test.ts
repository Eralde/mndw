// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {type MndwButton, type MndwTooltip, defineMndwUi} from '@mndw/ui';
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

// Every button is `size` wide, except the ones named in `wide`.
function stubButtonWidths(size: number, wide: Record<string, number> = {}): void {
  const original = Reflect.get(Element.prototype, 'getBoundingClientRect') as (this: Element) => DOMRect;

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function(this: Element): DOMRect {
    if (this.localName !== 'mndw-button') {
      return original.call(this);
    }

    const name = this.getAttribute('aria-label') ?? this.textContent ?? '';

    return {width: wide[name] ?? size} as DOMRect;
  });
}

function setup(
  measurement: HeaderActionsMeasurement | null = null,
  moreLabel = (): string => 'More actions',
  iconOnlyAtNarrowWidth = false,
) {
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
    iconOnlyAtNarrowWidth,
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
    {name: 'everything fits', input: {widths: [28, 28, 28], availablePx: 90}, expected: 3},
    {name: 'the more button takes the last slot', input: {widths: [28, 28, 28], availablePx: 60}, expected: 1},
    {name: 'nothing fits inline', input: {widths: [28, 28, 28], availablePx: 28}, expected: 0},
    {name: 'no actions', input: {widths: [], availablePx: 28}, expected: 0},
    {name: 'a wide text button leaves first', input: {widths: [28, 28, 90], availablePx: 100}, expected: 2},
    {name: 'a wide text button first takes the room of two', input: {widths: [90, 28, 28], availablePx: 100},
      expected: 0},
    {name: 'the more button is counted', input: {widths: [28, 30], availablePx: 58}, expected: 1},
    {name: 'the more button is not needed when all fit', input: {widths: [28, 28], availablePx: 58}, expected: 2},
  ])('$name', ({input, expected}) => {
    expect(splitHeaderActions({...input, morePx: 28, gapPx: 2})).toBe(expected);
  });
});

describe('header actions', () => {
  it('keeps focus on a retained action that stays inline', () => {
    stubButtonWidths(28);

    const {actionsElement, actions} = setup({availablePx: 60, gapPx: 2});

    actions.setActions(THREE_ACTIONS);
    actionsElement.querySelector<HTMLElement>('mndw-button')?.focus();
    actions.setActions(THREE_ACTIONS.slice(0, 1));

    expect(document.activeElement).toBe(actionsElement.querySelector('mndw-button'));
  });

  it('moves focus to the more button when the focused action is pushed into the menu', () => {
    stubButtonWidths(28);

    const [first, second, third] = THREE_ACTIONS;

    const {actionsElement, actions} = setup({availablePx: 60, gapPx: 2});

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
    stubButtonWidths(28);

    const {runtime, actionsElement, actions} = setup({availablePx: 60, gapPx: 2});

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
    stubButtonWidths(28);

    let label = 'More actions';
    const {actionsElement, actions} = setup({availablePx: 60, gapPx: 2}, () => label);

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

  it('moves a wide text button into the menu before the icons and measures it again on a new set', () => {
    stubButtonWidths(28, {'Download log': 100});

    const {actionsElement, actions} = setup({availablePx: 140, gapPx: 2});
    const text = {id: 'download', label: 'Download log', showLabel: true, onClick: vi.fn()};
    const icons = THREE_ACTIONS.slice(0, 2);
    const inlineLabels = (): (string | null)[] =>
      [...actionsElement.querySelectorAll('mndw-button')].map((button) => button.getAttribute('aria-label'));

    actions.setActions([...icons, text]);

    expect(inlineLabels()).toEqual(['First', 'Second', 'More actions']);

    actions.setActions([...icons, {...text, label: 'Download'}]);

    expect(inlineLabels()).toEqual(['First', 'Second', null]);
  });

  it('reuses the widths on a resize and measures again when the pointer type changes', () => {
    stubButtonWidths(28);

    let resize = (): void => {};
    let pointerChange: unknown = (): void => {};
    const measurement = {availablePx: 200, gapPx: 2};

    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }

        public observe(): void {}
        public disconnect(): void {}
      },
    );
    vi.stubGlobal(
      'matchMedia',
      (): object => ({
        addEventListener: (_type: string, listener: unknown): void => {
          pointerChange = listener;
        },
        removeEventListener: (): void => {},
      }),
    );

    const {actionsElement, actions} = setup(measurement);
    const widthOf = vi.spyOn(Element.prototype, 'getBoundingClientRect');

    actions.setActions(THREE_ACTIONS);
    widthOf.mockClear();

    measurement.availablePx = 60;

    resize();

    expect(actionsElement.querySelectorAll('mndw-button')).toHaveLength(2);
    expect(widthOf).not.toHaveBeenCalled();

    (pointerChange as () => void)();

    expect(widthOf).toHaveBeenCalled();
  });

  it('keeps every button inline when the buttons have no width', () => {
    const {actionsElement, actions} = setup({availablePx: 10, gapPx: 2});

    actions.setActions(THREE_ACTIONS);

    expect(actionsElement.querySelectorAll('mndw-button')).toHaveLength(3);
    expect(actionsElement.querySelector('mndw-button[aria-haspopup="menu"]')).toBeNull();
  });

  it('draws a visible label as the name, without aria-label or tooltip, and keeps focus when it changes', () => {
    const {actionsElement, actions} = setup();
    const action = {id: 'log', icon: 'download', label: 'Download log', onClick: vi.fn()};

    actions.setActions([action]);

    const button = actionsElement.querySelector<HTMLElement>('mndw-button');
    const tooltip = actionsElement.querySelector<MndwTooltip>('mndw-tooltip');

    expect(button?.getAttribute('aria-label')).toBe('Download log');
    expect(tooltip?.text).toBe('Download log');
    expect(button?.querySelector('.mndw-header-action__label')).toBeNull();

    button?.focus();
    actions.setActions([{...action, showLabel: true}]);

    expect(actionsElement.querySelector('mndw-button')).toBe(button);
    expect(document.activeElement).toBe(button);
    expect(button?.hasAttribute('aria-label')).toBe(false);
    expect(tooltip?.text).toBe('');
    expect(button?.querySelector('.mndw-header-action__label')?.textContent).toBe('Download log');
    expect(button?.querySelector('mndw-icon')?.getAttribute('name')).toBe('download');

    actions.setActions([{id: 'log', label: 'Download log', onClick: vi.fn()}]);

    expect(button?.querySelector('mndw-icon')).toBeNull();
    expect(button?.querySelector('.mndw-header-action__label')?.textContent).toBe('Download log');
  });

  it('hides icon labels at narrow widths but keeps text-only actions labeled', () => {
    const narrowMedia = {matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()};

    vi.stubGlobal('matchMedia', () => narrowMedia);

    const {actionsElement, actions} = setup(null, (): string => 'More actions', true);

    actions.setActions([
      {id: 'refresh', icon: 'refresh-cw', label: 'Refresh', showLabel: true, onClick: vi.fn()},
      {id: 'clear', label: 'Clear logs', showLabel: true, onClick: vi.fn()},
    ]);

    const [iconButton, textButton] = actionsElement.querySelectorAll<HTMLElement>('mndw-button');

    expect(iconButton?.querySelector('.mndw-header-action__label')).toBeNull();
    expect(iconButton?.getAttribute('aria-label')).toBe('Refresh');
    expect(actionsElement.querySelector<MndwTooltip>('mndw-tooltip')?.text).toBe('Refresh');
    expect(textButton?.querySelector('.mndw-header-action__label')?.textContent).toBe('Clear logs');
    expect(textButton?.hasAttribute('aria-label')).toBe(false);
  });

  it('keeps tile action labels when narrow page-header behavior is not enabled', () => {
    const narrowMedia = {matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn()};

    vi.stubGlobal('matchMedia', () => narrowMedia);

    const {actionsElement, actions} = setup();

    actions.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', showLabel: true, onClick: vi.fn()}]);

    expect(actionsElement.querySelector('.mndw-header-action__label')?.textContent).toBe('Refresh');
  });

  it('remeasures and keeps focus when the narrow viewport breakpoint changes', () => {
    stubButtonWidths(28);

    const listeners: (() => void)[] = [];
    const narrowMedia = {
      matches: true,
      addEventListener: vi.fn((_type: string, listener: unknown) => {
        if (typeof listener === 'function') {
          listeners.push(listener as () => void);
        }
      }),
      removeEventListener: vi.fn(),
    };
    const coarseMedia = {matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn()};

    vi.stubGlobal(
      'matchMedia',
      (query: string): object => {
        return query === '(max-width: 720px)' ? narrowMedia : coarseMedia;
      },
    );

    const {actionsElement, actions} = setup(
      {availablePx: 200, gapPx: 2},
      (): string => 'More actions',
      true,
    );

    actions.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', showLabel: true, onClick: vi.fn()}]);

    const button = actionsElement.querySelector<HTMLElement>('mndw-button');
    const widthOf = vi.spyOn(Element.prototype, 'getBoundingClientRect');

    button?.focus();
    widthOf.mockClear();

    narrowMedia.matches = false;

    listeners[0]?.();

    expect(button?.querySelector('.mndw-header-action__label')?.textContent).toBe('Refresh');
    expect(document.activeElement).toBe(button);
    expect(widthOf).toHaveBeenCalled();

    actions.clear();

    expect(narrowMedia.removeEventListener).toHaveBeenCalledTimes(1);
  });

  it('marks a danger action in the button and in its menu item', () => {
    stubButtonWidths(28);

    const {runtime, actionsElement, actions} = setup({availablePx: 60, gapPx: 2});

    actions.setActions([
      {id: 'keep', icon: 'eye', label: 'Keep', onClick: vi.fn()},
      {id: 'clear', label: 'Clear', danger: true, onClick: vi.fn()},
      {id: 'drop', icon: 'x', label: 'Drop', danger: true, onClick: vi.fn()},
    ]);

    expect(actionsElement.querySelector('mndw-button[data-tone="danger"]')).toBeNull();

    actionsElement.querySelector<HTMLElement>('mndw-button[aria-haspopup="menu"]')?.click();

    const layer = runtime.store.layers[0];
    const items = layer?.contentElement.querySelectorAll('.mndw-grid-tile-menu__item--danger');

    expect(items).toHaveLength(2);
    expect(layer?.contentElement.querySelector('[data-menu-item-id="clear"] mndw-icon')?.getAttribute('name'))
      .toBeNull();
  });

  it('splits a new set once its buttons have rendered and have a width', async () => {
    const original = Reflect.get(Element.prototype, 'getBoundingClientRect') as (this: Element) => DOMRect;

    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function(this: Element): DOMRect {
      return this.localName === 'mndw-button'
        ? {width: (this as MndwButton).hasUpdated ? 28 : 0} as DOMRect
        : original.call(this);
    });

    const {actionsElement, actions} = setup({availablePx: 60, gapPx: 2});

    actions.setActions(THREE_ACTIONS);

    expect(actionsElement.querySelectorAll('mndw-button')).toHaveLength(3);

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(actionsElement.querySelectorAll('mndw-button')).toHaveLength(2);
    expect(actionsElement.querySelector('mndw-button[aria-haspopup="menu"]')).not.toBeNull();
  });

  it('keeps the buttons inline and stops trying when they never get a width', async () => {
    const {actionsElement, actions} = setup({availablePx: 10, gapPx: 2});

    actions.setActions(THREE_ACTIONS);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(actionsElement.querySelectorAll('mndw-button')).toHaveLength(3);
  });

  it('removes the pointer listener when the set is emptied and on clear', () => {
    const removeEventListener = vi.fn();

    vi.stubGlobal('matchMedia', (): object => ({addEventListener: vi.fn(), removeEventListener}));

    const {actions} = setup();

    actions.setActions(THREE_ACTIONS);
    actions.setActions([]);

    expect(removeEventListener).toHaveBeenCalledTimes(1);

    actions.setActions(THREE_ACTIONS);
    actions.clear();

    expect(removeEventListener).toHaveBeenCalledTimes(2);
  });

  it('marks an inline danger button', () => {
    const {actionsElement, actions} = setup();

    actions.setActions([{id: 'clear', label: 'Clear', danger: true, onClick: vi.fn()}]);

    expect(actionsElement.querySelector('mndw-button')?.getAttribute('data-tone')).toBe('danger');
  });

  it('does not reinsert the icon or the label when nothing moved', () => {
    const {actionsElement, actions} = setup();
    const action = {id: 'log', icon: 'download', label: 'Download log', showLabel: true, onClick: vi.fn()};

    actions.setActions([action]);

    const button = actionsElement.querySelector('mndw-button');
    const icon = button?.querySelector('mndw-icon');
    const prepend = vi.spyOn(Element.prototype, 'prepend');

    actions.setActions([{...action, disabled: true}]);

    expect(prepend).not.toHaveBeenCalled();
    expect(button?.querySelector('mndw-icon')).toBe(icon);
  });
});
