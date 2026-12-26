import {LitElement, type PropertyDeclarations, type TemplateResult, css, html, nothing} from 'lit';
import {AriaForwardingController, type AriaForwardingOptions, ariaObservedAttributes} from '../aria/aria-forwarding.js';
import {composedContains} from '../focus.js';
import {focusRing, hostTypography} from '../styles/base.js';

export const MNDW_DROPZONE_TAG = 'mndw-dropzone';

export type MndwDropzoneSize = 'l' | 'xl';

const ARIA_OPTIONS = {
  forward: ['aria-description', 'aria-describedby', 'aria-keyshortcuts', 'aria-roledescription', 'aria-busy'],
  observeHost: false,
} as const satisfies AriaForwardingOptions;

const TOUCH_PRIMARY_QUERY = '(hover: none) and (pointer: coarse)';

function isTouchPrimary(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia(TOUCH_PRIMARY_QUERY).matches;
}

/**
 * A dashed drop target with a pictogram, a heading, a hint and a browse button. It only collects files: it
 * never reads, filters by type or uploads them, and it owns no state beyond the drag highlight. The caller
 * supplies every text (`heading`, `hint`, `browse`) and validates the files it gets.
 *
 * The whole zone is one `role="button"` (Enter, Space and a click open the picker); the visible browse button is
 * a presentational duplicate and is `inert`, so there is one tab stop and no interactive element nested in
 * another. A drop and a pick both set `files` and then fire one native, bubbling `change` from the host, like
 * `<input type="file">`; with `multiple` unset only the first file is kept. The input's own `change` is not
 * composed, so it never leaves the shadow root and listeners see exactly one. The hidden file input is reset after a
 * pick so the same file can be chosen again.
 *
 * The attribute is `heading`, not `title`: `title` on an element is also the native tooltip text.
 */
export class MndwDropzone extends LitElement {
  public static override readonly shadowRootOptions: ShadowRootInit = {
    mode: 'open',
    delegatesFocus: true,
  };

  public static override get observedAttributes(): string[] {
    return [...new Set([...super.observedAttributes, ...ariaObservedAttributes(ARIA_OPTIONS)])];
  }

  public static readonly properties: PropertyDeclarations = {
    accept: {type: String, reflect: true},
    multiple: {type: Boolean, reflect: true},
    disabled: {type: Boolean, reflect: true},
    size: {type: String, reflect: true},
    heading: {type: String},
    hint: {type: String},
    browse: {type: String},
    ariaLabel: {type: String, attribute: 'aria-label'},
    dragOver: {state: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: block;
      box-sizing: border-box;
      width: 100%;
    }

    :host([hidden]) {
      display: none;
    }

    .zone {
      display: flex;
      align-items: center;
      justify-content: center;
      box-sizing: border-box;
      width: 100%;
      min-height: 7.5rem;
      padding: var(--mndw-space-5);
      border: var(--mndw-border-w) dashed var(--mndw-accent);
      border-radius: var(--mndw-radius-lg);
      background: transparent;
      color: var(--mndw-text);
      outline: none;
      cursor: pointer;
      transition:
        background-color var(--mndw-duration-base) var(--mndw-easing),
        border-color var(--mndw-duration-base) var(--mndw-easing);
    }

    :host([size='xl']) .zone {
      min-height: 10rem;
      padding: var(--mndw-space-6);
      /* No token above radius-lg: one and a half times it, so the step follows the scale. */
      border-radius: calc(var(--mndw-radius-lg) * 1.5);
    }

    .zone:hover:not(.disabled),
    .zone.drag-over:not(.disabled) {
      border-color: var(--mndw-accent);
      background: var(--mndw-info-bg);
    }

    .zone:focus-visible:not(.disabled) {
      border-color: var(--mndw-focus-ring);
      background: var(--mndw-info-bg);
      ${focusRing}
    }

    .zone.disabled {
      border-color: var(--mndw-border);
      background: var(--mndw-surface);
      cursor: not-allowed;
    }

    .content {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--mndw-space-3);
      min-width: 0;
      text-align: center;
    }

    :host([size='xl']) .content {
      gap: var(--mndw-space-4);
    }

    .pictogram {
      width: 2rem;
      height: 2rem;
      color: var(--mndw-accent);
    }

    :host([size='xl']) .pictogram {
      width: 3rem;
      height: 3rem;
    }

    .instructions {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--mndw-space-1);
      width: 100%;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .heading {
      font: var(--mndw-type-heading-3);
      color: var(--mndw-text);
    }

    .hint {
      font: var(--mndw-type-body);
      color: var(--mndw-text-subtle);
    }

    .zone.disabled .pictogram,
    .zone.disabled .heading,
    .zone.disabled .hint {
      color: var(--mndw-text-subtle);
    }

    /* The browse button dims itself; the rest follows the kit's disabled convention. */
    .zone.disabled :is(.pictogram, .instructions) {
      opacity: 0.65;
    }

    input {
      display: none;
    }

    [hidden] {
      display: none;
    }

