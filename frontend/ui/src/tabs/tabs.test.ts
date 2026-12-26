// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {defineComponents, mount as mountComponent, reparentElement, settle} from '../testing/index.js';
import {MNDW_INPUT_TAG, MndwInput} from '../input/input.js';
import {MNDW_TAB_PANEL_TAG, MndwTabPanel} from './tab-panel.js';
import {MNDW_TAB_TAG, MndwTab} from './tab.js';
import {MNDW_TABS_TAG, MNDW_TAB_CHANGE_EVENT, MndwTabs} from './tabs.js';

defineComponents(
  [MNDW_TABS_TAG, MndwTabs],
  [MNDW_TAB_TAG, MndwTab],
  [MNDW_TAB_PANEL_TAG, MndwTabPanel],
  [MNDW_INPUT_TAG, MndwInput],
);

afterEach(() => {
  vi.restoreAllMocks();
});

const THREE_TABS = `
  <mndw-tabs>
    <mndw-tab id="general">General</mndw-tab>
    <mndw-tab id="network">Network</mndw-tab>
    <mndw-tab id="advanced" disabled>Advanced</mndw-tab>
    <mndw-tab-panel for="general">General body</mndw-tab-panel>
    <mndw-tab-panel for="network">Network body</mndw-tab-panel>
    <mndw-tab-panel for="advanced">Advanced body</mndw-tab-panel>
  </mndw-tabs>
`;

const WITH_PANEL_CONTENT = `
  <mndw-tabs value="network">
    <mndw-tab id="general">General</mndw-tab>
    <mndw-tab id="network"><span id="network-label">Network</span></mndw-tab>
    <mndw-tab-panel for="general">General body</mndw-tab-panel>
    <mndw-tab-panel for="network">
      <input id="plain">
      <mndw-input id="kit"></mndw-input>
      <button id="inside">Inside</button>
      <mndw-tabs id="inner" value="two">
        <mndw-tab id="one">One</mndw-tab>
        <mndw-tab id="two">Two</mndw-tab>
        <mndw-tab-panel for="one">One body</mndw-tab-panel>
        <mndw-tab-panel for="two">Two body</mndw-tab-panel>
      </mndw-tabs>
    </mndw-tab-panel>
  </mndw-tabs>
`;

async function mount(html: string): Promise<MndwTabs> {
  const element = await mountComponent(html, MNDW_TABS_TAG);

  // Two turns: a reflected child property reaches the group through Lit, the observer, and a second group update.
  await settle(element, 2);

  return element;
}

function tabOf(element: MndwTabs, id: string): MndwTab {
  const tab = element.querySelector<MndwTab>(`${MNDW_TAB_TAG}#${id}`);

  if (!tab) {
    throw new Error(`missing tab ${id}`);
  }

  return tab;
}

function panelFor(element: MndwTabs, id: string): MndwTabPanel {
  const panel = element.querySelector<MndwTabPanel>(`${MNDW_TAB_PANEL_TAG}[for="${id}"]`);

  if (!panel) {
    throw new Error(`missing panel for ${id}`);
  }

  return panel;
}

function horizontalRect(left: number, right: number): DOMRect {
  return new DOMRect(left, 0, right - left, 40);
}

async function press(element: MndwTabs, key: string, from: Element): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {key, bubbles: true, composed: true, cancelable: true});

  from.dispatchEvent(event);
  await settle(element, 2);

  return event;
}

