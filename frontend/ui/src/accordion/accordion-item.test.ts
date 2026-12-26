// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {defineComponents, mount as mountComponent, settle} from '../testing/index.js';
import {MNDW_ACCORDION_ITEM_TAG, MNDW_ACCORDION_TOGGLE_EVENT, MndwAccordionItem} from './accordion-item.js';

defineComponents([MNDW_ACCORDION_ITEM_TAG, MndwAccordionItem]);

afterEach(() => {
  vi.restoreAllMocks();
});

const SLOTTED_ITEM = `
  <mndw-accordion-item>
    <span slot="title">Advanced</span>
    <span slot="actions"><button id="action" type="button">Action</button></span>
    <span slot="status">Load failed</span>
    <input id="content">
  </mndw-accordion-item>
`;

function need<T extends Element>(node: T | null | undefined, what: string): T {
  if (!node) {
    throw new Error(`missing ${what}`);
  }

  return node;
}

function part<T extends Element>(element: MndwAccordionItem, name: string): T {
  return need(element.shadowRoot?.querySelector<T>(`[part="${name}"]`), `${name} part`);
}

function triggerOf(element: MndwAccordionItem): HTMLButtonElement {
  return part<HTMLButtonElement>(element, 'trigger');
}

function panelOf(element: MndwAccordionItem): HTMLElement {
  return part<HTMLElement>(element, 'panel');
}

function chevronOf(element: MndwAccordionItem): HTMLElement {
  return part<HTMLElement>(element, 'chevron');
}

async function mount(html: string): Promise<MndwAccordionItem> {
  const element = await mountComponent(html, MNDW_ACCORDION_ITEM_TAG);

  await settle(element, 2);

  return element;
}

async function press(element: MndwAccordionItem, key: string, from: EventTarget): Promise<KeyboardEvent> {
  const event = new KeyboardEvent('keydown', {key, bubbles: true, composed: true, cancelable: true});

  from.dispatchEvent(event);
  await settle(element, 2);

  return event;
}

describe('<mndw-accordion-item> defaults', () => {
  it('starts closed and enabled', async () => {
    const element = await mount('<mndw-accordion-item>Body</mndw-accordion-item>');

    expect(element.open).toBe(false);
    expect(element.disabled).toBe(false);
    expect(element.hasAttribute('open')).toBe(false);
    expect(triggerOf(element).getAttribute('aria-expanded')).toBe('false');
    expect(panelOf(element).hidden).toBe(true);
  });

  it('reflects open and disabled', async () => {
    const element = await mount('<mndw-accordion-item>Body</mndw-accordion-item>');

    element.open = true;
    element.disabled = true;

    await settle(element, 2);

    expect(element.hasAttribute('open')).toBe(true);
    expect(element.hasAttribute('disabled')).toBe(true);
    expect(triggerOf(element).disabled).toBe(true);

    element.open = false;
    element.disabled = false;

    await settle(element, 2);

    expect(element.hasAttribute('open')).toBe(false);
    expect(element.hasAttribute('disabled')).toBe(false);
  });
});

describe('<mndw-accordion-item> focus', () => {
  it('moves focus from the host to the trigger', async () => {
    const element = await mount(SLOTTED_ITEM);

    element.focus({preventScroll: true});
    await settle(element, 2);

    expect(document.activeElement === element || document.activeElement === triggerOf(element)).toBe(true);
    expect(element.shadowRoot?.activeElement).toBe(triggerOf(element));
  });
});

describe('<mndw-accordion-item> ARIA', () => {
  it('gives the trigger and the panel stable ids and points them at each other', async () => {
    const element = await mount(SLOTTED_ITEM);
    const trigger = triggerOf(element);
    const panel = panelOf(element);

    expect(trigger.id).toMatch(/^mndw-accordion-trigger-\d+$/u);
    expect(panel.id).toMatch(/^mndw-accordion-panel-\d+$/u);
    expect(trigger.getAttribute('aria-controls')).toBe(panel.id);
    expect(panel.getAttribute('role')).toBe('region');
    expect(panel.getAttribute('aria-labelledby')).toBe(trigger.id);

    const triggerId = trigger.id;
    const panelId = panel.id;

    element.open = true;

    await settle(element, 2);

    expect(trigger.id).toBe(triggerId);
    expect(panel.id).toBe(panelId);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(panel.hidden).toBe(false);
  });

  it('keeps the trigger out of the actions slot and exposes the title inside it', async () => {
    const element = await mount(SLOTTED_ITEM);
    const trigger = triggerOf(element);
    const actions = part<HTMLElement>(element, 'actions');

    expect(element.querySelector('[slot="title"]')?.textContent).toContain('Advanced');
    expect(trigger.querySelector('slot[name="title"]')).not.toBeNull();
    expect(trigger.contains(actions)).toBe(false);
    expect(element.querySelector('#action')).not.toBeNull();
  });
});

