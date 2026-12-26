// @vitest-environment happy-dom
import {beforeAll, describe, expect, it, vi} from 'vitest';
import {tabbableElements} from '../focus.js';
import {defineComponents, mount} from '../testing/index.js';
import {MNDW_BUTTON_TAG, MndwButton} from '../button/button.js';
import {MNDW_STATUS_NOTICE_TAG, MndwStatusNotice} from './status-notice.js';

beforeAll(() => {
  defineComponents([MNDW_STATUS_NOTICE_TAG, MndwStatusNotice], [MNDW_BUTTON_TAG, MndwButton]);
});

function part(element: MndwStatusNotice, name: string): HTMLElement {
  const found = element.shadowRoot?.querySelector<HTMLElement>(`[part~="${name}"]`);

  if (!found) {
    throw new Error(`missing part ${name}`);
  }

  return found;
}

function liveRegion(element: MndwStatusNotice): HTMLElement {
  return part(element, 'message');
}

function slotNamed(element: MndwStatusNotice, name: string | null): HTMLSlotElement {
  const selector = name === null ? 'slot:not([name])' : `slot[name="${name}"]`;
  const found = element.shadowRoot?.querySelector<HTMLSlotElement>(selector);

  if (!found) {
    throw new Error(`missing slot ${name ?? 'default'}`);
  }

  return found;
}

function need<T extends Element>(node: T | null | undefined, what: string): T {
  if (!node) {
    throw new Error(`missing ${what}`);
  }

  return node;
}

function shadowOf(element: Element): ShadowRoot {
  if (!element.shadowRoot) {
    throw new Error('missing shadow root');
  }

  return element.shadowRoot;
}

function ownText(element: MndwStatusNotice): string {
  const clone = shadowOf(element).cloneNode(true) as ShadowRoot;

  for (const slot of clone.querySelectorAll('slot')) {
    slot.remove();
  }

  for (const style of clone.querySelectorAll('style')) {
    style.remove();
  }

  return (clone.textContent ?? '').trim();
}

const FULL = `
  <mndw-status-notice tone="warning">
    Showing data from 10:04.
    <span slot="details">Next attempt in <span data-tick>30</span> s</span>
    <mndw-button slot="actions" size="sm">Retry</mndw-button>
  </mndw-status-notice>
`;

