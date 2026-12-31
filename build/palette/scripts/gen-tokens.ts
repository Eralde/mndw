import {writeFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  type PaletteTokenMap,
  type RaisedButtonTokenName,
  type ThemeName,
  buildPalette,
  deriveRaisedButtonTokens,
  paletteToCss,
} from '@mndw/palette-core';
import {isMainModule} from '../../lib/is-main-module.mjs';
import {SCALE, type TokenScale, type TypeRole, type TypeStyle} from '../src/scale.js';

const here = dirname(fileURLToPath(import.meta.url));
// build/palette/scripts -> repo root -> frontend/sdk/src
const sdkSrc = resolve(here, '../../../frontend/sdk/src');

function renderTypeRoles(): string {
  const roles = Object.entries(SCALE.type) as Array<[TypeRole, TypeStyle]>;

  return roles
    .map(([role, {size, lineHeight, weight}]) =>
      [
        `  --mndw-type-${role}: ${weight} ${size}/${lineHeight} var(--mndw-font-sans);`,
        `  --mndw-type-${role}-size: ${size};`,
        `  --mndw-type-${role}-line-height: ${lineHeight};`,
        `  --mndw-type-${role}-weight: ${weight};`,
      ].join('\n')
    )
    .join('\n');
}

function renderDensityTokens(
  control: TokenScale['control'],
  sliderThumbSize: string,
  targetMin: string,
  switchSize: TokenScale['switch'],
  indent = '  ',
): string {
  return [
    `${indent}--mndw-control-h: ${control.base};`,
    `${indent}--mndw-control-h-sm: ${control.sm};`,
    `${indent}--mndw-control-h-lg: ${control.lg};`,
    `${indent}--mndw-slider-thumb-size: ${sliderThumbSize};`,
    `${indent}--mndw-target-min: ${targetMin};`,
    `${indent}--mndw-switch-w: ${switchSize.width};`,
    `${indent}--mndw-switch-h: ${switchSize.height};`,
  ].join('\n');
}

// Font names are quoted so stylelint's value-keyword-case leaves their casing
// intact; interior comments carry a leading blank line (comment-empty-line-before).
function renderStaticTokens(): string {
  return `  /* typography */
  --mndw-font-sans: ${SCALE.font.sans};
  --mndw-font-mono: ${SCALE.font.mono};
  --mndw-weight-normal: ${SCALE.weight.normal};
  --mndw-weight-semibold: ${SCALE.weight.semibold};

  /* typography roles */
${renderTypeRoles()}

  /* spacing (0.25rem scale) */
  --mndw-space-1: ${SCALE.space[1]};
  --mndw-space-2: ${SCALE.space[2]};
  --mndw-space-3: ${SCALE.space[3]};
  --mndw-space-4: ${SCALE.space[4]};
  --mndw-space-5: ${SCALE.space[5]};
  --mndw-space-6: ${SCALE.space[6]};

  /* radius + elevation */
  --mndw-radius-sm: ${SCALE.radius.sm};
  --mndw-radius-md: ${SCALE.radius.md};
  --mndw-radius-lg: ${SCALE.radius.lg};
  --mndw-shadow-1: ${SCALE.aliases.shadow1};
  --mndw-shadow-2: ${SCALE.aliases.shadow2};

  /* controls */
  --mndw-control-h: ${SCALE.control.base};
  --mndw-control-h-sm: ${SCALE.control.sm};
  --mndw-control-h-lg: ${SCALE.control.lg};
  --mndw-target-min: ${SCALE.targetMin};
  --mndw-border-w: ${SCALE.border.width};
  --mndw-focus-w: ${SCALE.border.focusWidth};

  /* motion */
  --mndw-duration-fast: ${SCALE.motion.fast};
  --mndw-duration-base: ${SCALE.motion.base};
  --mndw-easing: ${SCALE.motion.easing};

  /* scrollbars */
  --mndw-scrollbar-size: ${SCALE.scrollbar.size};
  --mndw-scrollbar-radius: ${SCALE.scrollbar.radius};
  --mndw-scrollbar-thumb-min-size: ${SCALE.scrollbar.thumbMinSize};
  --mndw-scrollbar-track: ${SCALE.aliases.scrollbarTrack};
  --mndw-scrollbar-thumb: ${SCALE.aliases.scrollbarThumb};
  --mndw-scrollbar-thumb-hover: ${SCALE.aliases.scrollbarThumbHover};

  /* component geometry */
  --mndw-switch-w: ${SCALE.switch.width};
  --mndw-switch-h: ${SCALE.switch.height};
  --mndw-slider-track-h: ${SCALE.slider.trackHeight};
  --mndw-slider-thumb-size: ${SCALE.slider.thumbSize};
  --mndw-heat-strip-height: ${SCALE.heatStrip.height};
  --mndw-table-sticky-top: ${SCALE.table.stickyTop};

  /* utilization heatmap scale (low -> critical) */
  --mndw-util-low: ${SCALE.utilization.low};
  --mndw-util-moderate: ${SCALE.utilization.moderate};
  --mndw-util-elevated: ${SCALE.utilization.elevated};
  --mndw-util-high: ${SCALE.utilization.high};
  --mndw-util-critical: ${SCALE.utilization.critical};`;
}

export function paletteMap(): PaletteTokenMap {
  return {light: buildPalette('light'), dark: buildPalette('dark')};
}

export function derivedPaletteMap(): Record<ThemeName, Record<RaisedButtonTokenName, string>> {
  return {
    light: deriveRaisedButtonTokens(buildPalette('light'), 'light'),
    dark: deriveRaisedButtonTokens(buildPalette('dark'), 'dark'),
  };
}

function renderTouchOverrides(): string {
  const {control, sliderThumbSize, targetMin, switch: switchSize} = SCALE.touch;

  return `@media (pointer: coarse) {
  :root {
${renderDensityTokens(control, sliderThumbSize, targetMin, switchSize, '    ')}
  }
}

[data-mndw-density='touch'] {
${renderDensityTokens(control, sliderThumbSize, targetMin, switchSize)}
}

[data-mndw-density='compact'] {
${renderDensityTokens(SCALE.control, SCALE.slider.thumbSize, SCALE.targetMin, SCALE.switch)}
}`;
}

export function renderCss(): string {
  return `/* GENERATED by build/palette/scripts/gen-tokens.ts — do not edit by hand.
   Run: pnpm generate-contracts */

:root {
${renderStaticTokens()}
}

${renderTouchOverrides()}

${paletteToCss(paletteMap())}`;
}

export function renderTs(): string {
  const map = paletteMap();
  const derived = derivedPaletteMap();

  return `/* GENERATED by build/palette/scripts/gen-tokens.ts — do not edit by hand. */
/** @module @mndw/sdk/tokens */
export const MNDW_TOKENS = ${JSON.stringify(map, null, 2)} as const;

export const MNDW_DERIVED_TOKENS = ${JSON.stringify(derived, null, 2)} as const;

export const MNDW_SCALE = ${JSON.stringify(SCALE, null, 2)} as const;

export type MndwThemeName = keyof typeof MNDW_TOKENS;
`;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  writeFileSync(resolve(sdkSrc, 'tokens.css'), renderCss());
  writeFileSync(resolve(sdkSrc, 'tokens.ts'), renderTs());
  console.log('[gen-tokens] wrote tokens.css and tokens.ts to frontend/sdk/src/');
}
