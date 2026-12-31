import {type CSSResult, css, unsafeCSS} from 'lit';

export type TouchTargetPseudo = 'before' | 'after';

/**
 * Adds an invisible tap area to an existing activation target. Keep the pseudo-element on the control that handles
 * the bubbled event; use real row sizing for stacked controls so adjacent hit areas cannot overlap.
 */
export const touchTarget = (
  selector: string,
  pseudo: TouchTargetPseudo,
  position: 'relative' | 'absolute' = 'relative',
): CSSResult => {
  return css`
  ${unsafeCSS(selector)} {
    position: ${unsafeCSS(position)};
    isolation: isolate;
  }

  ${unsafeCSS(selector)}::${unsafeCSS(pseudo)} {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    z-index: 0;
    width: max(var(--mndw-target-min), 100%);
    height: max(var(--mndw-target-min), 100%);
    pointer-events: auto;
    transform: translate(-50%, -50%);
  }
`;
};

/**
 * Focus indicator shared by every control. Palette generator validates focus ring against
 * `--mndw-surface-raised` at 3:1.
 */
export const focusRing: CSSResult = css`
  outline: var(--mndw-focus-w) solid var(--_mndw-focus-ring, var(--mndw-focus-ring));
  outline-offset: 0.0625rem;
`;

/** Shared danger treatment for controls that expose the invalid or aria-invalid host state. */
export const invalidField: CSSResult = css`
  :host([invalid]),
  :host([aria-invalid='true']) {
    --_mndw-field-border: var(--mndw-danger);
    --_mndw-focus-ring: var(--mndw-danger);
  }
`;

/**
 * Placeholder color for text-entry controls. `--mndw-text-subtle` is a high-contrast palette token (about 10:1), so
 * typed text and placeholder looked alike; mixing it toward the raised field surface keeps placeholders above the
 * 4.5:1 text minimum in both themes without a new palette token.
 */
export const placeholderColor: CSSResult =
  css`color-mix(in srgb, var(--mndw-text-subtle) 70%, var(--mndw-surface-raised))`;

/**
 * Dot of a state that has no tone (off, offline, unknown). `--mndw-text-muted` is nearly the text color in both themes
 * (about 14:1), so a gray dot was the strongest mark on a page; mixing `--mndw-text-subtle` toward the page keeps it
 * at 3:1 or more on every surface in both themes and makes it paler in the light theme and darker in the dark one.
 * `.mndw-badge` in `kit.css` and the MWS page carry the same expression: plain CSS cannot import this one. Put
 * `var(--mndw-text-subtle)` on the line before it, for a browser without `color-mix`.
 */
export const neutralDotColor: CSSResult = css`color-mix(in srgb, var(--mndw-text-subtle) 60%, var(--mndw-bg))`;

/** Shared hover treatment for bordered fields. */
export const fieldHover: CSSResult = css`
  border-color: var(--mndw-text-subtle);
`;

/** Shared hover treatment for controls on a surface. */
export const surfaceHover: CSSResult = css`
  background: var(--mndw-surface-hover);
`;

/** Shared hover treatment for controls whose surface needs a stronger contrast shift. */
export const controlHover: CSSResult = css`
  background: var(--mndw-control-hover);
`;

/** Shared hover treatment for controls whose active state uses the accent pair. */
export const accentHover: CSSResult = css`
  border-color: var(--mndw-accent-hover);
  background: var(--mndw-accent-hover);
`;

/** Shared foreground hover treatment for text and icon controls. */
export const textHover: CSSResult = css`
  color: var(--mndw-text);
`;

/**
 * The `.mndw-scrollbar` rules of kit.css for a shadow root, where the page stylesheet does not reach. Put the class
 * on the scrollable element. The rules stay equal to kit.css (scrollbar.contract.test.ts).
 */
export const scrollbarFallback: CSSResult = css`
  .mndw-scrollbar::-webkit-scrollbar {
    width: calc(var(--scrollbar-size, 10) * 0.0625rem);
    height: calc(var(--scrollbar-size, 10) * 0.0625rem);
  }

  .mndw-scrollbar::-webkit-scrollbar-track {
    background: var(--scrollbar-track, var(--mndw-scrollbar-track));
  }

  .mndw-scrollbar::-webkit-scrollbar-thumb {
    border: var(--mndw-focus-w) solid var(--scrollbar-track, var(--mndw-scrollbar-track));
    border-radius: var(--mndw-scrollbar-radius);
    background: var(--scrollbar-thumb, var(--mndw-scrollbar-thumb));
  }

  .mndw-scrollbar::-webkit-scrollbar-thumb:hover {
    background: var(--scrollbar-thumb-hover, var(--mndw-scrollbar-thumb-hover));
  }

  .mndw-scrollbar::-webkit-scrollbar-corner {
    background: var(--scrollbar-track, var(--mndw-scrollbar-track));
  }

  @supports not selector(::-webkit-scrollbar) {
    .mndw-scrollbar {
      scrollbar-width: thin;
      scrollbar-color: var(--scrollbar-thumb, var(--mndw-scrollbar-thumb)) var(--scrollbar-track, var(--mndw-scrollbar-track));
    }
  }
`;

export type MndwControlSize = 'sm' | 'md';

/**
 * Small controls override the shared height and horizontal padding without changing typography.
 * Both sizes also declare their values on `:host`: custom properties inherit into slotted
 * descendants, so without the md defaults a nested md control would keep the sm metrics.
 */
export const controlSize: CSSResult = css`
  :host {
    --_mndw-control-h: var(--mndw-control-h);
    --_mndw-control-padding: var(--mndw-space-3);
  }

  :host([size='sm']) {
    --_mndw-control-h: var(--mndw-control-h-sm);
    --_mndw-control-padding: var(--mndw-space-2);
  }
`;

/**
 * Metrics every control shares, so a select and a button line up when adjacent.
 *
 * Typography is `inherit`, NOT a token — deliberately. The token default belongs on `:host`
 * (see `hostTypography`), because a declaration on the inner element wins over anything a
 * consumer sets on the custom element, and there would then be no way to resize a control
 * from outside without reaching through `::part()`. Icon buttons need exactly that: the
 * existing `.gear-btn` rules set `font-size: 1.125rem` on the element.
 */
export const controlBase: CSSResult = css`
  box-sizing: border-box;
  min-height: var(--_mndw-control-h, var(--mndw-control-h));
  padding: 0 var(--_mndw-control-padding, var(--mndw-space-3));
  border-radius: var(--mndw-radius-md);
  font-family: inherit;
  font-size: inherit;
  line-height: inherit;
`;

/**
 * Token defaults, applied to `:host` so a consumer's `font-size` on the element overrides
 * them through normal inheritance.
 */
export const hostTypography: CSSResult = css`
  font: var(--mndw-type-body);
  font-weight: inherit;
  font-style: inherit;
  font-variant-numeric: inherit;
`;