describe('<mndw-tabs> structure', () => {
  it('is a container, not a widget', async () => {
    const element = await mount(THREE_TABS);

    expect(element.hasAttribute('role')).toBe(false);
  });

  it('puts the tablist role on an internal wrapper it exposes as a part', async () => {
    const element = await mount(THREE_TABS);
    const tablist = element.shadowRoot?.querySelector('[part="tablist"]');

    expect(tablist?.getAttribute('role')).toBe('tablist');
    expect(tablist?.getAttribute('aria-orientation')).toBe('horizontal');
    expect(tablist?.querySelector('slot')).not.toBeNull();
  });

  it('selects the first enabled tab when no value is authored', async () => {
    const element = await mount(THREE_TABS);

    expect(element.value).toBe('general');
    expect(tabOf(element, 'general').getAttribute('aria-selected')).toBe('true');
    expect(tabOf(element, 'network').getAttribute('aria-selected')).toBe('false');
  });

  it('honours an authored value', async () => {
    const element = await mount(THREE_TABS.replace('<mndw-tabs>', '<mndw-tabs value="network">'));

    expect(element.value).toBe('network');
    expect(tabOf(element, 'network').getAttribute('aria-selected')).toBe('true');
  });

  it('falls back to the first enabled tab for an unmatched value', async () => {
    const element = await mount(THREE_TABS.replace('<mndw-tabs>', '<mndw-tabs value="nope">'));

    expect(element.value).toBe('general');
  });

  it('never resolves to a disabled tab', async () => {
    const element = await mount(THREE_TABS.replace('<mndw-tabs>', '<mndw-tabs value="advanced">'));

    expect(element.value).toBe('general');
  });

  it('writes tab semantics and the roving tab stop', async () => {
    const element = await mount(THREE_TABS);
    const general = tabOf(element, 'general');
    const network = tabOf(element, 'network');
    const advanced = tabOf(element, 'advanced');

    expect(general.getAttribute('role')).toBe('tab');
    expect(general.getAttribute('tabindex')).toBe('0');
    expect(network.getAttribute('tabindex')).toBe('-1');
    expect(advanced.getAttribute('aria-disabled')).toBe('true');
    expect(network.getAttribute('aria-disabled')).toBe('false');
  });

  it('assigns tabs to the tablist slot and leaves panels in the default slot', async () => {
    const element = await mount(THREE_TABS);

    expect(tabOf(element, 'general').getAttribute('slot')).toBe('tab');
    expect(panelFor(element, 'general').hasAttribute('slot')).toBe(false);
  });
});

describe('<mndw-tabs> size', () => {
  it('reflects it on the group and lets sm reach the tabs by inheritance', async () => {
    const element = await mount(THREE_TABS);

    expect(element.getAttribute('size')).toBe('md');

    Reflect.set(element, 'size', 'sm');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('sm');

    // Tabs are light-DOM children, so the group's host custom properties reach the tab's part.
    const groupCss = MndwTabs.styles.cssText;

    expect(groupCss).toContain(':host([size=\'sm\'])');
    expect(groupCss).toContain('--_mndw-control-h: var(--mndw-control-h-sm)');
    expect(groupCss).toContain('--_mndw-control-padding: var(--mndw-space-2)');

    const tabCss = MndwTab.styles.cssText;

    expect(tabCss).toContain('min-height: var(--_mndw-control-h, var(--mndw-control-h))');
    expect(tabCss).toContain('padding: 0 var(--_mndw-control-padding, var(--mndw-space-3))');

    Reflect.set(element, 'size', 'compact');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('compact');
    expect(groupCss).not.toContain(':host([size=\'compact\'])');
  });
});

describe('<mndw-tabs> horizontal overflow', () => {
  it('scrolls the selected tab into view after click and keyboard activation', async () => {
    const element = await mount(THREE_TABS);
    const tablist = element.shadowRoot?.querySelector<HTMLElement>('[part=\'tablist\']');

    if (!tablist) {
      throw new Error('missing tablist');
    }

    Object.defineProperty(tablist, 'clientLeft', {configurable: true, value: 0});
    Object.defineProperty(tablist, 'clientWidth', {configurable: true, value: 100});

    tablist.getBoundingClientRect = () => horizontalRect(0, 100);

    [...element.querySelectorAll<MndwTab>(MNDW_TAB_TAG)].forEach((tab, index) => {
      tab.getBoundingClientRect = () => {
        const left = index * 90 - tablist.scrollLeft;

        return horizontalRect(left, left + 80);
      };
    });

    const network = tabOf(element, 'network');

    network.click();
    await settle(element, 2);

    expect(tablist.scrollLeft).toBe(70);

    await press(element, 'ArrowLeft', network);

    expect(element.value).toBe('general');
    expect(tablist.scrollLeft).toBe(0);
  });
});

