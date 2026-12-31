import {LitElement, type PropertyDeclarations, type PropertyValues, type TemplateResult, css, html} from 'lit';
import {type MndwLabelSource, dispatchLabelChange} from '../field/field.js';
import {dispatchNativeCommit} from '../forms/native-events.js';
import {FormAssociatedController} from '../forms/form-associated.js';
import {InvalidAnnouncement} from '../forms/invalid-announcement.js';
import {getMndwUiText} from '../i18n.js';
import {LocaleController} from '../locale-controller.js';
import {type MndwControlSize, controlSize, focusRing, hostTypography} from '../styles/base.js';
import {MNDW_SEGMENT_CHANGE_EVENT, MNDW_SEGMENT_TAG, type MndwSegment} from './segment.js';

export const MNDW_SEGMENTED_TAG = 'mndw-segmented';

/** Attributes the group writes onto its segments, and therefore the only ones it may remove. */
const OWNED_SEGMENT_ATTRIBUTES = ['role', 'aria-checked', 'aria-disabled', 'tabindex'];

const FORWARD_KEYS = ['ArrowRight', 'ArrowDown'];
const BACKWARD_KEYS = ['ArrowLeft', 'ArrowUp'];

export class MndwSegmented extends LitElement {
  public static readonly formAssociated = true;

  /** A non-empty `label` is the accessible name; its children are segments, never labels. */
  public static readonly mndwLabelSource: MndwLabelSource = 'label-property';

  public static readonly properties: PropertyDeclarations = {
    value: {type: String},
    size: {type: String, reflect: true},
    layout: {type: String, reflect: true},
    label: {type: String},
    disabled: {type: Boolean, reflect: true},
    required: {type: Boolean, reflect: true},
    invalid: {type: Boolean, reflect: true},
    name: {type: String, reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: inline-flex;
    }

    :host([layout='grid']) {
      display: flex;
      width: 100%;
      min-width: 0;
    }

    ${controlSize}

    :host([disabled]) {
      pointer-events: none;
      opacity: 0.5;
    }

    [part='group'] {
      box-sizing: border-box;
      min-height: var(--_mndw-control-h);
      display: inline-flex;
      gap: var(--mndw-space-1);
      padding: 0.125rem;
      border: var(--mndw-border-w) solid var(--mndw-border);
      border-radius: var(--mndw-radius-md);
      background: var(--mndw-surface);
    }

    :host([layout='grid']) [part='group'] {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      width: 100%;
      min-width: 0;
    }

    ::slotted(mndw-segment) {
      --_mndw-control-height: max(
        calc(var(--_mndw-control-h) - 2 * var(--mndw-border-w) - 2 * 0.125rem),
        var(--mndw-target-min)
      );
    }

    :host([layout='grid']) ::slotted(mndw-segment) {
      --_mndw-segment-white-space: normal;
      --_mndw-segment-overflow-wrap: anywhere;
      --_mndw-segment-flex: 1 1 auto;

      width: 100%;
      min-width: 0;
    }

    ::slotted(mndw-segment:focus-visible) {
      ${focusRing}

      border-radius: var(--mndw-radius-sm);
    }
  `;

  declare public value: string;
  declare public size: MndwControlSize;
  declare public layout: 'row' | 'grid';
  declare public label: string;
  declare public disabled: boolean;
  declare public required: boolean;
  declare public invalid: boolean;
  declare public name: string;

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
  private readonly touched = new InvalidAnnouncement(
    this,
    {
      requestUpdate: () => {
        this.requestUpdate();
      },
    },
  );
  private owned: MndwSegment[] = [];
  private ownsAriaLabel = false;
  private ownedAriaLabel: string | null = null;
  private readonly localeController = new LocaleController(this);

  constructor() {
    super();

    this.value = '';
    this.size = 'md';
    this.layout = 'row';
    this.label = '';
    this.disabled = false;
    this.required = false;
    this.invalid = false;
    this.name = '';

    this.addEventListener('click', this.onClick);
    this.addEventListener('keydown', this.onKeyDown);
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.formState.captureInitialAttributes(['value']);
    this.addEventListener(MNDW_SEGMENT_CHANGE_EVENT, this.onSegmentChange);
    // Disconnecting released the segments; a moved node keeps its slot assignment, so no slotchange would rewire them.
    this.requestUpdate();
  }

  public override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.removeEventListener(MNDW_SEGMENT_CHANGE_EVENT, this.onSegmentChange);
    this.releaseSegments(this.owned);

    this.owned = [];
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
      <div part="group">
        <slot @slotchange=${this.onSlotChange}></slot>
      </div>
    `;
  }

  protected override updated(changed: PropertyValues): void {
    const selected = this.syncSegments();

    this.syncHost(selected);
    this.syncFormState(selected);

    // A label source that changes after mount would leave a wrapping field's suppression stale.
    if (changed.has('label') && changed.get('label') !== undefined) {
      dispatchLabelChange(this);
    }
  }

  /** A segment with no value is ignored rather than treated as an error. */
  private segments(): MndwSegment[] {
    return [...this.children].filter((child): child is MndwSegment =>
      child.localName === MNDW_SEGMENT_TAG && (child as MndwSegment).value !== ''
    );
  }

