export type ThemeName = 'light' | 'dark';

export type BaseTokenName =
  | 'bg'
  | 'surface'
  | 'surfaceRaised'
  | 'border'
  | 'textSubtle'
  | 'textMuted'
  | 'text'
  | 'accent'
  | 'accentHover'
  | 'accentContrast'
  | 'danger'
  | 'dangerBg'
  | 'success'
  | 'successBg'
  | 'warning'
  | 'warningBg'
  | 'info'
  | 'infoBg'
  | 'focusRing'
  | 'surfaceHover'
  | 'controlHover'
  | 'shadowColor';

export type RaisedButtonTokenName =
  | 'raisedButtonBorder'
  | 'raisedButtonBottomBorder'
  | 'raisedButtonFill'
  | 'raisedButtonHoverFill'
  | 'raisedButtonTopHighlight'
  | 'raisedButtonPressedFill'
  | 'raisedButtonPressedBorder'
  | 'raisedButtonPressedText';

export type TokenName = BaseTokenName;
export type ThemeTokenName = BaseTokenName | RaisedButtonTokenName;

export type PaletteTokenMap = Record<ThemeName, Record<BaseTokenName, string>>;
export type ThemeTokenValues = Record<ThemeName, Record<ThemeTokenName, string>>;

export interface PaletteCssVariable<T extends ThemeTokenName = ThemeTokenName> {
  token: T;
  cssVar: string;
  derived?: true;
  optional?: true;
}

export const BASE_PALETTE_CSS_VARIABLES: readonly PaletteCssVariable<BaseTokenName>[] = [
  {token: 'bg', cssVar: '--mndw-bg'},
  {token: 'surface', cssVar: '--mndw-surface'},
  {token: 'surfaceRaised', cssVar: '--mndw-surface-raised'},
  {token: 'border', cssVar: '--mndw-border'},
  {token: 'textSubtle', cssVar: '--mndw-text-subtle'},
  {token: 'textMuted', cssVar: '--mndw-text-muted'},
  {token: 'text', cssVar: '--mndw-text'},
  {token: 'accent', cssVar: '--mndw-accent'},
  {token: 'accentHover', cssVar: '--mndw-accent-hover'},
  {token: 'accentContrast', cssVar: '--mndw-accent-contrast'},
  {token: 'danger', cssVar: '--mndw-danger'},
  {token: 'dangerBg', cssVar: '--mndw-danger-bg'},
  {token: 'success', cssVar: '--mndw-success'},
  {token: 'successBg', cssVar: '--mndw-success-bg'},
  {token: 'warning', cssVar: '--mndw-warning'},
  {token: 'warningBg', cssVar: '--mndw-warning-bg'},
  {token: 'info', cssVar: '--mndw-info'},
  {token: 'infoBg', cssVar: '--mndw-info-bg'},
  {token: 'focusRing', cssVar: '--mndw-focus-ring'},
  {token: 'surfaceHover', cssVar: '--mndw-surface-hover'},
  {token: 'controlHover', cssVar: '--mndw-control-hover', optional: true},
  {token: 'shadowColor', cssVar: '--mndw-shadow-color'},
] as const;

export const RAISED_BUTTON_CSS_VARIABLES: readonly PaletteCssVariable<RaisedButtonTokenName>[] = [
  {token: 'raisedButtonBorder', cssVar: '--mndw-raised-button-border', derived: true},
  {token: 'raisedButtonBottomBorder', cssVar: '--mndw-raised-button-bottom-border', derived: true},
  {token: 'raisedButtonFill', cssVar: '--mndw-raised-button-fill', derived: true},
  {token: 'raisedButtonHoverFill', cssVar: '--mndw-raised-button-hover-fill', derived: true},
  {token: 'raisedButtonTopHighlight', cssVar: '--mndw-raised-button-top-highlight', derived: true},
  {token: 'raisedButtonPressedFill', cssVar: '--mndw-raised-button-pressed-fill', derived: true},
  {token: 'raisedButtonPressedBorder', cssVar: '--mndw-raised-button-pressed-border', derived: true},
  {token: 'raisedButtonPressedText', cssVar: '--mndw-raised-button-pressed-text', derived: true},
] as const;

export const PALETTE_CSS_VARIABLES: readonly PaletteCssVariable<TokenName>[] = BASE_PALETTE_CSS_VARIABLES;

export const ALL_THEME_CSS_VARIABLES: readonly PaletteCssVariable<ThemeTokenName>[] = [
  ...BASE_PALETTE_CSS_VARIABLES,
  ...RAISED_BUTTON_CSS_VARIABLES,
] as const;

export interface PaletteContrastPair {
  fg: BaseTokenName;
  bg: BaseTokenName;
  min: number;
}

export const PALETTE_CONTRAST_PAIRS: readonly PaletteContrastPair[] = [
  {fg: 'text', bg: 'surface', min: 4.5},
  {fg: 'text', bg: 'bg', min: 4.5},
  {fg: 'textMuted', bg: 'surface', min: 4.5},
  {fg: 'textSubtle', bg: 'surface', min: 4.5},
  {fg: 'border', bg: 'surface', min: 3},
  {fg: 'accentContrast', bg: 'accent', min: 4.5},
  {fg: 'danger', bg: 'dangerBg', min: 4.5},
  {fg: 'text', bg: 'surfaceRaised', min: 4.5},
  {fg: 'text', bg: 'surfaceHover', min: 4.5},
  {fg: 'text', bg: 'controlHover', min: 4.5},
  {fg: 'textSubtle', bg: 'surfaceRaised', min: 4.5},
  {fg: 'textMuted', bg: 'surfaceRaised', min: 4.5},
  {fg: 'border', bg: 'surfaceRaised', min: 3},
  {fg: 'focusRing', bg: 'surfaceRaised', min: 3},
  {fg: 'success', bg: 'successBg', min: 4.5},
  {fg: 'warning', bg: 'warningBg', min: 4.5},
  {fg: 'info', bg: 'infoBg', min: 4.5},
] as const;
