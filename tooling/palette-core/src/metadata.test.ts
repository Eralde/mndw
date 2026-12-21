import {describe, expect, it} from 'vitest';
import {
  ALL_THEME_CSS_VARIABLES,
  PALETTE_CONTRAST_PAIRS,
  PALETTE_CSS_VARIABLES,
  RAISED_BUTTON_CSS_VARIABLES,
} from './metadata.js';

describe('palette metadata', () => {
  it('maps every token to one CSS variable', () => {
    expect(PALETTE_CSS_VARIABLES).toHaveLength(22);
    expect(new Set(PALETTE_CSS_VARIABLES.map((entry) => entry.token)).size).toBe(22);
    expect(PALETTE_CSS_VARIABLES.find((entry) => entry.token === 'surfaceRaised')?.cssVar)
      .toBe('--mndw-surface-raised');
    expect(PALETTE_CSS_VARIABLES.find((entry) => entry.token === 'controlHover')?.cssVar)
      .toBe('--mndw-control-hover');
  });

  it('marks raised-button variables as derived and keeps them outside palette roles', () => {
    expect(RAISED_BUTTON_CSS_VARIABLES).toHaveLength(8);
    expect(RAISED_BUTTON_CSS_VARIABLES.every((entry) => entry.derived === true)).toBe(true);
    expect(RAISED_BUTTON_CSS_VARIABLES.map((entry) => entry.cssVar)).toEqual([
      '--mndw-raised-button-border',
      '--mndw-raised-button-bottom-border',
      '--mndw-raised-button-fill',
      '--mndw-raised-button-hover-fill',
      '--mndw-raised-button-top-highlight',
      '--mndw-raised-button-pressed-fill',
      '--mndw-raised-button-pressed-border',
      '--mndw-raised-button-pressed-text',
    ]);
    expect(ALL_THEME_CSS_VARIABLES).toHaveLength(30);
    expect(PALETTE_CSS_VARIABLES.map((entry) => entry.token)).not.toContain('raisedButtonFill');
  });

  it('references only known tokens in contrast pairs', () => {
    const names = new Set(PALETTE_CSS_VARIABLES.map((entry) => entry.token));

    for (const pair of PALETTE_CONTRAST_PAIRS) {
      expect(names.has(pair.fg)).toBe(true);
      expect(names.has(pair.bg)).toBe(true);
    }
  });
});
