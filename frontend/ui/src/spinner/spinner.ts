import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {LocaleController} from '../locale-controller.js';
import {type LocalizedPropertyState, createLocalizedProperty} from '../localized-property.js';
import {getMndwUiText} from '../i18n.js';

export const MNDW_SPINNER_TAG = 'mndw-spinner';

export interface MndwSpinnerProps {
  label?: string;
}

/** Busy indicator with a polite status announcement and a readable label. */
export class MndwSpinner extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    label: {type: String},
  };

  public static override readonly styles = css`
    :host {
      display: inline-flex;
      align-items: center;
      gap: var(--mndw-space-2);
      color: var(--mndw-text);
      font: var(--mndw-type-body);
    }

    :host([hidden]) {
      display: none;
    }

    [part='spinner'] {
      box-sizing: border-box;
      flex: none;
      width: var(--mndw-space-4);
      height: var(--mndw-space-4);
      border: calc(var(--mndw-border-w) * 2) solid var(--mndw-border);
      border-top-color: var(--mndw-accent);
      border-radius: 50%;
      animation: mndw-spinner-rotate var(--mndw-spinner-period, 900ms) linear infinite;
    }

    @keyframes mndw-spinner-rotate {
      to {
        transform: rotate(360deg);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      [part='spinner'] {
        animation-duration: 2.4s;
      }
    }

    @media (forced-colors: active) {
      [part='spinner'] {
        border-color: CanvasText;
        border-top-color: Highlight;
        forced-color-adjust: none;
      }
    }
  `;

  declare public label: string;

  private readonly labelState: LocalizedPropertyState<string>;
  private readonly localeController = new LocaleController(
    this,
    {
      applyLocale: (): void => {
        this.labelState.setGenerated(getMndwUiText('spinner.loading'));
      },
    },
  );
  private readonly internals: ElementInternals | null;

  constructor() {
    super();

    this.labelState = createLocalizedProperty<string>(this, 'label');

    this.labelState.setGenerated(getMndwUiText('spinner.loading'));

    this.internals = typeof this.attachInternals === 'function' ? this.attachInternals() : null;

    this.syncAria();
  }

  protected override willUpdate(): void {
    this.syncAria();
  }

  protected override render(): TemplateResult {
    const label = (this.label ?? '').trim() || getMndwUiText('spinner.loading');

    return html`
      <span part="spinner" aria-hidden="true"></span>
      <span part="label">${label}</span>
    `;
  }

  private syncAria(): void {
    if (this.internals === null) {
      return;
    }

    this.internals.role = 'status';
    this.internals.ariaLabel = (this.label ?? '').trim() || getMndwUiText('spinner.loading');
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-spinner': MndwSpinner;
  }
}