describe('<mndw-accordion-item> heading level', () => {
  it('leaves the header unchanged without heading-level', async () => {
    const element = await mount(SLOTTED_ITEM);
    const header = part<HTMLElement>(element, 'header');

    expect(header.querySelector('[part="heading"]')).toBeNull();
    expect(triggerOf(element).parentElement).toBe(header);
    expect(element.hasAttribute('heading-level')).toBe(false);
  });

  it('wraps the trigger in a heading with the level as aria-level', async () => {
    const element = await mount(
      SLOTTED_ITEM.replace('<mndw-accordion-item>', '<mndw-accordion-item heading-level="3">'),
    );
    const heading = part<HTMLElement>(element, 'heading');
    const header = part<HTMLElement>(element, 'header');

    expect(heading.getAttribute('role')).toBe('heading');
    expect(heading.getAttribute('aria-level')).toBe('3');
    expect(heading.contains(triggerOf(element))).toBe(true);
    expect(heading.contains(part(element, 'actions'))).toBe(false);
    expect(heading.parentElement).toBe(header);
  });

  it('reflects heading-level and ignores values outside 1-6', async () => {
    const element = await mount(SLOTTED_ITEM);

    element.headingLevel = 2;

    await settle(element, 2);

    expect(element.getAttribute('heading-level')).toBe('2');
    expect(part<HTMLElement>(element, 'heading').getAttribute('aria-level')).toBe('2');

    for (const invalid of [0, 7, 2.5]) {
      element.headingLevel = invalid;

      await settle(element, 2);

      expect(element.shadowRoot?.querySelector('[part="heading"]'), `${invalid}`).toBeNull();
    }
  });
});

