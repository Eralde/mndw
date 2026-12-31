import {LitElement, type PropertyDeclarations, type PropertyValues, type TemplateResult, css, html, nothing} from 'lit';
import {dispatchNativeChange, dispatchNativeInput} from '../forms/native-events.js';
import {FormAssociatedController} from '../forms/form-associated.js';
import {CommitTracker, TextAnnouncementController, setOrRemove, validityFlagsFrom} from '../forms/text-control.js';
import {getMndwUiText} from '../i18n.js';
import {LocaleController} from '../locale-controller.js';
import {
  type MndwControlSize,
  controlBase,
  controlSize,
  fieldHover,
  focusRing,
  hostTypography,
  invalidField,
  placeholderColor,
  textHover,
} from '../styles/base.js';

export const MNDW_INPUT_TAG = 'mndw-input';

export const MNDW_INPUT_TYPES = ['text', 'password', 'search', 'number', 'url'] as const;

export type MndwInputType = (typeof MNDW_INPUT_TYPES)[number];

export class MndwInput extends LitElement {
  public static readonly formAssociated = true;

  /** Text controls delegate focus so `<label for>` clicks and `.focus()` reach the native element. */
  public static override readonly shadowRootOptions: ShadowRootInit = {mode: 'open', delegatesFocus: true};

