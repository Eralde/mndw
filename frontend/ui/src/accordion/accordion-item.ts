import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {focusRing, touchTarget} from '../styles/base.js';

export const MNDW_ACCORDION_ITEM_TAG = 'mndw-accordion-item';
export const MNDW_ACCORDION_TOGGLE_EVENT = 'mndwaccordiontoggle';

/**
 * Internal open-state notification. It fires for every transition of `open`, including one written from
 * outside, so `<mndw-accordion>` can close the other items in single mode. It is not a user event and stays
 * out of the published surface.
 * @internal
 */
export const ACCORDION_ITEM_STATE_EVENT = 'mndwaccordionitemstate';

export interface MndwAccordionToggleDetail {
  open: boolean;
}

let nextItemId = 0;

/** `heading-level` only carries a valid level; the unset default and out-of-range values remove the attribute. */
const headingLevelConverter = {
  fromAttribute: (value: string | null): number => {
    return value === null || value === '' ? 0 : Number(value);
  },
  toAttribute: (value: number): string | null => {
    return Number.isInteger(value) && value >= 1 && value <= 6 ? String(value) : null;
  },
};

const hasContent = (nodes: readonly Node[]): boolean => {
  return nodes.some((node) => {
    if (node.nodeType === Node.ELEMENT_NODE) {
      return true;
    }

    return node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim() !== '';
  });
};

/**
 * One collapsible block inside `<mndw-accordion>`. The host owns `open` and `disabled`, the trigger is a real
 * button, and the panel is a `region` labelled by that trigger.
 *
 * The header holds the trigger, then the `actions` slot, then the chevron; the accordion reorders the chevron
 * with CSS so `chevron="start"` puts it first while the actions stay after the title. Actions and status are
 * siblings of the button, never inside it, so a click, Enter or Space on their controls cannot toggle the item.
 * A slot whose assigned nodes are empty keeps its wrapper hidden. `heading-level` wraps the trigger in a
 * `role="heading"` element with that `aria-level`.
 *
 * `mndwaccordiontoggle` reports a user toggle only and does not bubble. Setting `open` from code reveals the
 * block without an event, which is what a list needs when it has to show a failed item.
 */