describe('<mndw-status-notice> tones', () => {
  it('defaults to info and reflects tone to the attribute', async () => {
    const element = await mount('<mndw-status-notice>Saved</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);

    expect(element.tone).toBe('info');
    expect(element.getAttribute('tone')).toBe('info');

    element.tone = 'error';
    await element.updateComplete;

    expect(element.getAttribute('tone')).toBe('error');
  });

  it('reads tone from the attribute', async () => {
    const element = await mount(
      '<mndw-status-notice tone="warning">Stale</mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );

    expect(element.tone).toBe('warning');
  });

  it('colors each tone from its own token pair and falls back to info', () => {
    const css = String(MndwStatusNotice.styles);
    const block = (selector: string): string => {
      const start = css.indexOf(selector);

      expect(start, selector).toBeGreaterThanOrEqual(0);

      return css.slice(start, css.indexOf('}', start));
    };

    expect(block(':host {')).toContain('var(--mndw-info)');
    expect(block('.notice.box {')).toContain('var(--mndw-info-bg)');
    expect(block(':host([tone=\'warning\']) {')).toContain('var(--mndw-warning)');
    expect(block(':host([tone=\'warning\']) .notice.box')).toContain('var(--mndw-warning-bg)');
    expect(block(':host([tone=\'error\']) {')).toContain('var(--mndw-danger)');
    expect(block(':host([tone=\'error\']) .notice.box')).toContain('var(--mndw-danger-bg)');
  });

  it('treats an unknown tone as info', async () => {
    const element = await mount('<mndw-status-notice tone="loud">x</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);

    expect(liveRegion(element).getAttribute('role')).toBe('status');
  });
});

describe('<mndw-status-notice> slots', () => {
  it('puts the default slot, details and actions in their own parts', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);

    expect(part(element, 'message').contains(slotNamed(element, null))).toBe(true);
    expect(part(element, 'details').contains(slotNamed(element, 'details'))).toBe(true);
    expect(part(element, 'actions').contains(slotNamed(element, 'actions'))).toBe(true);
    expect(slotNamed(element, 'actions').assignedElements()[0]?.textContent).toBe('Retry');
  });

  it('hides the details and actions parts while their slots are empty', async () => {
    const element = await mount('<mndw-status-notice>Only a message</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);

    expect(part(element, 'details').hidden).toBe(true);
    expect(part(element, 'actions').hidden).toBe(true);
    expect(part(element, 'message').hidden).toBe(false);
  });

  it('shows details and actions once content is slotted, and hides them again when it is removed', async () => {
    const element = await mount('<mndw-status-notice>Message</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);
    const details = document.createElement('span');

    details.slot = 'details';
    details.textContent = 'More';

    element.append(details);
    slotNamed(element, 'details').dispatchEvent(new Event('slotchange'));
    await element.updateComplete;

    expect(part(element, 'details').hidden).toBe(false);

    details.remove();
    slotNamed(element, 'details').dispatchEvent(new Event('slotchange'));
    await element.updateComplete;

    expect(part(element, 'details').hidden).toBe(true);
  });

  it('shows no text of its own', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);

    expect(ownText(element)).toBe('');
  });
});

describe('<mndw-status-notice> announcement', () => {
  it('announces info and warning politely as a status and error assertively as an alert', async () => {
    const element = await mount('<mndw-status-notice>Message</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);

    expect(liveRegion(element).getAttribute('role')).toBe('status');
    expect(liveRegion(element).hasAttribute('aria-live')).toBe(false);
    expect(liveRegion(element).hasAttribute('aria-busy')).toBe(false);

    element.tone = 'warning';
    await element.updateComplete;

    expect(liveRegion(element).getAttribute('role')).toBe('status');

    element.tone = 'error';
    await element.updateComplete;

    expect(liveRegion(element).getAttribute('role')).toBe('alert');
  });

  it('reads the whole message again when it changes', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);

    expect(liveRegion(element).getAttribute('aria-atomic')).toBe('true');
  });

  it('makes only the default slot part of the live region', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);
    const region = liveRegion(element);

    expect(region.contains(slotNamed(element, null))).toBe(true);
    expect(region.contains(slotNamed(element, 'details'))).toBe(false);
    expect(region.contains(slotNamed(element, 'actions'))).toBe(false);
  });

  it('keeps a countdown tick in details out of every node the live region holds', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);
    const tick = need(element.querySelector<HTMLElement>('[data-tick]'), 'tick');
    const region = liveRegion(element);
    const assignedToRegion = [...region.querySelectorAll('slot')].flatMap((slot) =>
      slot.assignedNodes({flatten: true})
    );

    tick.textContent = '29';

    expect(assignedToRegion.some((node) => node === tick || node.contains(tick))).toBe(false);
    expect(assignedToRegion.map((node) => node.textContent).join('')).not.toContain('Next attempt');
  });

  it('keeps the same live region node across message and tone changes', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);
    const region = liveRegion(element);

    element.tone = 'error';
    await element.updateComplete;
    element.tone = 'info';
    await element.updateComplete;

    expect(liveRegion(element)).toBe(region);
  });

  it('adds no live attribute outside the message', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);
    const region = liveRegion(element);
    const others = [...shadowOf(element).querySelectorAll('*')].filter((node) =>
      !region.contains(node) && node !== region
    );

    for (const node of others) {
      expect(node.hasAttribute('aria-live'), node.outerHTML).toBe(false);
      expect(['status', 'alert', 'log']).not.toContain(node.getAttribute('role'));
    }
  });

  it('makes no live region of the host itself', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);

    for (const name of ['aria-live', 'aria-atomic', 'aria-relevant', 'aria-busy', 'role']) {
      expect(element.hasAttribute(name), name).toBe(false);
    }
  });

  it('leaves the live region at its role default: no aria-live override and not busy', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);

    for (const tone of ['info', 'warning', 'error'] as const) {
      element.tone = tone;
      await element.updateComplete;

      expect(liveRegion(element).hasAttribute('aria-live'), tone).toBe(false);
      expect(liveRegion(element).hasAttribute('aria-busy'), tone).toBe(false);
    }
  });
});

