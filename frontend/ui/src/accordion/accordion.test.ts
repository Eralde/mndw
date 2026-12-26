// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {defineComponents, mount as mountComponent, settle} from '../testing/index.js';
import {MNDW_ACCORDION_ITEM_TAG, MNDW_ACCORDION_TOGGLE_EVENT, MndwAccordionItem} from './accordion-item.js';
import {MNDW_ACCORDION_TAG, MndwAccordion} from './accordion.js';

defineComponents([MNDW_ACCORDION_TAG, MndwAccordion], [MNDW_ACCORDION_ITEM_TAG, MndwAccordionItem]);

afterEach(() => {
  vi.restoreAllMocks();
});

const THREE_ITEMS = `
  <mndw-accordion>
    <mndw-accordion-item id="general">
      <span slot="title">General</span>
      <input id="general-content">
    </mndw-accordion-item>
    <mndw-accordion-item id="network">
      <span slot="title">Network</span>
    </mndw-accordion-item>
    <mndw-accordion-item id="advanced" disabled>
      <span slot="title">Advanced</span>
    </mndw-accordion-item>
  </mndw-accordion>
`;

const WITH_SLOTS = `
  <mndw-accordion>
    <mndw-accordion-item id="general">
      <span slot="title">General</span>
      <span slot="actions"><button id="action" type="button">Action</button></span>
      <span slot="status">Load failed</span>
      <input id="general-content">
    </mndw-accordion-item>
    <mndw-accordion-item id="network">
      <span slot="title">Network</span>
    </mndw-accordion-item>
  </mndw-accordion>
`;

function need<T extends Element>(node: T | null | undefined, what: string): T {
  if (!node) {
    throw new Error(`missing ${what}`);
  }

  return node;
}

function triggerOf(element: MndwAccordionItem): HTMLButtonElement {
  return need(element.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]'), 'trigger');
}

function itemOf(element: MndwAccordion, id: string): MndwAccordionItem {
  return need(element.querySelector<MndwAccordionItem>(`${MNDW_ACCORDION_ITEM_TAG}#${id}`), `item ${id}`);
}

function itemsOf(element: MndwAccordion): MndwAccordionItem[] {
  return [...element.querySelectorAll<MndwAccordionItem>(MNDW_ACCORDION_ITEM_TAG)];
}

async function mount(html: string): Promise<MndwAccordion> {
  const element = await mountComponent(html, MNDW_ACCORDION_TAG);

  await settle(element, 2);

  return element;
}

async function press(element: MndwAccordion, key: string, from: EventTarget): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {key, bubbles: true, composed: true, cancelable: true});

  from.dispatchEvent(event);
  await settle(element, 2);

  return event;
}

function focusedItem(items: MndwAccordionItem[]): MndwAccordionItem | null {
  return items.find((item) => {
    const trigger = triggerOf(item);

    return document.activeElement === item || document.activeElement === trigger;
  }) ?? null;
}