describe('<mndw-tabs> selected tab and the cut edges', () => {
  it('keeps the selected tab clear of the fade and button that cover a cut edge', async () => {
    const element = await mount(THREE_TABS);
    const tablist = element.shadowRoot?.querySelector<HTMLElement>('[part=\'tablist\']');

    if (!tablist) {
      throw new Error('missing tablist');
    }

    Object.defineProperty(tablist, 'clientLeft', {configurable: true, value: 0});
    Object.defineProperty(tablist, 'clientWidth', {configurable: true, value: 100});

    tablist.getBoundingClientRect = () => horizontalRect(0, 100);

    const realComputedStyle = getComputedStyle;

    vi.stubGlobal(
      'getComputedStyle',
      (target: Element) => {
        return target === tablist ? {scrollPaddingLeft: '20px'} : realComputedStyle(target);
      },
    );

    [...element.querySelectorAll<MndwTab>(MNDW_TAB_TAG)].forEach((tab, index) => {
      tab.getBoundingClientRect = () => {
        const left = index * 90 - tablist.scrollLeft;

        return horizontalRect(left, left + 80);
      };
    });

    tabOf(element, 'network').click();
    await settle(element, 2);

    // Flush with the right edge would be 70; the 20px inset on that side moves it further.
    expect(tablist.scrollLeft).toBe(90);

    vi.unstubAllGlobals();
  });
});

interface Geometry {
  clientWidth: number;
  scrollWidth: number;
}

async function mountWithGeometry(geometry: Geometry): Promise<{element: MndwTabs; tablist: HTMLElement}> {
  const element = await mount(THREE_TABS);
  const tablist = element.shadowRoot?.querySelector<HTMLElement>('[part=\'tablist\']');

  if (!tablist) {
    throw new Error('missing tablist');
  }

  Object.defineProperty(tablist, 'clientWidth', {configurable: true, value: geometry.clientWidth});
  Object.defineProperty(tablist, 'scrollWidth', {configurable: true, value: geometry.scrollWidth});
  tablist.dispatchEvent(new Event('scroll'));

  return {element, tablist};
}

function navButton(element: MndwTabs, side: 'start' | 'end'): HTMLButtonElement {
  const button = element.shadowRoot?.querySelector<HTMLButtonElement>(`[part='scroll-${side}']`);

  if (!button) {
    throw new Error(`missing ${side} button`);
  }

  return button;
}

function wheel(tablist: HTMLElement, init: WheelEventInit, ctrlKey = false): WheelEvent {
  const event = new WheelEvent('wheel', {bubbles: true, cancelable: true, composed: true, ...init});

  // happy-dom's WheelEvent drops the modifier keys of its init, so the pinch-zoom flag is set by hand.
  Object.defineProperty(event, 'ctrlKey', {value: ctrlKey});
  tablist.dispatchEvent(event);

  return event;
}

describe('<mndw-tabs> overflow affordances', () => {
  it('shows no fade and no button while every tab fits', async () => {
    const {element, tablist} = await mountWithGeometry({clientWidth: 300, scrollWidth: 300});

    expect(tablist.hasAttribute('data-fade-start')).toBe(false);
    expect(tablist.hasAttribute('data-fade-end')).toBe(false);
    expect(navButton(element, 'start').hidden).toBe(true);
    expect(navButton(element, 'end').hidden).toBe(true);
  });

  it('fades and shows a button only on the side that still has hidden tabs', async () => {
    const {element, tablist} = await mountWithGeometry({clientWidth: 100, scrollWidth: 300});
    const start = navButton(element, 'start');
    const end = navButton(element, 'end');

    expect([tablist.hasAttribute('data-fade-start'), start.hidden]).toEqual([false, true]);
    expect([tablist.hasAttribute('data-fade-end'), end.hidden]).toEqual([true, false]);

    tablist.scrollLeft = 100;

    tablist.dispatchEvent(new Event('scroll'));

    expect([tablist.hasAttribute('data-fade-start'), start.hidden]).toEqual([true, false]);
    expect([tablist.hasAttribute('data-fade-end'), end.hidden]).toEqual([true, false]);

    tablist.scrollLeft = 200;

    tablist.dispatchEvent(new Event('scroll'));

    expect([tablist.hasAttribute('data-fade-start'), start.hidden]).toEqual([true, false]);
    expect([tablist.hasAttribute('data-fade-end'), end.hidden]).toEqual([false, true]);
  });

  it('keeps the buttons out of the Tab order and the accessibility tree', async () => {
    const {element} = await mountWithGeometry({clientWidth: 100, scrollWidth: 300});

    for (const side of ['start', 'end'] as const) {
      expect(navButton(element, side).getAttribute('tabindex')).toBe('-1');
      expect(navButton(element, side).getAttribute('aria-hidden')).toBe('true');
    }

    const mouseDown = new MouseEvent('mousedown', {bubbles: true, cancelable: true});

    navButton(element, 'end').dispatchEvent(mouseDown);

    expect(mouseDown.defaultPrevented).toBe(true);
  });

  it('scrolls the row by most of its width from a button, smoothly unless motion is reduced', async () => {
    const {element, tablist} = await mountWithGeometry({clientWidth: 100, scrollWidth: 300});
    const scrollBy = vi.fn();

    tablist.scrollBy = scrollBy;

    navButton(element, 'end').click();

    expect(scrollBy).toHaveBeenLastCalledWith({left: 80, behavior: 'smooth'});

    vi.stubGlobal('matchMedia', () => ({matches: true}));

    navButton(element, 'start').hidden = false;

    navButton(element, 'start').click();

    expect(scrollBy).toHaveBeenLastCalledWith({left: -80, behavior: 'auto'});

    vi.unstubAllGlobals();
  });
});