  private isSegmentDisabled(segment: MndwSegment): boolean {
    return segment.disabled || this.formState.effectiveDisabled;
  }

  private syncSegments(): MndwSegment | null {
    const segments = this.segments();
    const selected = segments.find((segment) => segment.value === this.value) ?? null;
    const tabStop = selected && !this.isSegmentDisabled(selected)
      ? selected
      : segments.find((segment) => !this.isSegmentDisabled(segment)) ?? null;

    this.releaseSegments(this.owned.filter((segment) => !segments.includes(segment)));

    for (const segment of segments) {
      segment.setAttribute('role', 'radio');
      segment.setAttribute('aria-checked', String(segment === selected));
      segment.setAttribute('aria-disabled', String(this.isSegmentDisabled(segment)));
      segment.setAttribute('tabindex', segment === tabStop && !this.formState.effectiveDisabled ? '0' : '-1');
    }

    this.owned = segments;

    return selected;
  }

  private releaseSegments(segments: readonly MndwSegment[]): void {
    for (const segment of segments) {
      for (const attribute of OWNED_SEGMENT_ATTRIBUTES) {
        segment.removeAttribute(attribute);
      }
    }
  }

  private syncHost(selected: MndwSegment | null): void {
    const effectiveDisabled = this.formState.effectiveDisabled;
    const invalid = this.touched.authored
      ?? (this.invalid || (this.required && !selected && this.touched.isTouched));

    this.setAttribute('role', 'radiogroup');
    this.setAttribute('aria-orientation', 'horizontal');
    this.setAttribute('aria-disabled', String(effectiveDisabled));
    this.setAttribute('aria-required', String(this.required));
    this.syncAccessibleLabel();

    const internals = this.formState.internals;

    if (!internals) {
      return;
    }

    internals.role = 'radiogroup';
    internals.ariaOrientation = 'horizontal';
    internals.ariaLabel = this.label || null;
    internals.ariaDisabled = String(effectiveDisabled);
    internals.ariaRequired = String(this.required);
    internals.ariaInvalid = String(invalid);
  }

  private syncAccessibleLabel(): void {
    const current = this.getAttribute('aria-label');

    if (this.ownsAriaLabel && current !== this.ownedAriaLabel) {
      this.ownsAriaLabel = false;
      this.ownedAriaLabel = null;
    }

    if (this.label) {
      if (this.ownsAriaLabel || current === null) {
        this.setAttribute('aria-label', this.label);

        this.ownsAriaLabel = true;
        this.ownedAriaLabel = this.label;
      }

      return;
    }

    if (this.ownsAriaLabel) {
      this.removeAttribute('aria-label');

      this.ownsAriaLabel = false;
      this.ownedAriaLabel = null;
    }
  }

  private syncFormState(selected: MndwSegment | null): void {
    this.formState.setFormValue(selected ? selected.value : null, this.value);

    if (this.required && !selected) {
      const anchor = this.segments().find((segment) => !this.isSegmentDisabled(segment));

      this.formState.setValidity({valueMissing: true}, getMndwUiText('segmented.validation.required'), anchor);
    } else {
      this.formState.clearValidity();
    }
  }

  private readonly onSlotChange = (): void => {
    this.requestUpdate();
  };

  private readonly onSegmentChange = (): void => {
    this.requestUpdate();
  };

  private readonly onClick = (event: Event): void => {
    const segment = this.segmentFrom(event.target);

    if (!segment || this.isSegmentDisabled(segment)) {
      return;
    }

    this.activate(segment);
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    if (this.formState.effectiveDisabled) {
      return;
    }

    const focusable = this.segments().filter((segment) => !this.isSegmentDisabled(segment));

    if (focusable.length === 0) {
      return;
    }

    const next = this.nextSegment(event.key, focusable, this.segmentFrom(event.target));

    if (!next) {
      return;
    }

    event.preventDefault();
    this.activate(next);
  };

  private nextSegment(key: string, focusable: MndwSegment[], from: MndwSegment | null): MndwSegment | null {
    const current = from ? focusable.indexOf(from) : -1;
    const last = focusable.length - 1;

    if (FORWARD_KEYS.includes(key)) {
      return focusable[current < 0 || current === last ? 0 : current + 1];
    }

    if (BACKWARD_KEYS.includes(key)) {
      return focusable[current <= 0 ? last : current - 1];
    }

    if (key === 'Home') {
      return focusable[0] ?? null;
    }

    if (key === 'End') {
      return focusable[last] ?? null;
    }

    if (key === ' ' && current >= 0) {
      return focusable[current];
    }

    return null;
  }

  private segmentFrom(target: EventTarget | null): MndwSegment | null {
    const segment = target instanceof Element ? target.closest<MndwSegment>(MNDW_SEGMENT_TAG) : null;

    return segment?.parentElement === this ? segment : null;
  }

  private activate(segment: MndwSegment): void {
    const changed = this.value !== segment.value;

    this.value = segment.value;

    segment.focus();

    if (changed) {
      dispatchNativeCommit(this);
    }
  }

  private resetForm(): void {
    this.value = this.getAttribute('value') ?? '';

    this.touched.reset();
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
    'mndw-segmented': MndwSegmented;
  }
}