describe('<mndw-accordion> configuration', () => {
  it('applies the documented defaults and reflects them', async () => {
    const element = await mount(THREE_ITEMS);

    expect(element.multiple).toBe(false);
    expect(element.chevron).toBe('start');
    expect(element.size).toBe('md');
    expect(element.bordered).toBe(false);
    expect(element.getAttribute('multiple')).toBeNull();
    expect(element.getAttribute('bordered')).toBeNull();
    expect(element.getAttribute('chevron')).toBe('start');
    expect(element.getAttribute('size')).toBe('md');
  });

  it('reads the multiple and chevron attributes', async () => {
    const element = await mount(THREE_ITEMS.replace('<mndw-accordion>', '<mndw-accordion multiple chevron="end">'));

    expect(element.multiple).toBe(true);
    expect(element.chevron).toBe('end');
  });

  it('inherits the size to the items through the kit control metrics', async () => {
    const element = await mount(THREE_ITEMS.replace('<mndw-accordion>', '<mndw-accordion size="sm">'));

    expect(element.size).toBe('sm');

    const groupCss = MndwAccordion.styles.cssText;

    expect(groupCss).toContain('--_mndw-control-h: var(--mndw-control-h-lg)');
    expect(groupCss).toContain(':host([size=\'sm\'])');
    expect(groupCss).toContain('--_mndw-control-h: var(--mndw-control-h);');

    const itemCss = MndwAccordionItem.styles.cssText;

    expect(itemCss).toContain('var(--_mndw-control-h, var(--mndw-control-h))');
    expect(itemCss).toContain('var(--_mndw-control-padding, var(--mndw-space-3))');
  });

  it('places actions after the title and before the chevron at the end', async () => {
    const element = await mount(THREE_ITEMS);
    const header = need(itemOf(element, 'general').shadowRoot?.querySelector<HTMLElement>('[part="header"]'), 'header');
    const order = [...header.children].map((child) => child.getAttribute('part'));

    expect(order).toEqual(['trigger', 'actions', 'chevron']);

    const css = MndwAccordion.styles.cssText;

    expect(css).toContain('--_mndw-accordion-actions-order: 2');
    expect(css).toContain('--_mndw-accordion-chevron-order: 0');
    expect(css).toContain('::slotted(mndw-accordion-item)');
    expect(css).toContain('font: var(--mndw-type-heading-2);');
    expect(css).toContain('font: var(--mndw-type-heading-3);');
    expect(css).toContain(':host([chevron=\'end\'])');
    expect(css).toContain('--_mndw-accordion-actions-order: 1');
    expect(css).toContain('--_mndw-accordion-chevron-order: 2');
  });
});

describe('<mndw-accordion> bordered', () => {
  it('draws the outer box only with bordered, and reflects the flag', async () => {
    const element = await mount(THREE_ITEMS.replace('<mndw-accordion>', '<mndw-accordion bordered>'));

    expect(element.bordered).toBe(true);

    element.bordered = false;

    await settle(element, 2);

    expect(element.hasAttribute('bordered')).toBe(false);

    element.bordered = true;

    await settle(element, 2);

    expect(element.getAttribute('bordered')).toBe('');

    const css = MndwAccordion.styles.cssText;
    const plain = css.slice(css.indexOf(':host {'), css.indexOf(':host([size=\'sm\'])'));
    const bordered = css.slice(css.indexOf(':host([bordered]) {'));

    expect(plain).not.toMatch(/border\s*:/u);
    expect(bordered).toContain('border: var(--mndw-border-w) solid var(--mndw-border);');
    expect(bordered).toContain('border-radius: var(--mndw-radius-md);');
    expect(bordered).toContain('--_mndw-control-padding: var(--mndw-space-3);');
    expect(bordered).toContain('--_mndw-accordion-chip: var(--mndw-control-hover);');
    expect(bordered).toContain(
      '--_mndw-accordion-chip-hover: color-mix(in srgb, var(--mndw-control-hover) 80%, var(--mndw-text));',
    );
    expect(plain).toContain('--_mndw-accordion-chip: var(--mndw-surface-hover);');
    expect(plain).toContain('--_mndw-accordion-chip-hover: var(--mndw-control-hover);');
  });

  it('lets a nested accordion follow its own bordered flag', async () => {
    const element = await mount(`
      <mndw-accordion bordered>
        <mndw-accordion-item open>
          <span slot="title">Outer</span>
          <mndw-accordion id="inner">
            <mndw-accordion-item><span slot="title">Inner</span></mndw-accordion-item>
          </mndw-accordion>
        </mndw-accordion-item>
      </mndw-accordion>
    `);
    const inner = need(element.querySelector<MndwAccordion>('#inner'), 'inner accordion');

    expect(element.bordered).toBe(true);
    expect(inner.bordered).toBe(false);
    expect(inner.hasAttribute('bordered')).toBe(false);
  });
});

