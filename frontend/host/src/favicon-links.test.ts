import {existsSync, readFileSync} from 'node:fs';
import {describe, expect, it} from 'vitest';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');

interface IconLink {
  rel: string;
  href: string;
}

function iconLinks(): IconLink[] {
  return [...html.matchAll(/<link\b([^>]*)>/gu)].flatMap((match) => {
    const rel = /\brel="([^"]+)"/u.exec(match[1] ?? '')?.[1] ?? '';
    const href = /\bhref="([^"]+)"/u.exec(match[1] ?? '')?.[1] ?? '';

    return rel.includes('icon') ? [{rel, href}] : [];
  });
}

describe('host document icons', () => {
  it('links an ICO, an SVG and an Apple touch icon', () => {
    expect(iconLinks().map((link) => `${link.rel} ${link.href}`)).toEqual([
      'icon /favicon.ico',
      'icon /favicon.svg',
      'apple-touch-icon /apple-touch-icon.png',
    ]);
  });

  it('points every link at a file the build copies to the web root', () => {
    for (const link of iconLinks()) {
      expect(link.href.startsWith('/'), link.href).toBe(true);
      expect(existsSync(new URL(`../public${link.href}`, import.meta.url)), link.href).toBe(true);
    }
  });
});
