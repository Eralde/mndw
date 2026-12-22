import {LitElement, type PropertyDeclarations, type TemplateResult, css, html, nothing} from 'lit';
import type {MndwIconName} from '../icon/generated/names.js';
import {hostTypography} from '../styles/base.js';

export const MNDW_EMPTY_STATE_TAG = 'mndw-empty-state';

export interface MndwEmptyStateProps {
  icon?: MndwIconName;
  heading: string;
  text?: string;
  compact?: boolean;
  headingLevel?: 2 | 3 | 4;
}

/** Empty content presentation with a heading, optional explanation, and an action slot. */
export class MndwEmptyState extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    icon: {type: String},
    heading: {type: String},
    text: {type: String},
    compact: {type: Boolean, reflect: true},
    headingLevel: {type: Number, attribute: 'heading-level', reflect: true},
  };

  public static override readonly styles = css`
    :host {
      ${hostTypography}

      display: block;
      box-sizing: border-box;
      min-width: 0;
      color: var(--mndw-text-subtle);
      text-align: center;
    }

    :host([hidden]) {
      display: none;
    }

    [part='container'] {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--mndw-space-3);
      box-sizing: border-box;
      min-width: 0;
      padding: var(--mndw-space-6);
    }

    :host([compact]) [part='container'] {
      gap: var(--mndw-space-2);
      padding: var(--mndw-space-3);
    }

    mndw-icon {
      color: var(--mndw-text-muted);
      font-size: 1.5rem;
    }

    h2,
    h3,
    h4,
    p {
      margin: 0;
    }

    [part='title'] {
      color: var(--mndw-text);
      font: var(--mndw-type-heading-3);
    }

    [part='text'] {
      max-width: 36rem;
      font: var(--mndw-type-body);
      overflow-wrap: anywhere;
    }

    [part='actions'] {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: var(--mndw-space-2);
    }

    [part='actions'][hidden] {
      display: none;
    }
  `;

  declare public icon?: MndwIconName;
  declare public heading: string;
  declare public text: string;
  declare public compact: boolean;
  declare public headingLevel: 2 | 3 | 4;

  constructor() {
    super();
    this.heading = '';
    this.text = '';
    this.compact = false;
    this.headingLevel = 2;
  }

  protected override render(): TemplateResult {
    const heading = this.renderHeading();
    const icon = this.icon ? html`<mndw-icon name=${this.icon} aria-hidden="true"></mndw-icon>` : nothing;
    const text = (this.text ?? '').trim() === '' ? nothing : html`<p part="text">${this.text}</p>`;

    return html`
      <div part="container">
        ${icon}
        ${heading}
        ${text}
        <div part="actions" ?hidden=${!this.hasSlottedAction}>
          <slot name="action" @slotchange=${this.onActionSlotChange}></slot>
        </div>
      </div>
    `;
  }

  private renderHeading(): TemplateResult {
    switch (this.headingLevel) {
      case 3:
        return html`<h3 part="title">${this.heading}</h3>`;
      case 4:
        return html`<h4 part="title">${this.heading}</h4>`;
      default:
        return html`<h2 part="title">${this.heading}</h2>`;
    }
  }

  private get hasSlottedAction(): boolean {
    return [...this.children].some((child) => child.slot === 'action');
  }

  private readonly onActionSlotChange = (): void => {
    this.requestUpdate();
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-empty-state': MndwEmptyState;
  }
}