describe('<mndw-status-notice> box', () => {
  const boxed = (element: MndwStatusNotice): boolean => part(element, 'notice').classList.contains('box');

  it('keeps the live region rendered, empty and unboxed while there is no message', async () => {
    const element = await mount('<mndw-status-notice tone="warning"></mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);

    expect(liveRegion(element).getAttribute('role')).toBe('status');
    expect(liveRegion(element).isConnected).toBe(true);
    expect(boxed(element)).toBe(false);
  });

  it('treats a whitespace-only message as no message', async () => {
    const element = await mount(
      '<mndw-status-notice>  \n <span> </span> </mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );

    expect(boxed(element)).toBe(false);
  });

  it('draws the box while there is a message, and not when only details are slotted', async () => {
    const withMessage = await mount('<mndw-status-notice>Saved</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);
    const detailsOnly = await mount(
      '<mndw-status-notice><span slot="details">More</span></mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );

    expect(boxed(withMessage)).toBe(true);
    expect(boxed(detailsOnly)).toBe(false);
  });

  it('follows the message when nodes are added and removed (slotchange)', async () => {
    const element = await mount('<mndw-status-notice></mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);
    const text = document.createTextNode('Offline');

    element.append(text);
    slotNamed(element, null).dispatchEvent(new Event('slotchange'));
    await element.updateComplete;
    expect(boxed(element)).toBe(true);

    text.remove();
    slotNamed(element, null).dispatchEvent(new Event('slotchange'));
    await element.updateComplete;
    expect(boxed(element)).toBe(false);
  });

  it('follows the message when the caller only changes the text of a slotted element', async () => {
    const element = await mount(
      '<mndw-status-notice><span>Offline</span></mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );
    const span = need(element.querySelector('span'), 'span');

    expect(boxed(element)).toBe(true);

    span.textContent = '';

    await vi.waitFor(() => expect(boxed(element)).toBe(false));

    span.textContent = 'Back online';

    await vi.waitFor(() => expect(boxed(element)).toBe(true));
  });

  it('does not count framework comment anchors as a message', async () => {
    const element = await mount(
      '<mndw-status-notice><!--v-if--><!--container--><!--ng-container--></mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );

    expect(boxed(element)).toBe(false);
  });

  it('follows a bare text message that the caller rewrites in place', async () => {
    const element = await mount('<mndw-status-notice>Offline</mndw-status-notice>', MNDW_STATUS_NOTICE_TAG);
    const text = element.firstChild as Text;

    expect(text.nodeType).toBe(Node.TEXT_NODE);
    expect(boxed(element)).toBe(true);

    text.data = '';

    await vi.waitFor(() => expect(boxed(element)).toBe(false));

    text.data = 'Back online';

    await vi.waitFor(() => expect(boxed(element)).toBe(true));
  });

  it('keeps the same live region node while the box comes and goes', async () => {
    const element = await mount(
      '<mndw-status-notice><span>Offline</span></mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );
    const region = liveRegion(element);

    need(element.querySelector('span'), 'span').textContent = '';

    await vi.waitFor(() => expect(boxed(element)).toBe(false));

    expect(liveRegion(element)).toBe(region);
  });

  it('stops watching the message once it is removed from the page', async () => {
    const element = await mount(
      '<mndw-status-notice><span>Offline</span></mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );
    const span = need(element.querySelector('span'), 'span');

    element.remove();

    span.textContent = '';
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(boxed(element)).toBe(true);
  });

  it('puts padding, border and background on the box, not on the host', () => {
    const css = String(MndwStatusNotice.styles);
    const rule = (selector: string): string => {
      const start = css.indexOf(selector);

      expect(start, selector).toBeGreaterThanOrEqual(0);

      return css.slice(start, css.indexOf('}', start));
    };

    for (const property of ['padding:', 'border:', 'border-radius:', 'background:']) {
      expect(rule(':host {'), property).not.toContain(property);
      expect(rule('.notice.box {'), property).toContain(property);
    }
  });

  it('collapses out of flow while hidden', () => {
    const css = String(MndwStatusNotice.styles);
    const start = css.indexOf(':host([hidden])');

    expect(start).toBeGreaterThanOrEqual(0);
    expect(css.slice(start, css.indexOf('}', start))).toContain('display: none');
    expect(css.indexOf(':host([hidden])')).toBeGreaterThan(css.indexOf(':host {'));
  });

  it('leaves the message font to the host so a consumer can resize it', () => {
    const css = String(MndwStatusNotice.styles);
    const start = css.indexOf('.message {');

    expect(css.slice(start, css.indexOf('}', start))).not.toMatch(/\bfont:/u);
  });
});

describe('<mndw-status-notice> actions', () => {
  it('leaves slotted actions in the tab order', async () => {
    const element = await mount(
      `<mndw-status-notice tone="warning">Stale
        <mndw-button slot="actions" size="sm">Retry</mndw-button>
        <button slot="actions" type="button">Details</button>
      </mndw-status-notice>`,
      MNDW_STATUS_NOTICE_TAG,
    );
    const retry = need(element.querySelector<MndwButton>('mndw-button'), 'mndw-button');
    const native = need(element.querySelector<HTMLButtonElement>('button'), 'button');

    // The composed walk descends into mndw-button's shadow tree, so its tab stop is the inner button.
    expect(tabbableElements(element)).toEqual([shadowOf(retry).querySelector('button'), native]);
  });

  it('never takes focus or hides slotted actions from the keyboard itself', async () => {
    const element = await mount(FULL, MNDW_STATUS_NOTICE_TAG);

    expect(element.hasAttribute('tabindex')).toBe(false);

    for (const node of [element, ...shadowOf(element).querySelectorAll('*')]) {
      expect(node.hasAttribute('inert'), node.localName).toBe(false);
      expect(node.hasAttribute('aria-hidden'), node.localName).toBe(false);
      expect(node.getAttribute('tabindex'), node.localName).toBeNull();
    }
  });

  it('keeps a disabled action disabled and out of the tab order', async () => {
    const element = await mount(
      '<mndw-status-notice>Stale <mndw-button slot="actions" disabled aria-busy="true">Retry</mndw-button></mndw-status-notice>',
      MNDW_STATUS_NOTICE_TAG,
    );
    const retry = need(element.querySelector<MndwButton>('mndw-button'), 'mndw-button');

    expect(retry.disabled).toBe(true);
    expect(retry.getAttribute('aria-busy')).toBe('true');
    expect(tabbableElements(element)).toEqual([]);
  });
});

describe('<mndw-status-notice> narrow width', () => {
  const css = String(MndwStatusNotice.styles);
  const rule = (selector: string): string => {
    const start = css.indexOf(selector);

    expect(start, selector).toBeGreaterThanOrEqual(0);

    return css.slice(start, css.indexOf('}', start));
  };

  it('wraps actions under the message instead of overflowing', () => {
    expect(rule('.notice {')).toContain('flex-wrap: wrap');
    expect(rule('.actions {')).toContain('flex: 0 0 auto');
  });

  it('lets a long message shrink and break', () => {
    expect(rule('.message {')).toContain('min-width: 0');
    expect(rule('.message {')).toContain('overflow-wrap: anywhere');
    expect(rule(':host {')).toContain('min-width: 0');
  });

  it('gives details their own full-width row that can also shrink', () => {
    expect(rule('.details {')).toContain('flex: 1 1 100%');
    expect(rule('.details {')).toContain('min-width: 0');
  });

  it('follows the width of its container, not the viewport', () => {
    expect(css).not.toMatch(/@media[^{]*(?:min|max)-width/u);
  });
});