describe('<mndw-accordion-item> user toggles', () => {
  it('opens and closes on a trigger click and reports each change', async () => {
    const element = await mount(SLOTTED_ITEM);
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    triggerOf(element).click();
    await settle(element, 2);

    expect(element.open).toBe(true);
    expect(panelOf(element).hidden).toBe(false);

    const opened = changes.mock.calls[0][0] as CustomEvent<{open: boolean}>;

    expect(opened.detail).toEqual({open: true});
    expect(opened.bubbles).toBe(false);
    expect(opened.composed).toBe(false);
    expect(opened.cancelable).toBe(false);

    triggerOf(element).click();
    await settle(element, 2);

    expect(element.open).toBe(false);
    expect(panelOf(element).hidden).toBe(true);
    expect(changes).toHaveBeenCalledTimes(2);
    expect((changes.mock.calls[1][0] as CustomEvent<{open: boolean}>).detail).toEqual({open: false});
  });

  it('leaves Enter and Space activation to the native button', async () => {
    const element = await mount(SLOTTED_ITEM);
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);

    for (const key of ['Enter', ' ']) {
      const event = await press(element, key, triggerOf(element));

      expect(event.defaultPrevented, `${key} is not consumed`).toBe(false);
    }

    expect(element.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();

    triggerOf(element).click();
    await settle(element, 2);

    expect(element.open).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('consumes a held Enter or Space repeat without toggling', async () => {
    const element = await mount(SLOTTED_ITEM);
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);

    for (const key of ['Enter', ' ']) {
      const event = new KeyboardEvent('keydown', {key, repeat: true, bubbles: true, composed: true, cancelable: true});

      triggerOf(element).dispatchEvent(event);

      expect(event.defaultPrevented, `${key} repeat is consumed`).toBe(true);
    }

    await settle(element, 2);

    expect(element.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();

    triggerOf(element).click();
    await settle(element, 2);

    expect(element.open).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('toggles from a chevron click', async () => {
    const element = await mount(SLOTTED_ITEM);
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    chevronOf(element).click();
    await settle(element, 2);

    expect(element.open).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(chevronOf(element).getAttribute('aria-hidden')).toBe('true');
  });

  it('ignores clicks and keys while disabled', async () => {
    const element = await mount('<mndw-accordion-item disabled>Body</mndw-accordion-item>');
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    triggerOf(element).click();
    chevronOf(element).click();
    await press(element, 'Enter', triggerOf(element));
    await press(element, ' ', triggerOf(element));
    await settle(element, 2);

    expect(element.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();
  });
});

describe('<mndw-accordion-item> outside open', () => {
  it('applies an outside open without reporting a user toggle', async () => {
    const element = await mount(SLOTTED_ITEM);
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);

    element.open = true;

    await settle(element, 2);

    expect(panelOf(element).hidden).toBe(false);
    expect(triggerOf(element).getAttribute('aria-expanded')).toBe('true');
    expect(changes).not.toHaveBeenCalled();

    element.open = false;

    await settle(element, 2);

    expect(panelOf(element).hidden).toBe(true);
    expect(changes).not.toHaveBeenCalled();
  });
});

describe('<mndw-accordion-item> actions slot', () => {
  it('hosts interactive content without toggling the item', async () => {
    const element = await mount(SLOTTED_ITEM);
    const actions = part<HTMLElement>(element, 'actions');
    const action = need(element.querySelector<HTMLButtonElement>('#action'), 'action button');
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);
    action.click();
    await settle(element, 2);

    expect(actions.hidden).toBe(false);
    expect(element.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();

    const enter = await press(element, 'Enter', action);
    const space = await press(element, ' ', action);

    expect(enter.defaultPrevented).toBe(false);
    expect(space.defaultPrevented).toBe(false);
    expect(element.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();
  });

  it('takes no space while the slot is empty and follows slot changes', async () => {
    const element = await mount('<mndw-accordion-item><span slot="title">Title</span></mndw-accordion-item>');
    const actions = part<HTMLElement>(element, 'actions');

    expect(actions.hidden).toBe(true);

    const action = document.createElement('button');

    action.slot = 'actions';
    action.textContent = 'Action';

    element.append(action);
    await settle(element, 2);

    expect(actions.hidden).toBe(false);

    action.remove();
    await settle(element, 2);

    expect(actions.hidden).toBe(true);
  });
});

describe('<mndw-accordion-item> status slot', () => {
  it('stays visible while the item is closed and never toggles it', async () => {
    const element = await mount(SLOTTED_ITEM);
    const status = part<HTMLElement>(element, 'status');
    const message = need(element.querySelector<HTMLElement>('[slot="status"]'), 'status message');
    const changes = vi.fn();

    element.addEventListener(MNDW_ACCORDION_TOGGLE_EVENT, changes);

    expect(element.open).toBe(false);
    expect(panelOf(element).hidden).toBe(true);
    expect(status.hidden).toBe(false);
    expect(message.textContent).toContain('Load failed');

    message.click();

    const enter = await press(element, 'Enter', message);
    const space = await press(element, ' ', message);

    expect(enter.defaultPrevented).toBe(false);
    expect(space.defaultPrevented).toBe(false);
    expect(element.open).toBe(false);
    expect(changes).not.toHaveBeenCalled();
  });

  it('takes no space while the slot is empty and follows slot changes', async () => {
    const element = await mount('<mndw-accordion-item><span slot="title">Title</span></mndw-accordion-item>');
    const status = part<HTMLElement>(element, 'status');

    expect(status.hidden).toBe(true);

    const message = document.createElement('span');

    message.slot = 'status';
    message.textContent = 'Load failed';

    element.append(message);
    await settle(element, 2);

    expect(status.hidden).toBe(false);

    message.remove();
    await settle(element, 2);

    expect(status.hidden).toBe(true);
  });
});

describe('<mndw-accordion-item> styling', () => {
  it('draws the chevron as a chip from palette tokens and stops its motion when asked', () => {
    const css = MndwAccordionItem.styles.cssText;

    expect(css).toMatch(
      /\.chevron\s*\{[^}]*background:\s*var\(--_mndw-accordion-chip, var\(--mndw-surface-hover\)\);[^}]*color:\s*var\(--mndw-text\);/u,
    );
    expect(css).toContain('background: var(--_mndw-accordion-chip-hover, var(--mndw-control-hover))');
    expect(css).toContain('.header:has(.trigger:hover) .chevron');
    expect(css).toContain('font: inherit;');
    expect(css).toContain('font: var(--mndw-type-heading-2);');
    expect(css).toContain('font: var(--mndw-type-body);');
    expect(css).toContain('/* type-exception: icon */');
    expect(css).toContain('rotate(180deg)');
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/u);
    expect(css).toContain('transition: none');
    expect(css).toContain('var(--mndw-border)');
    expect(css).toContain('var(--mndw-radius-sm)');
    expect(css).toMatch(/\.trigger:focus-visible\s*\{\s*outline:\s*none;\s*\}/u);
    expect(css).toMatch(
      /\.header:has\(\.trigger:focus-visible\) \.chevron\s*\{[^}]*outline:\s*var\(--mndw-focus-w\) solid/u,
    );
    expect(css).not.toContain('outline-offset: calc(-1 * var(--mndw-focus-w))');
    expect(css).toMatch(/\.heading\s*\{[^}]*order:\s*1;/u);
    expect(css).toMatch(/\[hidden\]\s*\{\s*display: none;/u);
    expect(css).not.toContain('.header:hover');
  });
});
