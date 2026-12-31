import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {LocaleController} from '../locale-controller.js';
import {getMndwUiText} from '../i18n.js';
import {neutralDotColor} from '../styles/base.js';

export const MNDW_STATUS_DOT_TAG = 'mndw-status-dot';

export type MndwStatusDotState = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

export interface MndwStatusDotProps {
  state?: MndwStatusDotState;
  label?: string;
}

/** Small state marker whose accessible name describes the state in text. */
export class MndwStatusDot extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    state: {type: String, reflect: true},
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

    [part='dot'] {
      box-sizing: border-box;
      flex: none;
      width: var(--mndw-space-2);
      height: var(--mndw-space-2);
      border-radius: 50%;
      background: var(--mndw-text-subtle);
      background: ${neutralDotColor};
    }

    :host([state='danger']) [part='dot'] {
      background: var(--mndw-danger);
    }

    :host([state='success']) [part='dot'] {
      background: var(--mndw-success);
    }

    :host([state='warning']) [part='dot'] {
      background: var(--mndw-warning);
    }

    :host([state='info']) [part='dot'] {
      background: var(--mndw-info);
    }

    @media (forced-colors: active) {
      :host([state]) [part='dot'] {
        border: 1px solid CanvasText;
        background: Canvas;
        forced-color-adjust: none;
      }
    }
  `;

  declare public state: MndwStatusDotState;
  declare public label: string;

  private readonly localeController = new LocaleController(
    this,
    {
      applyLocale: (): void => this.requestUpdate(),
    },
  );
  private readonly internals: ElementInternals | null;

  constructor() {
    super();

    this.state = 'neutral';
    this.label = '';
    this.internals = typeof this.attachInternals === 'function' ? this.attachInternals() : null;

    this.syncAria();
  }

  protected override willUpdate(): void {
    this.syncAria();
  }

  protected override render(): TemplateResult {
    const label = this.resolvedLabel;

    return html`
      <span part="dot" aria-hidden="true"></span>
      <span part="label">${label}</span>
    `;
  }

  private get resolvedLabel(): string {
    const label = (this.label ?? '').trim();

    if (label !== '') {
      return label;
    }

    const state = this.state;

    if (state === 'success' || state === 'warning' || state === 'danger' || state === 'info') {
      return getMndwUiText(`status-dot.${state}`);
    }

    return getMndwUiText('status-dot.neutral');
  }

  private syncAria(): void {
    if (this.internals === null) {
      return;
    }

    this.internals.role = 'img';
    this.internals.ariaLabel = this.resolvedLabel;
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-status-dot': MndwStatusDot;
  }
}
