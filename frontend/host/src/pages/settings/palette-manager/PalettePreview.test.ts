import {describe, expect, it} from 'vitest';
import previewSource from './PalettePreview.svelte?raw';

describe('PalettePreview layout', () => {
  // jsdom computes no layout, so the rules are checked in the stylesheet text.
  it('keeps the grid to one shrinkable column and wraps long warning and error text', () => {
    expect(previewSource).toMatch(
      /\.mndw-palette-preview\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*minmax\(0, 1fr\);/u,
    );
    expect(previewSource).toMatch(/\.mndw-palette-preview__warnings\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
    expect(previewSource).toMatch(/\.mndw-palette-preview > \.mndw-alert\s*\{[^}]*overflow-wrap:\s*anywhere;/u);
  });
});
