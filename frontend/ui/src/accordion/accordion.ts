import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {type MndwControlSize, hostTypography} from '../styles/base.js';
import {
  ACCORDION_ITEM_STATE_EVENT,
  MNDW_ACCORDION_ITEM_TAG,
  type MndwAccordionItem,
  type MndwAccordionToggleDetail,
} from './accordion-item.js';

export const MNDW_ACCORDION_TAG = 'mndw-accordion';

export type MndwAccordionChevron = 'start' | 'end';

/**
 * Container for collapsible blocks. It carries no role of its own; each `<mndw-accordion-item>` is a
 * region with its own button, so the container only owns the group rules: one open item or several,
 * which side the chevron sits on, the control size, the outer border, and the focus keys between enabled triggers.
 *
 * By default the group reads as a section list: no outer box, dividers between items, taller rows and a
 * heading-sized title, so it does not look like a text field. `bordered` draws a box around all items.
 *
 * Opening an item closes the others unless `multiple` is set, and the item that just opened wins. That
 * also holds when code reveals an item by writing `open`, because the items report every transition
 * internally; only a user toggle reaches `mndwaccordiontoggle`.
 *
 * ArrowDown and ArrowUp move focus between enabled triggers and wrap; Home and End jump to the first
 * and last. Keys pressed inside the actions slot, the status slot or the panel are left alone.
 */
export class MndwAccordion extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    multiple: {type: Boolean, reflect: true},
    chevron: {type: String, reflect: true},
    size: {type: String, reflect: true},
    bordered: {type: Boolean, reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: block;
      color: var(--mndw-text);

      /* Read by the items. Rows are one step taller than a button so a header never reads as a text field; the
         inline padding is only for the bordered box, where the text must stay off the border. */
      --_mndw-control-h: var(--mndw-control-h-lg);
      --_mndw-control-padding: 0;

      /* Read by the items: the chevron chip at rest and under the pointer. Declared here so a plain accordion
         nested in a bordered one does not inherit the bordered values. */
      --_mndw-accordion-chip: var(--mndw-surface-hover);
      --_mndw-accordion-chip-hover: var(--mndw-control-hover);

      /* Read by the items: actions and chevron swap places without a second render pass. */
      --_mndw-accordion-actions-order: 2;
      --_mndw-accordion-chevron-order: 0;
    }

    :host([size='sm']) {
      --_mndw-control-h: var(--mndw-control-h);
    }

    ::slotted(mndw-accordion-item) {
      font: var(--mndw-type-heading-2);
    }

    :host([size='sm']) ::slotted(mndw-accordion-item) {
      font: var(--mndw-type-heading-3);
    }

    :host([bordered]) {
      --_mndw-control-padding: var(--mndw-space-3);

      /* The box is filled with the surface color, which the stock chip is barely darker than in the light theme.
         The hover step mixes toward the text color: no palette token sits beyond the control hover. */
      --_mndw-accordion-chip: var(--mndw-control-hover);
      --_mndw-accordion-chip-hover: color-mix(in srgb, var(--mndw-control-hover) 80%, var(--mndw-text));

      overflow: hidden;
      border: var(--mndw-border-w) solid var(--mndw-border);
      border-radius: var(--mndw-radius-md);
      background: var(--mndw-surface);
    }

    :host([bordered][size='sm']) {
      --_mndw-control-padding: var(--mndw-space-2);
    }

    :host([hidden]) {
      display: none;
    }

    :host([chevron='end']) {
      --_mndw-accordion-actions-order: 1;
      --_mndw-accordion-chevron-order: 2;
    }
  `;

  declare public multiple: boolean;
  declare public chevron: MndwAccordionChevron;
  declare public size: MndwControlSize;
  declare public bordered: boolean;

  private lastOpened: MndwAccordionItem | null = null;

  constructor() {
    super();

    this.multiple = false;
    this.chevron = 'start';
    this.size = 'md';
    this.bordered = false;

    this.addEventListener(ACCORDION_ITEM_STATE_EVENT, this.onItemState);
    this.addEventListener('keydown', this.onKeyDown);
  }

  protected override render(): TemplateResult {
    return html`
      <slot></slot>
    `;
  }

  /** Turned-off `multiple` keeps the item that opened last, so the reveal that just happened is the one seen. */
  protected override updated(): void {
    const items = this.items();

    if (this.lastOpened !== null && !items.includes(this.lastOpened)) {
      this.lastOpened = null;
    }

    if (this.multiple) {
      return;
    }

    const open = items.filter((item) => item.open);

    if (open.length <= 1) {
      return;
    }

    const keep = this.lastOpened !== null && open.includes(this.lastOpened) ? this.lastOpened : open[0];

    for (const item of open) {
      if (item !== keep) {
        item.open = false;
      }
    }
  }

  private items(): MndwAccordionItem[] {
    return [...this.children].filter((child): child is MndwAccordionItem =>
      child.localName === MNDW_ACCORDION_ITEM_TAG
    );
  }

  private closeOthers(keep: MndwAccordionItem): void {
    for (const item of this.items()) {
      if (item !== keep) {
        item.open = false;
      }
    }
  }

  private readonly onItemState = (event: Event): void => {
    const item = this.itemFrom(event.target);

    if (item === null || !(event as CustomEvent<MndwAccordionToggleDetail>).detail.open) {
      return;
    }

    this.lastOpened = item;

    if (!this.multiple) {
      this.closeOthers(item);
    }
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    const from = this.triggerItem(event);

    if (from === null) {
      return;
    }

    const focusable = this.items().filter((item) => !item.disabled);

    if (focusable.length === 0) {
      return;
    }

    const next = this.nextItem(event.key, focusable, from);

    if (next === null) {
      return;
    }

    event.preventDefault();
    this.focusTrigger(next);
  };

  private nextItem(
    key: string,
    focusable: readonly MndwAccordionItem[],
    from: MndwAccordionItem,
  ): MndwAccordionItem | null {
    const current = focusable.indexOf(from);
    const last = focusable.length - 1;

    if (key === 'ArrowDown') {
      return focusable[current < 0 || current === last ? 0 : current + 1];
    }

    if (key === 'ArrowUp') {
      return focusable[current <= 0 ? last : current - 1];
    }

    if (key === 'Home') {
      return focusable[0];
    }

    if (key === 'End') {
      return focusable[last];
    }

    return null;
  }

  /** Only the trigger of a direct item starts the group keys; actions, status and panel content do not. */
  private triggerItem(event: KeyboardEvent): MndwAccordionItem | null {
    const path = event.composedPath();

    return this.items().find((item) => {
      const trigger = item.shadowRoot?.querySelector('[part="trigger"]');

      return trigger !== null && trigger !== undefined && path.includes(trigger);
    }) ?? null;
  }

  private focusTrigger(item: MndwAccordionItem): void {
    item.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]')?.focus();
  }

  private itemFrom(target: EventTarget | null): MndwAccordionItem | null {
    if (target instanceof Element && target.localName === MNDW_ACCORDION_ITEM_TAG && target.parentElement === this) {
      return target as MndwAccordionItem;
    }

    return null;
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-accordion': MndwAccordion;
  }
}
