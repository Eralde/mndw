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

export type MndwButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'raised';

/*
 * The raised variant's pushed-in look, shared by the pressed state and the moment the pointer is down. Palette roles
 * supply the theme-specific fill, border and content color; the top edge gets an inner shadow and the outer shadow
 * goes. The content moves down by a hairline through the wrapper, because a transform on the native button would drag
 * its border along.
 */
const raisedPushed = css`
  background: var(--mndw-raised-button-pressed-fill);
  border-color: var(--mndw-raised-button-pressed-border);
  box-shadow: inset 0 var(--mndw-focus-w) 0.25rem var(--mndw-shadow-color);
`;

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

    .content {
      display: contents;
    }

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

    /*
     * A toggle button: the page owns the state and sets aria-pressed on the host. Only "true" draws; "false",
     * "mixed" and no attribute look like a plain button. Each rule names its variant so it outranks that
     * variant's base and hover rules, and the hover rules below keep a pressed button apart from a plain hover.
     */
    /*
     * An accent tint over whatever the button sits on, not the neutral hover fill: in the light theme that grey is the
     * same as a plain hover and only the icon would tell them apart. The icon is halfway between accent and
     * accent-hover, which stays blue in both themes (the accent alone is 2.8:1 on the tint in dark; accent-hover
     * alone is nearly black in light) and keeps at least 3:1 on the tint over a surface in both.
     */
    :host([variant='ghost'][aria-pressed='true']) button {
      background: color-mix(in srgb, var(--mndw-accent) 14%, transparent);
      color: color-mix(in srgb, var(--mndw-accent) 50%, var(--mndw-accent-hover));
    }

    :host([variant='ghost'][aria-pressed='true']) button:not(:disabled):hover {
      background: color-mix(in srgb, var(--mndw-accent) 22%, transparent);
      color: color-mix(in srgb, var(--mndw-accent) 50%, var(--mndw-accent-hover));
    }

    /* Already a solid accent fill, so a fill change would hide behind the hover fill; an inner ring survives hover. */
    :host([variant='primary'][aria-pressed='true']) button {
      box-shadow: inset 0 0 0 var(--mndw-focus-w) var(--mndw-accent-contrast);
    }

    :host([variant='secondary'][aria-pressed='true']) button {
      ${surfaceHover}
      border-color: var(--mndw-accent);
      box-shadow: inset 0 0 0 var(--mndw-border-w) var(--mndw-accent);
    }

    :host([variant='secondary'][aria-pressed='true']) button:not(:disabled):hover {
      ${controlHover}
      border-color: var(--mndw-accent);
    }

    :host([variant='danger'][aria-pressed='true']) button {
      background: color-mix(in srgb, var(--mndw-danger) 12%, var(--mndw-danger-bg));
      box-shadow: inset 0 0 0 var(--mndw-border-w) var(--mndw-danger);
    }

    :host([variant='danger'][aria-pressed='true']) button:not(:disabled):hover {
      background: color-mix(in srgb, var(--mndw-danger) 20%, var(--mndw-danger-bg));
    }

    /* Palette roles keep raised colors theme-aware without inspecting the host's theme. */
    :host([variant='raised']) button {
      border-color: var(--mndw-raised-button-border);
      border-block-end-color: var(--mndw-raised-button-bottom-border);
      background: var(--mndw-raised-button-fill);
      box-shadow:
        inset 0 var(--mndw-border-w) 0 var(--mndw-raised-button-top-highlight),
        0 var(--mndw-border-w) 0 var(--mndw-shadow-color),
        var(--mndw-shadow-1);
      color: var(--mndw-text);
    }

    :host([variant='raised']) .content {
      display: inline-flex;
      gap: var(--mndw-space-2);
      align-items: center;
      justify-content: center;
    }

    :host([variant='raised']) button:not(:disabled):hover {
      background: var(--mndw-raised-button-hover-fill);
    }

    /* After the hover rule at the same specificity, so a press wins while the pointer is still over the button. */
    :host([variant='raised']) button:not(:disabled):active {
      ${raisedPushed}
    }

    :host([variant='raised']) button:not(:disabled):active .content,
    :host([variant='raised'][aria-pressed='true']) .content {
      transform: translateY(var(--mndw-border-w));
    }

    /* The palette role keeps pressed icon and label readable over the pressed fill in each theme. */
    :host([variant='raised'][aria-pressed='true']) button {
      ${raisedPushed}
      color: var(--mndw-raised-button-pressed-text);
    }

    :host([variant='raised'][aria-pressed='true']) button:not(:disabled):hover {
      ${raisedPushed}
      color: var(--mndw-raised-button-pressed-text);
    }

    /* Disabled raised buttons keep theme-derived borders and fill, without the elevation shadow. */
    :host([variant='raised']) button:disabled {
      border-color: var(--mndw-raised-button-border);
      border-block-end-color: var(--mndw-raised-button-bottom-border);
      background: var(--mndw-raised-button-fill);
      box-shadow: none;
      color: var(--mndw-text);
    }

    :host([variant='raised'][aria-pressed='true']) button:disabled {
      border-color: var(--mndw-raised-button-pressed-border);
      border-block-end-color: var(--mndw-raised-button-pressed-border);
      background: var(--mndw-raised-button-pressed-fill);
      box-shadow: inset 0 var(--mndw-focus-w) 0.25rem var(--mndw-shadow-color);
      color: var(--mndw-raised-button-pressed-text);
    }

    /*
     * Forced colors drop fills and shadows, so a system-color fill is what keeps the state visible. Chromium also draws
     * a Canvas backplate behind text it adjusts, which hid a HighlightText label on the Highlight fill; opting the
     * pressed button out of the adjustment keeps the Highlight / HighlightText pair as written. The ring shadow is
     * not a system color and would then show, so it goes. The extra [variant] gives these selectors the specificity
     * of the pressed rules above, and this block comes last.
     */
    @media (forced-colors: active) {
      :host([variant='raised']) button {
        border-color: ButtonText;
      }

      :host([variant='raised']) button:not(:disabled):active {
        border-color: ButtonText;
        background: ButtonFace;
        box-shadow: none;
        color: ButtonText;
      }

      :host([variant='raised']) button:disabled {
        border-color: ButtonText;
        background: ButtonFace;
      }

      /* :not(:enabled) raises specificity above the pressed-disabled rule so Highlight wins. */
      :host([variant][aria-pressed='true']) button,
      :host([variant][aria-pressed='true']) button:not(:disabled):hover,
      :host([variant='raised'][aria-pressed='true']) button:disabled:not(:enabled) {
        border-color: Highlight;
        background: Highlight;
        box-shadow: none;
        color: HighlightText;
        forced-color-adjust: none;
      }
    }
  `;

  declare public variant: MndwButtonVariant;
  declare public size: MndwControlSize;
  declare public disabled: boolean;
  declare public type: 'button' | 'submit' | 'reset';

  private readonly formState = new FormAssociatedController(
    this,
    {
      isExplicitlyDisabled: () => this.disabled,
      onReset: () => {},
      onStateRestore: () => {},
      onDisabledChange: () => {
        this.requestUpdate();
      },
    },
  );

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
        <span class="content"><slot></slot></span>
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
