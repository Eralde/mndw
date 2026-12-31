import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {FormAssociatedController, FormLabelController} from '../forms/form-associated.js';
import {dispatchBeforeChange} from '../forms/before-change.js';
import {dispatchNativeCommit} from '../forms/native-events.js';
import {SelectionClickGuard} from '../forms/selection-click.js';
import {
  type MndwControlSize,
  accentHover,
  focusRing,
  hostTypography,
  surfaceHover,
  touchTarget,
} from '../styles/base.js';

export const MNDW_SWITCH_TAG = 'mndw-switch';

/**
 * `inline`: the track stands before its text, whatever the screen. `settings-row`: the same on a wide screen; on a
 * narrow one the text comes first and the track is at the end of the row.
 */
export type MndwSwitchLayout = 'inline' | 'settings-row';

/**
 * Immediate-effect toggle, as distinct from `<mndw-checkbox>` by semantics rather than styling: a
 * switch applies its change at once, a checkbox is submitted with a form. A caller that must confirm
 * first cancels the `mndwbeforechange` event, asks, and applies the change itself.
 */
export class MndwSwitch extends LitElement {
  public static readonly formAssociated = true;

  public static readonly properties: PropertyDeclarations = {
    checked: {type: Boolean, reflect: true},
    disabled: {type: Boolean, reflect: true},
    required: {type: Boolean, reflect: true},
    invalid: {type: Boolean, reflect: true},
    value: {type: String, reflect: true},
    name: {type: String, reflect: true},
    size: {type: String, reflect: true},
    layout: {type: String, reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      --_mndw-switch-w: var(--mndw-switch-w);
      --_mndw-switch-h: var(--mndw-switch-h);
      /* Track content width minus thumb width: w − 2 borders − 2 × padding − (h − 0.5rem). */
      --_mndw-switch-travel: calc(
        var(--_mndw-switch-w) - var(--_mndw-switch-h) + 0.25rem - 2 * var(--mndw-border-w)
      );

      display: inline-flex;
      gap: var(--mndw-space-2);
      align-items: center;
      color: var(--mndw-text);
      cursor: pointer;
    }

    :host([size='sm']) {
      --_mndw-switch-w: 1.875rem;
      --_mndw-switch-h: 1rem;

      gap: var(--mndw-space-1);
    }

    ${touchTarget(':host', 'after')}

    /* Behind the label: an overlay above the text would take the pointer of a drag over it, and the text could not be selected. */
    :host::after {
      z-index: -1;
    }

    :host([disabled]) {
      color: var(--mndw-text-muted);
      cursor: not-allowed;
      opacity: 0.65;
    }

    :host(:focus-visible) {
      outline: none;
    }

    [part='track'] {
      position: relative;
      display: inline-flex;
      width: var(--_mndw-switch-w);
      height: var(--_mndw-switch-h);
      flex: 0 0 auto;
      align-items: center;
      padding: 0.125rem;
      border: var(--mndw-border-w) solid var(--mndw-border);
      border-radius: var(--_mndw-switch-h);
      background: var(--mndw-surface);
      box-sizing: border-box;
      user-select: none;
      transition: background var(--mndw-duration-fast) var(--mndw-easing);
    }

    :host(:focus-visible) [part='track'] {
      ${focusRing}
    }

    :host([checked]) [part='track'] {
      border-color: var(--mndw-accent);
      background: var(--mndw-accent);
    }

    :host(:not([disabled]):not([aria-disabled='true']):not([invalid]):not([aria-invalid='true']):hover) [part='track'] {
      ${surfaceHover}
    }

    :host([checked]:not([disabled]):not([aria-disabled='true']):not([invalid]):not([aria-invalid='true']):hover) [part='track'] {
      ${accentHover}
    }

    [part='thumb'] {
      width: calc(var(--_mndw-switch-h) - 0.5rem);
      height: calc(var(--_mndw-switch-h) - 0.5rem);
      border-radius: 50%;
      background: var(--mndw-text-subtle);
      transition: transform var(--mndw-duration-fast) var(--mndw-easing);
    }

    :host([checked]) [part='thumb'] {
      background: var(--mndw-accent-contrast);
      transform: translateX(var(--_mndw-switch-travel));
    }

    /* A row of a settings list: on a narrow screen the text stands first and the track at the end, level with the first
       line of the text, and the whole row can be pressed. A wide screen keeps the inline look. The limit is the window,
       not the container, as for the other narrow-screen rules of the kit. The room around the text is padding of the
       label part and not of the host: a page that resets the padding of every element would take it away. */
    @media (max-width: 30rem) {
      :host([layout='settings-row']) {
        display: flex;
        box-sizing: border-box;
        align-items: flex-start;
        width: 100%;
        /* A row of one line is as high as a tap area. */
        min-height: var(--_mndw-switch-row-min, var(--mndw-target-min));
        overflow-wrap: anywhere;
      }

      :host([layout='settings-row']) [part='track'] {
        order: 1;
        /* Level with the first line, which stands in the middle of a row of one line. */
        margin-block-start: calc((max(var(--mndw-target-min), 1lh) - var(--_mndw-switch-h)) / 2);
      }

      :host([layout='settings-row']) [part='label'] {
        display: block;
        flex: 1 1 0;
        min-width: 0;
        padding-block-start: max(0px, calc((var(--mndw-target-min) - 1lh) / 2));
        /* The kit sets both to 0 where text follows the row, so that the text stands close under it. */
        padding-block-end: var(--_mndw-switch-row-end, max(0px, calc((var(--mndw-target-min) - 1lh) / 2)));
      }
    }
  `;

  declare public checked: boolean;
  declare public disabled: boolean;
  declare public required: boolean;
  declare public invalid: boolean;
  declare public value: string;
  declare public name: string;
  declare public size: MndwControlSize;
  declare public layout: MndwSwitchLayout;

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
  private readonly labelController = new FormLabelController(this);
  private readonly selectionGuard = new SelectionClickGuard(this);

  constructor() {
    super();

    this.checked = false;
    this.disabled = false;
    this.required = false;
    this.invalid = false;
    this.value = 'on';
    this.name = '';
    this.size = 'md';
    this.layout = 'inline';

    this.addEventListener('click', this.onClick);
    this.addEventListener('keydown', this.onKeyDown);
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.formState.captureInitialAttributes(['checked']);
  }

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

  protected override render(): TemplateResult {
    return html`
      <span part="track" aria-hidden="true">
        <span part="thumb"></span>
      </span>
      <slot part="label"></slot>
    `;
  }

  protected override updated(): void {
    const effectiveDisabled = this.formState.effectiveDisabled;
    const checked = String(this.checked);

    this.setAttribute('role', 'switch');
    this.setAttribute('aria-checked', checked);
    this.setAttribute('aria-disabled', String(effectiveDisabled));

    this.tabIndex = effectiveDisabled ? -1 : 0;

    // A switch always holds a value, so `required` can never be missing: it is accepted and inert,
    // which means no `aria-required` and no validity flag — see the form-association contract.
    this.formState.setFormValue(this.checked ? this.value : null, this.checked ? 'checked' : 'unchecked');

    const internals = this.formState.internals;
    const labels = this.formState.labels;

    this.labelController.sync(labels, internals);

    if (!internals) {
      return;
    }

    internals.role = 'switch';
    internals.ariaChecked = checked;
    internals.ariaDisabled = String(effectiveDisabled);

    if (this.checked) {
      internals.states.add('checked');
    } else {
      internals.states.delete('checked');
    }
  }

  private readonly onClick = (event: MouseEvent): void => {
    if (this.formState.effectiveDisabled) {
      event.preventDefault();

      return;
    }

    if (this.selectionGuard.endsSelection(event, this)) {
      return;
    }

    this.toggle();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.formState.effectiveDisabled || (event.key !== ' ' && event.key !== 'Enter')) {
      return;
    }

    // The key is always consumed. A held key repeats keydown, and a repeat must not flip the switch again,
    // least of all after a confirmation opened by the first press has taken the focus.
    event.preventDefault();

    if (!event.repeat) {
      this.toggle();
    }
  };

  private toggle(): void {
    const next = !this.checked;

    if (!dispatchBeforeChange(this, next)) {
      return;
    }

    this.checked = next;

    dispatchNativeCommit(this);
  }

  private resetForm(): void {
    this.checked = this.hasAttribute('checked');
  }

  private restoreFormState(state: string | File | FormData | null): void {
    if (state === 'checked') {
      this.checked = true;
    } else if (state === 'unchecked') {
      this.checked = false;
    }
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-switch': MndwSwitch;
  }
}