describe('<mndw-tabs> wheel and resize', () => {
  it('scrolls the row sideways on a vertical wheel while it can move that way', async () => {
    const {tablist} = await mountWithGeometry({clientWidth: 100, scrollWidth: 300});

    const down = wheel(tablist, {deltaY: 60});

    expect(down.defaultPrevented).toBe(true);
    expect(tablist.scrollLeft).toBe(60);

    const lines = wheel(tablist, {deltaY: 1, deltaMode: 1});

    expect(lines.defaultPrevented).toBe(true);
    expect(tablist.scrollLeft).toBe(76);

    const up = wheel(tablist, {deltaY: -16});

    expect(up.defaultPrevented).toBe(true);
    expect(tablist.scrollLeft).toBe(60);
  });

  it('lets the page scroll at either end, when the row fits, and for horizontal or zoom wheels', async () => {
    const {tablist} = await mountWithGeometry({clientWidth: 100, scrollWidth: 300});

    expect(wheel(tablist, {deltaY: -30}).defaultPrevented).toBe(false);
    expect(wheel(tablist, {deltaX: 40, deltaY: 10}).defaultPrevented).toBe(false);
    expect(wheel(tablist, {deltaY: 30}, true).defaultPrevented).toBe(false);
    expect(tablist.scrollLeft).toBe(0);

    tablist.scrollLeft = 200;

    expect(wheel(tablist, {deltaY: 30}).defaultPrevented).toBe(false);
    expect(tablist.scrollLeft).toBe(200);

    const fitting = await mountWithGeometry({clientWidth: 300, scrollWidth: 300});

    expect(wheel(fitting.tablist, {deltaY: 30}).defaultPrevented).toBe(false);
  });
});

describe('<mndw-tabs> overflow tracking', () => {
  it('updates when the row is resized and when a tab is added', async () => {
    let notify: ResizeObserverCallback | undefined;

    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          notify = callback;
        }

        public observe(): void {}

        public unobserve(): void {}

        public disconnect(): void {}
      },
    );

    const {element, tablist} = await mountWithGeometry({clientWidth: 300, scrollWidth: 300});

    expect(navButton(element, 'end').hidden).toBe(true);

    Object.defineProperty(tablist, 'clientWidth', {configurable: true, value: 100});
    notify?.([], {} as ResizeObserver);

    expect(navButton(element, 'end').hidden).toBe(false);

    Object.defineProperty(tablist, 'clientWidth', {configurable: true, value: 300});
    notify?.([], {} as ResizeObserver);

    expect(navButton(element, 'end').hidden).toBe(true);

    Object.defineProperty(tablist, 'scrollWidth', {configurable: true, value: 500});

    const extra = document.createElement(MNDW_TAB_TAG);

    extra.id = 'extra';
    extra.textContent = 'Extra';

    element.insertBefore(extra, element.querySelector(MNDW_TAB_PANEL_TAG));
    await settle(element, 2);

    expect(navButton(element, 'end').hidden).toBe(false);

    vi.unstubAllGlobals();
  });
});

