import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {AriaForwardingController, type AriaForwardingOptions, ariaObservedAttributes} from '../aria/aria-forwarding.js';
import {FormAssociatedController} from '../forms/form-associated.js';
import {
  type MndwControlSize,
  accentHover,
  controlBase,
  controlHover,
  controlSize,
  focusRing,
  hostTypography,
  surfaceHover,
  textHover,
  touchTarget,
} from '../styles/base.js';

export const MNDW_BUTTON_TAG = 'mndw-button';

const ARIA_OPTIONS = {
  forward: [
    'aria-label',
    'aria-labelledby',
    'aria-description',
    'aria-describedby',
    'aria-controls',
    'aria-expanded',
    'aria-pressed',
    'aria-haspopup',
    'aria-current',
    'aria-keyshortcuts',
    'aria-roledescription',
    'aria-busy',
    'aria-disabled',
  ],
  observeHost: false,
} as const satisfies AriaForwardingOptions;

export type MndwButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';

export class MndwButton extends LitElement {
  public static readonly formAssociated = true;

  public static override readonly shadowRootOptions: ShadowRootInit = {
    mode: 'open',
    delegatesFocus: true,
  };

  public static override get observedAttributes(): string[] {
    return [...new Set([...super.observedAttributes, ...ariaObservedAttributes(ARIA_OPTIONS)])];
  }

  public static properties: PropertyDeclarations = {
    variant: {type: String, reflect: true},
    size: {type: String, reflect: true},
    disabled: {type: Boolean, reflect: true},
    type: {type: String},
  };

  public static styles = css`
    :host {
      ${hostTypography}

      display: inline-block;
    }

    ${controlSize}

    :host([disabled]) {
      pointer-events: none;
      opacity: 0.5;
    }

    button {
      ${controlBase}

      min-width: var(--mndw-target-min);

      display: inline-flex;
      gap: var(--mndw-space-2);
      align-items: center;
      justify-content: center;
      border: 1px solid transparent;
      font-weight: var(--mndw-weight-semibold);
      cursor: pointer;
    }

    ${touchTarget('button', 'after')}

    button:focus-visible {
      ${focusRing}
    }

    :host([variant='primary']) button {
      border-color: var(--mndw-accent);
      background: var(--mndw-accent);
      color: var(--mndw-accent-contrast);
    }

    :host([variant='primary']) button:not(:disabled):hover {
      ${accentHover}
    }

    :host([variant='secondary']) button {
      border-color: var(--mndw-border);
      background: var(--mndw-surface-raised);
      color: var(--mndw-text);
    }

    :host([variant='secondary']) button:not(:disabled):hover {
      ${surfaceHover}
      border-color: var(--mndw-text-subtle);
    }

    :host([variant='ghost']) button {
      background: transparent;
      color: var(--mndw-text-subtle);
    }

    :host([variant='ghost']) button:not(:disabled):hover {
      ${controlHover}
      ${textHover}
    }

    /*
     * A tint, not a solid fill: the palette models danger as a foreground and emits no
     * dangerContrast pair, so filling the button with it would be an unvalidated combination.
     */
    :host([variant='danger']) button {
      border-color: var(--mndw-danger);
      background: var(--mndw-danger-bg);
      color: var(--mndw-danger);
    }

    :host([variant='danger']) button:not(:disabled):hover {
      background: color-mix(in srgb, var(--mndw-danger) 12%, var(--mndw-danger-bg));
    }
  `;

  declare public variant: MndwButtonVariant;
  declare public size: MndwControlSize;
  declare public disabled: boolean;
  declare public type: 'button' | 'submit' | 'reset';

  private readonly formState = new FormAssociatedController(this, {
    isExplicitlyDisabled: () => this.disabled,
    onReset: () => {},
    onStateRestore: () => {},
    onDisabledChange: () => {
      this.requestUpdate();
    },
  });

  /**
   * The inner button is what assistive technology reports, so author ARIA on the host has to reach it. The
   * button keeps its slotted content as its name; only an authored name replaces it.
   */
  private readonly aria = new AriaForwardingController(this, ARIA_OPTIONS);

  constructor() {
    super();

    this.variant = 'secondary';
    this.size = 'md';
    this.disabled = false;
    this.type = 'button';
    this.addEventListener('click', this.onClick);
  }

  public override attributeChangedCallback(name: string, previous: string | null, value: string | null): void {
    super.attributeChangedCallback(name, previous, value);

    if (ARIA_OPTIONS.forward.includes(name as never)) {
      this.requestUpdate();
    }
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.aria.connect();
    this.requestUpdate();
  }

  public override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.aria.disconnect();
  }

  public formDisabledCallback(disabled: boolean): void {
    this.formState.formDisabledCallback(disabled);
  }

  public formResetCallback(): void {
    this.formState.formResetCallback();
  }

  public formStateRestoreCallback(state: string | File | FormData | null, mode: 'autocomplete' | 'restore'): void {
    this.formState.formStateRestoreCallback(state, mode);
  }

  protected render(): TemplateResult {
    return html`
      <button
        part="button"
        type="button"
        ?disabled=${this.formState.effectiveDisabled}
      >
        <slot></slot>
      </button>
    `;
  }

  protected override updated(): void {
    const inner = this.renderRoot.querySelector<HTMLButtonElement>('button');

    if (!inner) {
      return;
    }

    inner.disabled = this.formState.effectiveDisabled;
    this.aria.sync(inner);
  }

  private readonly onClick = (event: Event): void => {
    if (this.formState.effectiveDisabled) {
      event.preventDefault();

      return;
    }

    const form = this.formState.form;

    if (!form) {
      return;
    }

    if (this.type === 'submit') {
      form.requestSubmit();
    } else if (this.type === 'reset') {
      form.reset();
    }
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-button': MndwButton;
  }
}