describe('<mndw-accordion> open state', () => {
  it('closes the other items when one opens in single mode', async () => {
    const element = await mount(THREE_ITEMS);
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');
    const changes = vi.fn();

    general.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    network.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    triggerOf(general).click();
    await settle(element, 2);

    expect(general.open).toBe(true);
    expect(network.open).toBe(false);

    triggerOf(network).click();
    await settle(element, 2);

    expect(general.open).toBe(false);
    expect(network.open).toBe(true);
    expect(changes).toHaveBeenCalledTimes(2);
    expect((changes.mock.calls[1][0] as CustomEvent<{open: boolean}>).detail).toEqual({open: true});
  });

  it('reports a toggle on the item only, not on the container', async () => {
    const element = await mount(THREE_ITEMS);
    const general = itemOf(element, 'general');
    const onContainer = vi.fn();
    const onItem = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, onContainer);
    general.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, onItem);
    triggerOf(general).click();
    await settle(element, 2);

    expect(onItem).toHaveBeenCalledTimes(1);
    expect(onContainer).not.toHaveBeenCalled();
  });

  it('keeps several items open in multiple mode', async () => {
    const element = await mount(THREE_ITEMS.replace('<mndw-accordion>', '<mndw-accordion multiple>'));
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');

    triggerOf(general).click();
    triggerOf(network).click();
    await settle(element, 2);

    expect(general.open).toBe(true);
    expect(network.open).toBe(true);
  });

  it('closes siblings when an item is revealed from outside, without reporting a toggle', async () => {
    const element = await mount(THREE_ITEMS);
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');
    const changes = vi.fn();

    general.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    network.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);

    general.open = true;

    await settle(element, 2);

    expect(general.open).toBe(true);

    network.open = true;

    await settle(element, 2);

    expect(general.open).toBe(false);
    expect(network.open).toBe(true);
    expect(changes).not.toHaveBeenCalled();
  });

  it('keeps the last opened item when multiple is turned off', async () => {
    const element = await mount(THREE_ITEMS.replace('<mndw-accordion>', '<mndw-accordion multiple>'));
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');

    general.open = true;

    await settle(element, 2);

    network.open = true;

    await settle(element, 2);

    expect(general.open).toBe(true);
    expect(network.open).toBe(true);

    element.multiple = false;

    await settle(element, 2);

    expect(general.open).toBe(false);
    expect(network.open).toBe(true);
  });

  it('ignores items made disabled after they were open', async () => {
    const element = await mount(THREE_ITEMS);
    const general = itemOf(element, 'general');

    triggerOf(general).click();
    await settle(element, 2);

    general.disabled = true;

    await settle(element, 2);

    expect(general.open).toBe(true);
    expect(triggerOf(general).disabled).toBe(true);
  });
});

