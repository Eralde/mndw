import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import {getMndwUiText} from '../i18n.js';
import {LocaleController} from '../locale-controller.js';
import {hostTypography} from '../styles/base.js';
import type {MndwTooltipPlacement} from '../tooltip/tooltip.js';

export const MNDW_HELP_TAG = 'mndw-help';

/**
 * A small round "?" that shows `text` in a tooltip on hover and focus. It is a ghost `<mndw-button>` inside a
 * `<mndw-tooltip>`, so the focus ring, the touch target, the description wiring and Escape dismissal are the
 * ones those two already have; this element only adds the round outline and the layout.
 *
 * The accessible name is `label` (what the help is about; "Help" when unset) and the description is `text`.
 */
export class MndwHelp extends LitElement {
  public static override readonly shadowRootOptions: ShadowRootInit = {
    mode: 'open',
    delegatesFocus: true,
  };

  public static readonly properties: PropertyDeclarations = {
    text: {type: String},
    label: {type: String},
    placement: {type: String, reflect: true},
  };

  public static override readonly styles = css`
    /*
     * A flex box rather than an inline one: an inline-block host around the inline-flex button leaves
     * the line it sits in taller than the circle, and the "?" then rides high or low beside a label
     * or a field. Here the host is exactly the circle in a flex row and centered on the text line in
     * running text.
     */
    :host {
      ${hostTypography}

      display: inline-flex;
      vertical-align: middle;
    }

    :host([hidden]) {
      display: none;
    }

    mndw-button {
      display: inline-flex;
    }

    /* The kit's own focus ring and touch target stay on the inner button; only its shape changes. */
    mndw-button::part(button) {
      box-sizing: border-box;
      width: 1.5rem;
      min-width: 1.5rem;
      height: 1.5rem;
      min-height: 1.5rem;
      padding: 0;
      border: var(--mndw-border-w) solid var(--mndw-border);
      border-radius: 50%;
    }
  `;

  declare public text: string;
  declare public label: string;
  declare public placement: MndwTooltipPlacement;

  // Re-renders when the locale changes, for the default label.
  private readonly localeController = new LocaleController(this);

  constructor() {
    super();

    this.text = '';
    this.label = '';
    this.placement = 'bottom';
  }

  protected override render(): TemplateResult {
    return html`
      <mndw-tooltip
        .text=${this.text}
        .placement=${this.placement}
      >
        <mndw-button
          variant="ghost"
          size="sm"
          aria-label=${this.label || getMndwUiText('help.label')}
        >?</mndw-button>
      </mndw-tooltip>
    `;
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-help': MndwHelp;
  }
}
