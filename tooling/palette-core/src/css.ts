import {ALL_THEME_CSS_VARIABLES, type PaletteTokenMap, type ThemeName} from './metadata.js';
import {deriveRaisedButtonTokens} from './raised-button.js';

export function paletteToCss(map: PaletteTokenMap, options: {selector?: string} = {}): string {
  const selector = options.selector ?? ':root';
  const block = (theme: ThemeName): string => {
    const palette = {...map[theme], ...deriveRaisedButtonTokens(map[theme], theme)};
    const declarations = ALL_THEME_CSS_VARIABLES.map((entry) => `  ${entry.cssVar}: ${palette[entry.token]};`);
    const firstDerivedIndex = ALL_THEME_CSS_VARIABLES.findIndex((entry) => entry.derived === true);

    if (firstDerivedIndex >= 0) {
      declarations.splice(firstDerivedIndex, 0, '  /* Derived raised-button roles */');
    }

    return declarations.join('\n');
  };

  return `${selector},
${selector}[data-theme='dark'] {
${block('dark')}
}

${selector}[data-theme='light'] {
${block('light')}
}
`;
}