describe('<mndw-accordion> keyboard navigation', () => {
  it('moves between enabled triggers with ArrowDown and ArrowUp, wrapping', async () => {
    const element = await mount(THREE_ITEMS);
    const items = itemsOf(element);
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');

    triggerOf(general).focus();

    expect(focusedItem(items)).toBe(general);

    const down = await press(element, 'ArrowDown', triggerOf(general));

    expect(down.defaultPrevented).toBe(true);
    expect(focusedItem(items)).toBe(network);

    const wrapped = await press(element, 'ArrowDown', triggerOf(network));

    expect(wrapped.defaultPrevented).toBe(true);
    expect(focusedItem(items)).toBe(general);

    const up = await press(element, 'ArrowUp', triggerOf(general));

    expect(up.defaultPrevented).toBe(true);
    expect(focusedItem(items)).toBe(network);
  });

  it('jumps to the first and last enabled trigger with Home and End', async () => {
    const element = await mount(THREE_ITEMS);
    const items = itemsOf(element);
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');

    triggerOf(network).focus();

    const home = await press(element, 'Home', triggerOf(network));

    expect(home.defaultPrevented).toBe(true);
    expect(focusedItem(items)).toBe(general);

    const end = await press(element, 'End', triggerOf(general));

    expect(end.defaultPrevented).toBe(true);
    expect(focusedItem(items)).toBe(network);
  });

  it('moves focus without opening the item', async () => {
    const element = await mount(THREE_ITEMS);
    const items = itemsOf(element);
    const general = itemOf(element, 'general');
    const network = itemOf(element, 'network');

    triggerOf(general).focus();
    await press(element, 'ArrowDown', triggerOf(general));

    expect(focusedItem(items)).toBe(network);
    expect(general.open).toBe(false);
    expect(network.open).toBe(false);
  });

  it('never focuses a disabled item', async () => {
    const element = await mount(THREE_ITEMS);
    const items = itemsOf(element);
    const network = itemOf(element, 'network');
    const advanced = itemOf(element, 'advanced');
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    triggerOf(advanced).click();
    triggerOf(network).focus();
    await press(element, 'ArrowDown', triggerOf(network));

    expect(focusedItem(items)).not.toBe(advanced);
    expect(focusedItem(items)).toBe(itemsOf(element)[0]);
    expect(advanced.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();
  });

  it('leaves keys pressed in the actions slot to the action', async () => {
    const element = await mount(WITH_SLOTS);
    const general = itemOf(element, 'general');
    const action = need(element.querySelector<HTMLButtonElement>('#action'), 'action button');

    action.focus();

    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' ']) {
      const event = await press(element, key, action);

      expect(event.defaultPrevented, `${key} is not consumed`).toBe(false);
      expect(document.activeElement).toBe(action);
      expect(general.open).toBe(false);
    }
  });

  it('leaves keys pressed in the status slot to the page', async () => {
    const element = await mount(WITH_SLOTS);
    const general = itemOf(element, 'general');
    const status = need(element.querySelector<HTMLElement>('[slot="status"]'), 'status message');

    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
      const event = await press(element, key, status);

      expect(event.defaultPrevented, `${key} is not consumed`).toBe(false);
      expect(general.open).toBe(false);
    }
  });

  it('leaves keys pressed in the panel to its content', async () => {
    const element = await mount(WITH_SLOTS);
    const general = itemOf(element, 'general');
    const input = need(element.querySelector<HTMLInputElement>('#general-content'), 'panel input');

    general.open = true;

    await settle(element, 2);
    input.focus();

    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
      const event = await press(element, key, input);

      expect(event.defaultPrevented, `${key} is not consumed`).toBe(false);
      expect(document.activeElement).toBe(input);
    }
  });
});

describe('<mndw-accordion> nesting', () => {
  it('does not let a nested accordion close the outer items', async () => {
    const element = await mount(`
      <mndw-accordion>
        <mndw-accordion-item id="outer-a">
          <span slot="title">Outer A</span>
          <mndw-accordion id="inner">
            <mndw-accordion-item id="inner-a"><span slot="title">Inner A</span></mndw-accordion-item>
          </mndw-accordion>
        </mndw-accordion-item>
        <mndw-accordion-item id="outer-b"><span slot="title">Outer B</span></mndw-accordion-item>
      </mndw-accordion>
    `);
    const outerA = itemOf(element, 'outer-a');
    const outerB = itemOf(element, 'outer-b');
    const inner = need(element.querySelector<MndwAccordion>('#inner'), 'inner accordion');
    const innerA = need(element.querySelector<MndwAccordionItem>('#inner-a'), 'inner item');

    outerA.open = true;

    await settle(element, 2);

    expect(outerA.open).toBe(true);

    triggerOf(innerA).click();
    await settle(inner, 2);

    expect(innerA.open).toBe(true);
    expect(outerA.open).toBe(true);
    expect(outerB.open).toBe(false);
  });
});
