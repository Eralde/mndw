import {contrastRatio, hexToChannels} from './contrast.js';
import {type BaseTokenName, type RaisedButtonTokenName, type ThemeName} from './metadata.js';
import {nudgeHexForContrast, withAlpha} from './ramp.js';

type BasePalette = Record<BaseTokenName, string>;

function colorHex(channels: [number, number, number], alpha: number): string {
  const color = channels.map((channel) =>
    Math.round(channel).toString(16)
      .padStart(2, '0')
  )
    .join('');

  if (alpha >= 1) {
    return `#${color}`;
  }

  return `#${color}${
    Math.round(alpha * 255).toString(16)
      .padStart(2, '0')
  }`;
}

export function mixSrgb(foreground: string, background: string, foregroundWeight: number): string {
  const fg = hexToChannels(foreground);
  const bg = hexToChannels(background);
  const bgWeight = 1 - foregroundWeight;
  const alpha = fg[3] * foregroundWeight + bg[3] * bgWeight;
  const channels = [0, 1, 2].map((index) =>
    ((fg[index] ?? 0) * fg[3] * foregroundWeight + (bg[index] ?? 0) * bg[3] * bgWeight) / alpha
  ) as [number, number, number];

  return colorHex(channels, alpha);
}

export function compositeOver(foreground: string, background: string): string {
  const fg = hexToChannels(foreground);
  const bg = hexToChannels(background);
  const alpha = fg[3] + bg[3] * (1 - fg[3]);
  const channels = [0, 1, 2].map((index) =>
    ((fg[index] ?? 0) * fg[3] + (bg[index] ?? 0) * bg[3] * (1 - fg[3])) / alpha
  ) as [number, number, number];

  return colorHex(channels, alpha);
}

export function deriveRaisedButtonTokens(
  palette: BasePalette,
  theme: ThemeName,
): Record<RaisedButtonTokenName, string> {
  const raisedBorder = theme === 'dark'
    ? mixSrgb(palette.border, palette.surfaceRaised, 0.55)
    : palette.border;
  const raisedBottomBorder = theme === 'dark' ? mixSrgb(palette.border, '#000000', 0.3) : palette.border;
  const raisedFill = mixSrgb(palette.accentContrast, palette.surfaceRaised, theme === 'dark' ? 0.05 : 0.08);
  const raisedHoverFill = mixSrgb(palette.accentContrast, palette.surfaceRaised, theme === 'dark' ? 0.08 : 0.14);
  const raisedTopHighlight = withAlpha(palette.accentContrast, theme === 'dark' ? 0.1 : 0.16);
  const raisedPressedFill = theme === 'dark'
    ? mixSrgb(palette.accent, palette.surface, 0.22)
    : mixSrgb(palette.shadowColor, palette.surface, 0.1);
  const pressedSurface = compositeOver(raisedPressedFill, palette.surface);
  const pressedBorder = theme === 'dark'
    ? mixSrgb(palette.accentHover, palette.surface, 0.75)
    : palette.border;
  const raisedPressedBorder = contrastRatio(pressedBorder, palette.surface) >= 3
    ? pressedBorder
    : nudgeHexForContrast(pressedBorder, palette.surface, 3);
  const pressedText = theme === 'dark'
    ? mixSrgb(palette.accentHover, '#ffffff', 0.4)
    : mixSrgb(palette.accent, palette.accentHover, 0.5);
  const raisedPressedText = contrastRatio(pressedText, pressedSurface) >= 4.5
    ? pressedText
    : nudgeHexForContrast(pressedText, pressedSurface, 4.5);

  return {
    raisedButtonBorder: raisedBorder,
    raisedButtonBottomBorder: raisedBottomBorder,
    raisedButtonFill: raisedFill,
    raisedButtonHoverFill: raisedHoverFill,
    raisedButtonTopHighlight: raisedTopHighlight,
    raisedButtonPressedFill: raisedPressedFill,
    raisedButtonPressedBorder: raisedPressedBorder,
    raisedButtonPressedText: raisedPressedText,
  };
}

export function raisedButtonContrastChecks(palette: BasePalette, theme: ThemeName): {
  pair: string;
  ratio: number;
  min: number;
}[] {
  const raised = deriveRaisedButtonTokens(palette, theme);

  return [
    {
      pair: 'raisedButtonPressedText on raisedButtonPressedFill',
      ratio: contrastRatio(
        raised.raisedButtonPressedText,
        compositeOver(raised.raisedButtonPressedFill, palette.surface),
      ),
      min: 4.5,
    },
    {
      pair: 'raisedButtonPressedBorder on surface',
      ratio: contrastRatio(raised.raisedButtonPressedBorder, palette.surface),
      min: 3,
    },
  ];
}