    @media (hover: none) and (pointer: coarse) {
      .zone {
        min-height: 5rem;
        padding: var(--mndw-space-3);
      }

      :host([size='xl']) .zone {
        min-height: 6rem;
        padding: var(--mndw-space-4);
      }

      .content,
      :host([size='xl']) .content {
        gap: var(--mndw-space-2);
      }

      .pictogram {
        width: 1.5rem;
        height: 1.5rem;
      }

      :host([size='xl']) .pictogram {
        width: 2rem;
        height: 2rem;
      }

      .hint {
        display: none;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .zone {
        transition: none;
      }
    }
  `;

  declare public accept: string;
  declare public multiple: boolean;
  declare public disabled: boolean;
  declare public size: MndwDropzoneSize;
  declare public heading: string;
  declare public hint: string;
  declare public browse: string;
  declare public ariaLabel: string;

  declare private dragOver: boolean;

  private pickedFiles: readonly File[] = Object.freeze([]);

  /**
   * The zone is the `role="button"` element. Its name stays the dropzone's own (`aria-label` property or
   * the visible texts) and its disabled state follows `disabled`, so neither is forwarded.
   */
  private readonly aria = new AriaForwardingController(this, ARIA_OPTIONS);

  constructor() {
    super();

    this.accept = '';
    this.multiple = false;
    this.disabled = false;
    this.size = 'l';
    this.heading = '';
    this.hint = '';
    this.browse = '';
    this.ariaLabel = '';
    this.dragOver = false;

    this.addEventListener('dragover', this.onDragOver);
    this.addEventListener('dragleave', this.onDragLeave);
    this.addEventListener('drop', this.onDrop);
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

  /** The files of the last pick or drop (a frozen copy); empty before the first. A disabled zone leaves it as is. */
  public get files(): readonly File[] {
    return this.pickedFiles;
  }

  /** Opens the file picker, as a click on the zone does. Does nothing while disabled. */
  public open(): void {
    if (this.disabled) {
      return;
    }

    this.renderRoot.querySelector<HTMLInputElement>('input')?.click();
  }

  protected render(): TemplateResult {
    const name = this.ariaLabel || this.visibleName();
    const classes = ['zone', this.disabled ? 'disabled' : '', this.dragOver ? 'drag-over' : '']
      .filter((token) => token !== '')
      .join(' ');

    return html`
      <div
        part="zone"
        class=${classes}
        role="button"
        tabindex=${this.disabled ? '-1' : '0'}
        aria-label=${name || nothing}
        aria-disabled=${this.disabled ? 'true' : nothing}
        @click=${this.onClick}
        @keydown=${this.onKeydown}
      >
        <input
          part="input"
          id="input"
          type="file"
          .accept=${this.accept}
          .multiple=${this.multiple}
          ?disabled=${this.disabled}
          @change=${this.onInputChange}
        />
        <div part="content" class="content">
          <mndw-icon part="pictogram" class="pictogram" name="circle-arrow-up"></mndw-icon>
          <div part="instructions" class="instructions">
            <span part="heading" class="heading" ?hidden=${this.heading === ''}>${this.heading}</span>
            <span part="hint" class="hint" ?hidden=${this.hint === ''}>${this.hint}</span>
          </div>
          <mndw-button
            part="browse"
            variant="primary"
            size=${this.size === 'xl' ? 'md' : 'sm'}
            ?disabled=${this.disabled}
            inert
            aria-hidden="true"
          >
            <mndw-icon name="arrow-up"></mndw-icon>
            ${this.browse}
          </mndw-button>
        </div>
      </div>
    `;
  }

  protected override updated(): void {
    const zone = this.renderRoot.querySelector('[part="zone"]');

    if (zone) {
      this.aria.sync(zone);
    }
  }

  // Every visible text is in the name (the browse button is aria-hidden), so "click Browse" works by voice.
  // The drag hint is hidden on touch screens, so it leaves the name there too.
  private visibleName(): string {
    const action = [isTouchPrimary() ? '' : this.hint, this.browse].filter((text) => text !== '').join(' ');

    return [this.heading, action].filter((text) => text !== '').join('. ');
  }

  private emit(files: File[]): void {
    const picked = this.multiple ? files : files.slice(0, 1);

    if (picked.length === 0) {
      return;
    }

    this.pickedFiles = Object.freeze([...picked]);

    this.dispatchEvent(new Event('change', {bubbles: true}));
  }

  private readonly onClick = (event: Event): void => {
    // `input.click()` raises a click that bubbles back through the zone; it must not open the picker again.
    if (event.composedPath()[0] instanceof HTMLInputElement) {
      return;
    }

    this.open();
  };

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) {
      return;
    }

    event.preventDefault();
    this.open();
  };

  private readonly onInputChange = (event: Event): void => {
    const input = event.currentTarget as HTMLInputElement;
    // `files` is live: copy it before the reset empties it.
    const files = Array.from(input.files ?? []);

    input.value = '';

    this.emit(files);
  };

  private readonly onDragOver = (event: DragEvent): void => {
    // Without this the browser would navigate to a dropped file, also on a disabled zone.
    event.preventDefault();

    if (this.disabled) {
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'none';
      }

      return;
    }

    this.dragOver = true;
  };

  private readonly onDragLeave = (event: DragEvent): void => {
    // Moving between the zone's own children also fires `dragleave`; the next `dragover` would restore the
    // highlight, but only after a flicker.
    if (event.relatedTarget instanceof Node && composedContains(this, event.relatedTarget)) {
      return;
    }

    this.dragOver = false;
  };

  private readonly onDrop = (event: DragEvent): void => {
    event.preventDefault();

    this.dragOver = false;

    if (this.disabled) {
      return;
    }

    this.emit(Array.from(event.dataTransfer?.files ?? []));
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-dropzone': MndwDropzone;
  }
}