describe('<mndw-tabs> relationships', () => {
  it('wires reciprocal aria-controls and aria-labelledby', async () => {
    const element = await mount(THREE_TABS);
    const tab = tabOf(element, 'general');
    const panel = panelFor(element, 'general');

    expect(panel.id).not.toBe('');
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('role')).toBe('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe('general');
  });

  it('hides every panel but the active one', async () => {
    const element = await mount(THREE_TABS);

    expect(panelFor(element, 'general').hidden).toBe(false);
    expect(panelFor(element, 'network').hidden).toBe(true);
    expect(panelFor(element, 'advanced').hidden).toBe(true);
  });

  it('rewires when a tab id changes', async () => {
    const element = await mount(THREE_TABS);
    const tab = tabOf(element, 'network');

    tab.id = 'renamed';

    await settle(element, 2);

    expect(tab.hasAttribute('aria-controls')).toBe(false);
    expect(panelFor(element, 'network').hidden).toBe(true);
    expect(panelFor(element, 'network').hasAttribute('aria-labelledby')).toBe(false);
  });

  it('rewires when a panel for changes', async () => {
    const element = await mount(`
      <mndw-tabs>
        <mndw-tab id="general">General</mndw-tab>
        <mndw-tab id="network">Network</mndw-tab>
        <mndw-tab-panel id="first" for="general">General body</mndw-tab-panel>
        <mndw-tab-panel id="second" for="ghost">Unpaired body</mndw-tab-panel>
      </mndw-tabs>
    `);
    const second = element.querySelector<MndwTabPanel>('#second');

    if (!second) {
      throw new Error('missing second panel');
    }

    expect(second.hasAttribute('aria-labelledby')).toBe(false);

    second.for = 'network';

    await settle(element, 2);

    expect(second.getAttribute('aria-labelledby')).toBe('network');
    expect(tabOf(element, 'network').getAttribute('aria-controls')).toBe('second');
  });

  it('follows child order when two panels claim one tab', async () => {
    const element = await mount(`
      <mndw-tabs>
        <mndw-tab id="general">General</mndw-tab>
        <mndw-tab-panel id="first" for="general">First</mndw-tab-panel>
        <mndw-tab-panel id="second" for="general">Second</mndw-tab-panel>
      </mndw-tabs>
    `);
    const first = element.querySelector<MndwTabPanel>('#first');
    const second = element.querySelector<MndwTabPanel>('#second');

    if (!first || !second) {
      throw new Error('missing panels');
    }

    expect(tabOf(element, 'general').getAttribute('aria-controls')).toBe('first');
    expect(second.hasAttribute('aria-labelledby')).toBe(false);

    element.insertBefore(second, first);
    await settle(element, 2);

    expect(tabOf(element, 'general').getAttribute('aria-controls')).toBe('second');
    expect(second.getAttribute('aria-labelledby')).toBe('general');
    expect(first.hasAttribute('aria-labelledby')).toBe(false);
    expect(first.hidden).toBe(true);
  });

  it('follows child order for keyboard navigation', async () => {
    const element = await mount(THREE_TABS);
    const general = tabOf(element, 'general');
    const network = tabOf(element, 'network');

    element.insertBefore(network, general);
    await settle(element, 2);

    // `general` is still a valid selection, so reordering moves the order, not the selection.
    expect(element.value).toBe('general');
    expect(general.getAttribute('tabindex')).toBe('0');

    await press(element, 'ArrowLeft', general);

    expect(element.value).toBe('network');
  });

  it('releases only the attributes it owns when a child leaves', async () => {
    const element = await mount(THREE_TABS);
    const tab = tabOf(element, 'network');
    const panel = panelFor(element, 'network');

    tab.remove();
    panel.remove();
    await settle(element, 2);

    for (const attribute of ['role', 'aria-selected', 'aria-controls', 'aria-disabled', 'tabindex', 'slot']) {
      expect(tab.hasAttribute(attribute)).toBe(false);
    }

    expect(panel.hasAttribute('role')).toBe(false);
    expect(panel.hasAttribute('aria-labelledby')).toBe(false);
    expect(panel.hidden).toBe(false);
    expect(tab.id).toBe('network');
    expect(panel.getAttribute('for')).toBe('network');
  });

  it('releases its children on disconnect', async () => {
    const element = await mount(THREE_TABS);
    const tab = tabOf(element, 'general');

    element.remove();
    await settle(element, 2);

    expect(tab.hasAttribute('role')).toBe(false);
    expect(tab.hasAttribute('tabindex')).toBe(false);
  });

  it('warns once about a panel whose tab does not exist', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const element = await mount(`
      <mndw-tabs>
        <mndw-tab id="general">General</mndw-tab>
        <mndw-tab-panel for="general">General body</mndw-tab-panel>
        <mndw-tab-panel for="ghost">Orphan</mndw-tab-panel>
      </mndw-tabs>
    `);
    const orphan = panelFor(element, 'ghost');

    expect(orphan.hidden).toBe(true);
    expect(orphan.hasAttribute('aria-labelledby')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('ghost');

    element.value = 'general';

    await settle(element, 2);

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('warns once about a tab with no id and keeps it inert', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const element = await mount(`
      <mndw-tabs>
        <mndw-tab>Nameless</mndw-tab>
        <mndw-tab id="general">General</mndw-tab>
        <mndw-tab-panel for="general">General body</mndw-tab-panel>
      </mndw-tabs>
    `);
    const nameless = element.querySelector<MndwTab>('mndw-tab:not([id])');

    expect(element.value).toBe('general');
    expect(nameless?.getAttribute('role')).toBe('tab');
    expect(nameless?.getAttribute('aria-disabled')).toBe('true');
    expect(nameless?.getAttribute('tabindex')).toBe('-1');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('<mndw-tabs> activation', () => {
  it('activates a clicked tab and reports the new value', async () => {
    const element = await mount(THREE_TABS);
    const changes = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    tabOf(element, 'network').click();
    await settle(element, 2);

    expect(element.value).toBe('network');
    expect(panelFor(element, 'network').hidden).toBe(false);
    expect(panelFor(element, 'general').hidden).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
    expect((changes.mock.calls[0][0] as CustomEvent<{value: string}>).detail).toEqual({value: 'network'});
  });

  it('ignores a click on a disabled tab', async () => {
    const element = await mount(THREE_TABS);
    const changes = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    tabOf(element, 'advanced').click();
    await settle(element, 2);

    expect(element.value).toBe('general');
    expect(changes).not.toHaveBeenCalled();
  });

  it('emits nothing when the active tab is clicked again', async () => {
    const element = await mount(THREE_TABS);
    const changes = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    tabOf(element, 'general').click();
    await settle(element, 2);

    expect(changes).not.toHaveBeenCalled();
  });

  it('emits nothing for a programmatic value change', async () => {
    const element = await mount(THREE_TABS);
    const changes = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);

    element.value = 'network';

    await settle(element, 2);

    expect(panelFor(element, 'network').hidden).toBe(false);
    expect(changes).not.toHaveBeenCalled();
  });

  it('moves focus and selection together, skipping disabled tabs', async () => {
    const element = await mount(THREE_TABS);
    const forward = await press(element, 'ArrowRight', tabOf(element, 'general'));

    expect(element.value).toBe('network');
    expect(forward.defaultPrevented).toBe(true);

    // `advanced` is disabled, so forward from the last enabled tab wraps to the first.
    await press(element, 'ArrowRight', tabOf(element, 'network'));

    expect(element.value).toBe('general');

    await press(element, 'ArrowLeft', tabOf(element, 'general'));

    expect(element.value).toBe('network');
  });

  it('jumps to the first and last enabled tab with Home and End', async () => {
    const element = await mount(THREE_TABS);

    await press(element, 'End', tabOf(element, 'general'));

    expect(element.value).toBe('network');

    await press(element, 'Home', tabOf(element, 'network'));

    expect(element.value).toBe('general');
  });

  it('leaves vertical arrows and activation keys to the page', async () => {
    const element = await mount(THREE_TABS);
    const general = tabOf(element, 'general');

    for (const key of ['ArrowUp', 'ArrowDown', ' ', 'Enter']) {
      const event = await press(element, key, general);

      expect(element.value, `${key} keeps the active tab`).toBe('general');
      expect(event.defaultPrevented, `${key} is not consumed`).toBe(false);
    }
  });

  it('ignores keys outside the tabs matrix', async () => {
    const element = await mount(THREE_TABS);
    const other = await press(element, 'a', tabOf(element, 'general'));

    expect(element.value).toBe('general');
    expect(other.defaultPrevented).toBe(false);
  });

  it('reports one change per keystroke that moves the selection', async () => {
    const element = await mount(THREE_TABS);
    const changes = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    await press(element, 'ArrowRight', tabOf(element, 'general'));
    await press(element, 'Home', tabOf(element, 'network'));

    expect(changes).toHaveBeenCalledTimes(2);
    expect((changes.mock.calls[1][0] as CustomEvent<{value: string}>).detail).toEqual({value: 'general'});
  });
});

describe('<mndw-tabs> change events', () => {
  it('reports a change on the group only', async () => {
    const element = await mount(THREE_TABS);
    const groupChanges = vi.fn();
    const ancestorChanges = vi.fn();
    const legacyChanges = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, groupChanges);
    document.body.addEventListener(MNDW_TAB_CHANGE_EVENT, ancestorChanges);
    element.addEventListener('mndwchange', legacyChanges);
    tabOf(element, 'network').click();
    await settle(element, 2);

    const event = groupChanges.mock.calls[0]?.[0] as CustomEvent<{value: string}>;

    expect(groupChanges).toHaveBeenCalledTimes(1);
    expect(event.detail).toEqual({value: 'network'});
    expect(event.bubbles).toBe(false);
    expect(event.composed).toBe(false);
    expect(event.cancelable).toBe(false);
    expect(ancestorChanges).not.toHaveBeenCalled();
    expect(legacyChanges).not.toHaveBeenCalled();
  });

  it('emits nothing when the active tab is disabled or removed', async () => {
    const element = await mount(THREE_TABS);
    const changes = vi.fn();

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    tabOf(element, 'network').click();
    await settle(element, 2);

    expect(changes).toHaveBeenCalledTimes(1);
    changes.mockClear();

    tabOf(element, 'network').disabled = true;

    await settle(element, 2);

    expect(element.value).toBe('general');
    expect(changes).not.toHaveBeenCalled();

    tabOf(element, 'general').remove();
    await settle(element, 2);

    expect(element.value).toBe('');
    expect(changes).not.toHaveBeenCalled();
  });
});

describe('<mndw-tabs> panel content', () => {
  it.each(['ArrowLeft', 'ArrowRight', 'Home', 'End'])(
    'leaves the tabs keys to a field in a panel (%s)',
    async (key) => {
      const element = await mount(WITH_PANEL_CONTENT);
      const plain = element.querySelector<HTMLInputElement>('#plain');
      const changes = vi.fn();

      if (!plain) {
        throw new Error('missing plain input');
      }

      element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
      plain.focus();

      const event = await press(element, key, plain);

      expect(element.value).toBe('network');
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(plain);
      expect(changes).not.toHaveBeenCalled();
    },
  );

  it.each(['ArrowLeft', 'ArrowRight', 'Home', 'End'])(
    'leaves the tabs keys to a kit field in a panel (%s)',
    async (key) => {
      const element = await mount(WITH_PANEL_CONTENT);
      const kit = element.querySelector<MndwInput>('#kit');
      const changes = vi.fn();

      if (!kit) {
        throw new Error('missing kit input');
      }

      await kit.updateComplete;

      const innerInput = kit.shadowRoot?.querySelector('input');

      if (!innerInput) {
        throw new Error('missing kit inner input');
      }

      element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
      innerInput.focus();

      const event = await press(element, key, innerInput);

      expect(element.value).toBe('network');
      expect(event.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(kit);
      expect(changes).not.toHaveBeenCalled();
    },
  );
});

describe('<mndw-tabs> panel interactions', () => {
  it('ignores a click inside a panel', async () => {
    const element = await mount(WITH_PANEL_CONTENT);
    const changes = vi.fn();
    const inside = element.querySelector<HTMLButtonElement>('#inside');

    if (!inside) {
      throw new Error('missing panel button');
    }

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    tabOf(element, 'general').click();
    await settle(element, 2);

    expect(changes).toHaveBeenCalledTimes(1);
    changes.mockClear();

    element.value = 'network';

    await settle(element, 2);

    inside.click();
    await settle(element, 2);

    expect(element.value).toBe('network');
    expect(changes).not.toHaveBeenCalled();
  });

  it('still follows a key from content inside a tab', async () => {
    const element = await mount(WITH_PANEL_CONTENT);
    const changes = vi.fn();
    const label = element.querySelector<HTMLSpanElement>('#network-label');

    if (!label) {
      throw new Error('missing tab label');
    }

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);

    const event = await press(element, 'ArrowLeft', label);

    expect(element.value).toBe('general');
    expect(event.defaultPrevented).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
    expect((changes.mock.calls[0][0] as CustomEvent<{value: string}>).detail).toEqual({value: 'general'});
  });

  it('still follows a click on content inside a tab', async () => {
    const element = await mount(WITH_PANEL_CONTENT);
    const changes = vi.fn();
    const label = element.querySelector<HTMLSpanElement>('#network-label');

    if (!label) {
      throw new Error('missing tab label');
    }

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);

    element.value = 'general';

    await settle(element, 2);
    label.click();
    await settle(element, 2);

    expect(element.value).toBe('network');
    expect(changes).toHaveBeenCalledTimes(1);
    expect((changes.mock.calls[0][0] as CustomEvent<{value: string}>).detail).toEqual({value: 'network'});
  });
});

describe('<mndw-tabs> nested tabs', () => {
  it('keeps nested tabs apart', async () => {
    const element = await mount(WITH_PANEL_CONTENT);
    const inner = element.querySelector<MndwTabs>('#inner');
    const outerChanges = vi.fn();
    const innerChanges = vi.fn();

    if (!inner) {
      throw new Error('missing inner tabs');
    }

    await settle(inner, 2);
    element.addEventListener(MNDW_TAB_CHANGE_EVENT, outerChanges);
    inner.addEventListener(MNDW_TAB_CHANGE_EVENT, innerChanges);

    const event = await press(inner, 'Home', tabOf(inner, 'two'));

    expect(inner.value).toBe('one');
    expect(document.activeElement).toBe(tabOf(inner, 'one'));
    expect(element.value).toBe('network');
    expect(event.defaultPrevented).toBe(true);
    expect(outerChanges).not.toHaveBeenCalled();
    expect(innerChanges).toHaveBeenCalledTimes(1);
    expect((innerChanges.mock.calls[0][0] as CustomEvent<{value: string}>).detail).toEqual({value: 'one'});
  });
});

describe('<mndw-tabs> panel value events', () => {
  it('does not hear value events from panel content', async () => {
    const element = await mount(WITH_PANEL_CONTENT);
    const plain = element.querySelector<HTMLInputElement>('#plain');
    const changes = vi.fn();

    if (!plain) {
      throw new Error('missing plain input');
    }

    element.addEventListener(MNDW_TAB_CHANGE_EVENT, changes);
    tabOf(element, 'general').click();
    await settle(element, 2);

    expect(changes).toHaveBeenCalledTimes(1);
    changes.mockClear();
    plain.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
    plain.dispatchEvent(new Event('change', {bubbles: true}));

    expect(changes).not.toHaveBeenCalled();
  });
});

describe('<mndw-tabs> re-parenting', () => {
  it('restores tab relationships and the selected panel without a child mutation', async () => {
    const element = await mount(THREE_TABS);
    const tab = tabOf(element, 'general');
    const general = panelFor(element, 'general');
    const network = panelFor(element, 'network');

    reparentElement(element);
    await element.updateComplete;

    expect(tab.getAttribute('role')).toBe('tab');
    expect(tab.getAttribute('slot')).toBe('tab');
    expect(general.hidden).toBe(false);
    expect(network.hidden).toBe(true);
  });
});