  public static readonly properties: PropertyDeclarations = {
    size: {type: String, reflect: true},
    value: {type: String},
    type: {type: String, reflect: true},
    placeholder: {type: String, reflect: true},
    autocomplete: {type: String, reflect: true},
    readonly: {type: Boolean, reflect: true},
    disabled: {type: Boolean, reflect: true},
    required: {type: Boolean, reflect: true},
    invalid: {type: Boolean, reflect: true},
    name: {type: String, reflect: true},
    min: {type: Number, reflect: true},
    max: {type: Number, reflect: true},
    step: {type: Number, reflect: true},
    maxlength: {type: Number, reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: inline-block;
      width: 100%;
    }

    ${controlSize}

    ${invalidField}

    :host([disabled]) {
      opacity: 0.5;
    }

    [part='field'] {
      ${controlBase}

      display: flex;
      gap: var(--mndw-space-2);
      align-items: center;
      width: 100%;
      padding-inline: 0;
      border: var(--mndw-border-w) solid var(--_mndw-field-border, var(--mndw-border));
      background: var(--mndw-surface-raised);
      color: var(--mndw-text);
    }

    :host(:not([disabled]):not([readonly]):not([invalid]):not([aria-invalid='true'])) [part='field']:hover {
      ${fieldHover}
    }

    :host(:focus-within) [part='field'] {
      ${focusRing}
    }

    input {
      box-sizing: border-box;
      flex: 1 1 0%;
      min-width: 0;
      min-height: calc(var(--_mndw-control-h) - 2 * var(--mndw-border-w));
      padding: 0 var(--_mndw-control-padding);
      border: 0;
      background: none;
      color: inherit;
      font: inherit;
    }

    /*
     * iOS Safari zooms the page in when a field with small text takes focus. A touch screen gets at least 1rem and
     * keeps larger text around the field. The line height is a length from the body role, so it stays and the field
     * keeps its height.
     */
    @media (pointer: coarse) {
      input {
        /* type-exception: adaptive-metric */
        font-size: max(1rem, 1em);
      }
    }

    [part='prefix']:not([hidden]) {
      padding-inline-start: var(--_mndw-control-padding);
    }

    [part='prefix']:not([hidden]) + input {
      padding-inline-start: 0;
    }

    input:has(~ :not([hidden])) {
      padding-inline-end: 0;
    }

    [part='suffix']:not([hidden]),
    [part='password-toggle']:has(+ [hidden]) {
      margin-inline-end: var(--_mndw-control-padding);
    }

    input:focus {
      outline: none;
    }

    input::placeholder {
      color: ${placeholderColor};
    }

    [part='prefix'],
    [part='suffix'] {
      display: inline-flex;
      align-items: center;
      color: var(--mndw-text-subtle);
    }

    [part='prefix'][hidden],
    [part='suffix'][hidden] {
      display: none;
    }

    [part='password-toggle'] {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      padding: var(--mndw-space-1);
      border: 0;
      border-radius: var(--mndw-radius-sm);
      background: none;
      color: var(--mndw-text-subtle);
      cursor: pointer;
      font: inherit;
    }

    :host(:not([disabled]):not([readonly]):not([invalid]):not([aria-invalid='true'])) [part='password-toggle']:hover {
      ${textHover}
    }

    [part='password-toggle'] mndw-icon {
      width: 1rem;
      height: 1rem;
    }

    :host([disabled]) [part='password-toggle'] {
      pointer-events: none;
    }
  `;

  declare public size: MndwControlSize;
  declare public value: string;
  declare public type: MndwInputType;
  declare public placeholder: string;
  declare public autocomplete: string;
  declare public readonly: boolean;
  declare public disabled: boolean;
  declare public required: boolean;
  declare public invalid: boolean;
  declare public name: string;
  declare public min: number | null;
  declare public max: number | null;
  declare public step: number | null;
  declare public maxlength: number | null;

  private readonly formState = new FormAssociatedController(
    this,
    {
      isExplicitlyDisabled: () => this.disabled,
      onReset: () => this.resetForm(),
      onStateRestore: (state) => this.restoreFormState(state),
      onDisabledChange: () => {
        this.requestUpdate();
      },
    },
  );
  private readonly announcement = new TextAnnouncementController(
    this,
    {
      formState: this.formState,
      isInvalid: () => this.invalid,
    },
  );
  private readonly commits = new CommitTracker(() => this.emitChange());
  private readonly localeController = new LocaleController(this);
  private _showPassword = false;

  constructor() {
    super();

    this.size = 'md';
    this.value = '';
    this.type = 'text';
    this.placeholder = '';
    this.autocomplete = '';
    this.readonly = false;
    this.disabled = false;
    this.required = false;
    this.invalid = false;
    this.name = '';
    this.min = null;
    this.max = null;
    this.step = null;
    this.maxlength = null;
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.formState.captureInitialAttributes(['value']);
    this.announcement.connect();
    this.requestUpdate();
  }

  public override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.announcement.disconnect();
  }

  /**
   * Supported invalidation for the one naming change nothing else catches: a `<label for>` inserted,
   * removed, or re-pointed elsewhere in the tree. `<mndw-field>` calls it after every wiring pass.
   */
  public refreshAccessibleName(): void {
    this.requestUpdate();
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

  public override focus(options?: FocusOptions): void {
    this.innerInput?.focus(options);
  }

  protected override render(): TemplateResult {
    return html`
      <div part="field">
        <slot name="prefix" part="prefix" @slotchange=${this.onAdornmentSlotChange}></slot>
        <input
          part="input"
          id="input"
          type=${this._effectiveType}
          @input=${this.onInnerInput}
          @focus=${this.onInnerFocus}
          @blur=${this.onInnerBlur}
          @keydown=${this.onInnerKeyDown}
        />
        ${this.type === 'password' ? this._renderPasswordToggle() : nothing}
        <slot name="suffix" part="suffix" @slotchange=${this.onAdornmentSlotChange}></slot>
      </div>
    `;
  }

  protected override updated(changed: PropertyValues): void {
    this.syncAdornmentSlots();

    const inner = this.innerInput;

    if (!inner) {
      return;
    }

    this.syncInner(inner);

    if (changed.has('value')) {
      this.commits.syncValue(this.value);
    }

    this.syncFormState(inner);
    this.announcement.sync(inner);
  }

  private syncAdornmentSlots(): void {
    const slots = this.renderRoot.querySelectorAll<HTMLSlotElement>('slot[name="prefix"], slot[name="suffix"]');

    for (const slot of slots) {
      this.syncAdornmentSlot(slot);
    }
  }

  private syncAdornmentSlot(slot: HTMLSlotElement): void {
    slot.hidden = slot.assignedNodes().length === 0;
  }

  private readonly onAdornmentSlotChange = (event: Event): void => {
    const slot = event.currentTarget as HTMLSlotElement | null;

    if (slot) {
      this.syncAdornmentSlot(slot);
    }
  };

  private get innerInput(): HTMLInputElement | null {
    return this.renderRoot.querySelector('input');
  }

  /** The property type union is the contract; anything else degrades to `text` rather than breaking. */
  private get resolvedType(): MndwInputType {
    return MNDW_INPUT_TYPES.includes(this.type) ? this.type : 'text';
  }

  private get _effectiveType(): string {
    return this.type === 'password' && this._showPassword ? 'text' : this.resolvedType;
  }

  private syncInner(inner: HTMLInputElement): void {
    setOrRemove(inner, 'placeholder', this.placeholder);
    setOrRemove(inner, 'autocomplete', this.autocomplete);
    setOrRemove(inner, 'min', this.min === null ? '' : String(this.min));
    setOrRemove(inner, 'max', this.max === null ? '' : String(this.max));
    setOrRemove(inner, 'step', this.step === null ? '' : String(this.step));
    setOrRemove(inner, 'maxlength', this.maxlength === null ? '' : String(this.maxlength));
    inner.toggleAttribute('readonly', this.readonly);
    inner.toggleAttribute('disabled', this.formState.effectiveDisabled);
    inner.toggleAttribute('required', this.required || this.announcement.hasAriaRequired);

    if (inner.value !== this.value) {
      inner.value = this.value;
    }
  }

  private syncFormState(inner: HTMLInputElement): void {
    this.formState.setFormValue(this.value);
    this.formState.setValidity(validityFlagsFrom(inner.validity), inner.validationMessage);
  }

  private readonly onInnerInput = (event: Event): void => {
    this.commits.markUserInput();

    this.value = (event.target as HTMLInputElement).value;

    if (!event.composed) {
      dispatchNativeInput(this);
    }
  };

  private readonly onInnerFocus = (): void => {
    this.commits.captureBaseline(this.value);
  };

  private readonly onInnerBlur = (): void => {
    this.commits.commit(this.value);
    this.commits.releaseBaseline();
  };

  /** Enter commits here and does not in `<mndw-textarea>`, where it inserts a newline. */
  private readonly onInnerKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Enter') {
      this.commits.commit(this.value);
    }
  };

  private emitChange(): void {
    dispatchNativeChange(this);
  }

  private readonly _onTogglePassword = (): void => {
    this._showPassword = !this._showPassword;

    this.requestUpdate();
    void this.updateComplete.then(() => {
      this.innerInput?.focus();
    });
  };

  private _renderPasswordToggle(): TemplateResult {
    return html`
      <button
        part="password-toggle"
        type="button"
        aria-label=${getMndwUiText(this._showPassword ? 'input.password.hide' : 'input.password.show')}
        ?disabled=${this.formState.effectiveDisabled}
        @click=${this._onTogglePassword}
      >
        <mndw-icon name=${this._showPassword ? 'eye-off' : 'eye'}></mndw-icon>
      </button>
    `;
  }

  private resetForm(): void {
    this.value = this.getAttribute('value') ?? '';

    this.announcement.reset();
  }

  private restoreFormState(state: string | File | FormData | null): void {
    if (typeof state === 'string') {
      this.value = state;
    }
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-input': MndwInput;
  }
}
