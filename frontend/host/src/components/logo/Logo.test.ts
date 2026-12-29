import {readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const logoSource = readFileSync(new URL('./Logo.svelte', import.meta.url), 'utf8');

function pathData(svg: string): string[] {
  return [...svg.matchAll(/<path\b[^>]*?\sd="([^"]+)"/gu)].map((match) => match[1] ?? '');
}

describe('Logo', () => {
  it('draws the word in the theme text color, so a theme switch recolors it at once', () => {
    const rule = logoSource.match(/\}\s*\.mndw-logo__word\s*\{([^}]*)\}/u)?.[1] ?? '';

    expect(rule).toContain('fill: var(--mndw-text);');
    expect(logoSource.match(/<svg\b[^>]*mndw-logo__word[\s\S]*?<\/svg>/u)?.[0]).not.toMatch(/\sfill=/u);
  });

  it('keeps the mark the owner drew: the favicon file has the same shapes', () => {
    const favicon = readFileSync(new URL('../../../public/favicon.svg', import.meta.url), 'utf8');

    expect(pathData(favicon).length).toBeGreaterThan(1);

    for (const shape of pathData(favicon)) {
      expect(logoSource).toContain(`d="${shape}"`);
    }
  });
});
