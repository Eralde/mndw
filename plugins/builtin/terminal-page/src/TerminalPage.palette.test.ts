import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {MndwButton} from '@mndw/ui';
import {describe, expect, it} from 'vitest';

// happy-dom has no layout, so the fixed palette is read from the component stylesheet. The terminal surface stays
// dark in both themes; text drawn on it must not take a color from the theme tokens.
const source = readFileSync(join(import.meta.dirname, 'TerminalPage.svelte'), 'utf8');

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

  return new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(source)?.[1] ?? '';
}

function paletteValue(name: string): string {
  return new RegExp(`${name}\\s*:\\s*(#[0-9a-f]{6})\\s*;`, 'u').exec(source)?.[1] ?? '';
}

function buttonShadowCss(): string {
  const styles = MndwButton.styles as unknown as {cssText?: string} | Array<{cssText?: string}>;

  return Array.isArray(styles) ? styles.map((style) => style.cssText ?? '').join('\n') : (styles.cssText ?? '');
}

function linearize(channel: number): number {
  const value = channel / 255;

  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => linearize(parseInt(hex.slice(offset, offset + 2), 16)));

  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);

  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

describe('TerminalPage fixed dark palette', () => {
  it('paints the console hint from the page palette, not a theme token', () => {
    const hint = cssRule('.terminal-page .console-hint');

    expect(hint).toMatch(/color:\s*var\(--terminal-fg-muted\);/u);
    expect(hint).not.toMatch(/color:\s*var\(--mndw-/u);
  });

  it('keeps the console hint at least 4.5:1 on the fixed dark background', () => {
    const foreground = paletteValue('--terminal-fg-muted');
    const background = paletteValue('--terminal-bg');

    expect(foreground).toMatch(/^#[0-9a-f]{6}$/u);
    expect(background).toMatch(/^#[0-9a-f]{6}$/u);
    expect(contrastRatio(foreground, background)).toBeGreaterThanOrEqual(4.5);
  });

  it('overrides the kit focus ring with the fixed page color', () => {
    const page = cssRule('.terminal-page');

    expect(page).toMatch(/--terminal-focus:\s*#[0-9a-f]{6};/u);
    expect(page).toMatch(/--mndw-focus-ring:\s*var\(--terminal-focus\);/u);
  });

  it('keeps the focus ring at least 3:1 on both fixed dark surfaces', () => {
    const focus = paletteValue('--terminal-focus');
    const pageBackground = paletteValue('--terminal-bg');
    const chrome = paletteValue('--terminal-chrome');

    expect(focus).toMatch(/^#[0-9a-f]{6}$/u);
    expect(contrastRatio(focus, pageBackground)).toBeGreaterThanOrEqual(3);
    expect(contrastRatio(focus, chrome)).toBeGreaterThanOrEqual(3);
  });

  // happy-dom does not propagate inherited custom properties into a shadow root through getComputedStyle, so the
  // actual Lit stylesheet is checked instead: the focus rule consumes the inherited token, and the button's shadow
  // root never declares it, so the page's value is the only source.
  it('gives the xterm viewport scrollbar fallback the fixed dark track', () => {
    // A grouped rule above also ends with this selector, so the rule is matched with its declaration.
    expect(source).toMatch(
      /\n\.terminal-page \.terminal-content :global\(\.xterm-viewport\) \{\s*--scrollbar-track: var\(--terminal-bg\);/u,
    );
  });

  it('leaves the focus token inherited into the button shadow root', () => {
    const css = buttonShadowCss();

    expect(css).toMatch(
      /outline:\s*var\(--mndw-focus-w\)\s+solid\s+var\(--_mndw-focus-ring,\s*var\(--mndw-focus-ring\)\);/u,
    );
    expect(css).not.toMatch(/--mndw-focus-ring\s*:/u);
    expect(css).not.toMatch(/--_mndw-focus-ring\s*:/u);
  });
});
