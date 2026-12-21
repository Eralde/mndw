export function hexToChannels(hex: string): [number, number, number, number] {
  let value = hex.slice(1);

  if (value.length === 3) {
    value = [...value].map((channel) => `${channel}${channel}`).join('');
  }

  const alpha = value.length === 8 ? parseInt(value.slice(6, 8), 16) / 255 : 1;

  return [
    parseInt(value.slice(0, 2), 16),
    parseInt(value.slice(2, 4), 16),
    parseInt(value.slice(4, 6), 16),
    alpha,
  ];
}

function linearize(channel: number): number {
  const c = channel / 255;

  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToChannels(hex);

  return 0.2126 * linearize(r) + 0.7152 * linearize(g) + 0.0722 * linearize(b);
}

export function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);

  return (lighter + 0.05) / (darker + 0.05);
}

export function meetsContrast(fgHex: string, bgHex: string, target: number): boolean {
  return contrastRatio(fgHex, bgHex) >= target;
}
