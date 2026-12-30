import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';

export const MNDW_PROGRESS_TAG = 'mndw-progress';

const DEFAULT_MAX = 100;

/** Width of the sliding bar while indeterminate, in percent. */
const INDETERMINATE_BAR_WIDTH = 40;

/**
 * Progress bar whose ARIA lives in `ElementInternals`, so the bar and its `aria-value*` cannot drift.
 * Without a finite `value` it is indeterminate and slides a fixed-width bar.
 */
export class MndwProgress extends LitElement {
  public static readonly properties: PropertyDeclarations = {
    value: {type: Number},
    max: {type: Number},
    label: {type: String},
  };

  public static override readonly styles = css`
    :host {
      box-sizing: border-box;
      display: block;
      width: 100%;
    }

    [part='track'] {
      overflow: hidden;
      /* Twice the height of the scrollbar thumb, so the two do not look alike. The radius is half the height: the ends
         are round, and the bar inside inherits it. */
      height: var(--mndw-space-2);
      border-radius: calc(var(--mndw-space-2) / 2);
      /* The border color keeps about 3:1 against surface, surface-raised and surface-hover in both themes (the
         non-text contrast minimum); surface-raised is almost the tile surface, so it left the empty part of the
         bar invisible, and a translucent mix of the border was too faint (about 1.5:1). */
      background: var(--mndw-border);
    }

    [part='bar'] {
      height: 100%;
      border-radius: inherit;
      background: var(--mndw-accent);
    }

    [part='bar'].determinate {
      transition: width var(--mndw-duration-base) var(--mndw-easing);
    }

    [part='bar'].indeterminate {
      width: ${INDETERMINATE_BAR_WIDTH}%;
      animation: mndw-progress-bar 1.35s ease-in-out infinite alternate;
    }

    @media (prefers-reduced-motion: reduce) {
      [part='bar'].determinate {
        transition: none;
      }

      [part='bar'].indeterminate {
        animation-duration: 3s;
      }
    }

    /* Forced colors repaint an author background with the page color, which would leave the bar and its track
       invisible. The track is outlined in the person's text color and keeps their page color inside; a system color
       such as Highlight is kept, so the bar needs nothing more. */
    @media (forced-colors: active) {
      [part='track'] {
        box-sizing: border-box;
        border: 1px solid CanvasText;
      }

      [part='bar'] {
        background: Highlight;
      }
    }

    @keyframes mndw-progress-bar {
      from {
        transform: translateX(-100%);
      }

      to {
        transform: translateX(250%);
      }
    }
  `;

  declare public value: number;
  declare public max: number;
  declare public label: string;

  private readonly internals: ElementInternals | null;

  constructor() {
    super();

    this.value = Number.NaN;
    this.max = DEFAULT_MAX;
    this.label = '';
    this.internals = typeof this.attachInternals === 'function' ? this.attachInternals() : null;
  }

  protected override willUpdate(): void {
    this.syncAria();
  }

  protected override render(): TemplateResult {
    if (!this.hasValue) {
      return html`
        <div part="track"><div part="bar" class="indeterminate"></div></div>
      `;
    }

    return html`
      <div part="track">
        <div part="bar" class="determinate" style="width: ${this.percent}%"></div>
      </div>
    `;
  }

  /** A zero, negative, or non-numeric `max` cannot describe a ratio, so it falls back to the default. */
  private get effectiveMax(): number {
    return Number.isFinite(this.max) && this.max > 0 ? this.max : DEFAULT_MAX;
  }

  private get hasValue(): boolean {
    return Number.isFinite(this.value);
  }

  private get clampedValue(): number {
    return Math.min(Math.max(this.value, 0), this.effectiveMax);
  }

  private get percent(): number {
    return this.hasValue ? (this.clampedValue / this.effectiveMax) * 100 : 0;
  }

  private syncAria(): void {
    const internals = this.internals;

    if (!internals) {
      return;
    }

    internals.role = 'progressbar';
    internals.ariaLabel = this.label || null;

    if (!this.hasValue) {
      internals.ariaValueNow = null;
      internals.ariaValueMin = null;
      internals.ariaValueMax = null;
      internals.ariaBusy = 'true';

      return;
    }

    internals.ariaValueNow = String(this.clampedValue);
    internals.ariaValueMin = '0';
    internals.ariaValueMax = String(this.effectiveMax);
    internals.ariaBusy = null;
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-progress': MndwProgress;
  }
}