export class MndwAccordionItem extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    open: {type: Boolean, reflect: true},
    disabled: {type: Boolean, reflect: true},
    headingLevel: {type: Number, reflect: true, attribute: 'heading-level', converter: headingLevelConverter},
  };

  public static override readonly styles = css`
    :host {
      font: var(--mndw-type-heading-2);

      display: block;
      border-block-end: var(--mndw-border-w) solid var(--mndw-border);
      color: var(--mndw-text);
    }

    :host(:last-child) {
      border-block-end: none;
    }

    :host([hidden]) {
      display: none;
    }

    .header {
      display: flex;
      align-items: center;
      gap: var(--mndw-space-2);
      min-height: var(--_mndw-control-h, var(--mndw-control-h));
      padding-inline: var(--_mndw-control-padding, var(--mndw-space-3));
    }

    /* The row has no box to tint, so the hover shows on the chevron chip, from the title or from the chip itself. */
    :host(:not([disabled])) .header:has(.trigger:hover) .chevron,
    :host(:not([disabled])) .chevron:hover {
      background: var(--_mndw-accordion-chip-hover, var(--mndw-control-hover));
    }

    .trigger {
      display: flex;
      flex: 1 1 auto;
      align-items: center;
      order: 1;
      box-sizing: border-box;
      min-width: 0;
      min-height: var(--_mndw-control-h, var(--mndw-control-h));
      padding: 0;
      border: 0;
      border-radius: var(--mndw-radius-sm);
      background: transparent;
      color: var(--mndw-text);
      font: inherit;
      text-align: start;
      cursor: pointer;
    }

    /* The title has no box of its own, so the ring sits on the chevron chip while the title button keeps focus.
       An outline stays visible in forced-colors mode, where the system recolors it. */
    .trigger:focus-visible {
      outline: none;
    }

    :host(:not([disabled])) .header:has(.trigger:focus-visible) .chevron {
      ${focusRing}
    }

    .heading {
      display: flex;
      flex: 1 1 auto;
      min-width: 0;
      order: 1;
    }

    .title {
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .actions {
      display: flex;
      flex: none;
      align-items: center;
      gap: var(--mndw-space-1);
      order: var(--_mndw-accordion-actions-order, 2);
      font: var(--mndw-type-body);
    }

    .chevron {
      display: inline-flex;
      flex: none;
      align-items: center;
      order: var(--_mndw-accordion-chevron-order, 0);
      justify-content: center;
      box-sizing: border-box;
      width: max(1.625rem, calc(var(--mndw-target-min) - 0.5rem));
      height: max(1.625rem, calc(var(--mndw-target-min) - 0.5rem));
      padding: var(--mndw-space-1);
      border-radius: var(--mndw-radius-lg);
      background: var(--_mndw-accordion-chip, var(--mndw-surface-hover));
      color: var(--mndw-text);
      /* type-exception: icon */
      font-size: max(1.125rem, calc(var(--mndw-target-min) - 1.5rem));
      cursor: pointer;
      transition: transform var(--mndw-duration-fast) var(--mndw-easing);
    }

    ${touchTarget('.chevron', 'after')}

    :host([open]) .chevron {
      transform: rotate(180deg);
    }

    :host([disabled]) .trigger {
      color: var(--mndw-text-subtle);
      cursor: not-allowed;
    }

    :host([disabled]) .chevron {
      color: var(--mndw-text-subtle);
      cursor: default;
    }

    .status {
      padding: 0 var(--_mndw-control-padding, var(--mndw-space-3)) var(--mndw-space-2);
      color: var(--mndw-text-muted);
      font: var(--mndw-type-caption);
    }

    .panel {
      padding: var(--mndw-space-2) var(--_mndw-control-padding, var(--mndw-space-3)) var(--mndw-space-3);
      color: var(--mndw-text);
      font: var(--mndw-type-body);
    }

    [hidden] {
      display: none;
    }

    @media (prefers-reduced-motion: reduce) {
      .chevron {
        transition: none;
      }
    }
  `;

  declare public open: boolean;
  declare public disabled: boolean;
  declare public headingLevel: number;

  private readonly triggerId: string;
  private readonly panelId: string;
  private previousOpen = false;

  constructor() {
    super();

    this.open = false;
    this.disabled = false;
    this.headingLevel = 0;
    nextItemId += 1;
    this.triggerId = `mndw-accordion-trigger-${nextItemId}`;
    this.panelId = `mndw-accordion-panel-${nextItemId}`;
  }

  protected override render(): TemplateResult {
    const trigger = this.renderTrigger();
    const heading = this.headingLevelValue();
    const first = heading === null
      ? trigger
      : html`
        <div part="heading" class="heading" role="heading" aria-level=${heading}>
          ${trigger}
        </div>
      `;

    return html`
      <div part="header" class="header">
        ${first}
        <div part="actions" class="actions">
          <slot name="actions" @slotchange=${this.onSlotChange}></slot>
        </div>
        <span part="chevron" class="chevron" aria-hidden="true" @click=${this.onChevronClick}>
          <mndw-icon name="chevron-down"></mndw-icon>
        </span>
      </div>
      <div part="status" class="status">
        <slot name="status" @slotchange=${this.onSlotChange}></slot>
      </div>
      <div
        part="panel"
        class="panel"
        role="region"
        id=${this.panelId}
        aria-labelledby=${this.triggerId}
        ?hidden=${!this.open}
      >
        <slot></slot>
      </div>
    `;
  }

  private renderTrigger(): TemplateResult {
    return html`
      <button
        part="trigger"
        class="trigger"
        type="button"
        id=${this.triggerId}
        aria-expanded=${String(this.open)}
        aria-controls=${this.panelId}
        ?disabled=${this.disabled}
        @click=${this.onTriggerClick}
        @keydown=${this.onTriggerKeyDown}
      >
        <span part="title" class="title"><slot name="title"></slot></span>
      </button>
    `;
  }

  private headingLevelValue(): number | null {
    return Number.isInteger(this.headingLevel) && this.headingLevel >= 1 && this.headingLevel <= 6
      ? this.headingLevel
      : null;
  }

  /** Moves focus to the trigger, for code that reveals or collapses the item while its panel held focus. */
  public override focus(options?: FocusOptions): void {
    this.renderRoot.querySelector<HTMLButtonElement>('[part="trigger"]')?.focus(options);
  }

  protected override updated(): void {
    if (this.open !== this.previousOpen) {
      this.previousOpen = this.open;

      this.dispatchEvent(
        new CustomEvent<MndwAccordionToggleDetail>(
          ACCORDION_ITEM_STATE_EVENT,
          {
            detail: {open: this.open},
            bubbles: true,
            composed: false,
          },
        ),
      );
    }

    this.syncSlot('actions');
    this.syncSlot('status');
  }

  private syncSlot(name: 'actions' | 'status'): void {
    const slot = this.renderRoot.querySelector<HTMLSlotElement>(`slot[name="${name}"]`);
    const wrapper = this.renderRoot.querySelector<HTMLElement>(`[part="${name}"]`);

    if (slot !== null && wrapper !== null) {
      wrapper.hidden = !hasContent(slot.assignedNodes({flatten: true}));
    }
  }

  private toggle(): void {
    if (this.disabled) {
      return;
    }

    this.open = !this.open;

    this.dispatchEvent(
      new CustomEvent<MndwAccordionToggleDetail>(
        MNDW_ACCORDION_TOGGLE_EVENT,
        {
          detail: {open: this.open},
          bubbles: false,
          composed: false,
        },
      ),
    );
  }

  private readonly onTriggerClick = (): void => {
    this.toggle();
  };

  /** A held Enter or Space repeats native button activation; the kit consumes the repeats. */
  private readonly onTriggerKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
    }
  };

  private readonly onChevronClick = (): void => {
    this.toggle();
  };

  private readonly onSlotChange = (): void => {
    this.syncSlot('actions');
    this.syncSlot('status');
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-accordion-item': MndwAccordionItem;
  }
}
