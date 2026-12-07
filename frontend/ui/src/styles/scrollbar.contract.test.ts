// @vitest-environment happy-dom
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {MndwTextarea} from '../textarea/textarea.js';
import {scrollbarFallback} from './base.js';

const readKit = async (): Promise<string> => readFile(resolve(process.cwd(), 'src/styles/kit.css'), 'utf8');

const withoutComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//gu, '');

const normalized = (css: string): string =>
  withoutComments(css).replace(/\s+/gu, ' ')
    .trim();

const kitBlock = (css: string): string => {
  const start = css.indexOf('/* mndw-scrollbar:start */');
  const end = css.indexOf('/* mndw-scrollbar:end */');

  expect(start, 'start marker').toBeGreaterThanOrEqual(0);
  expect(end, 'end marker').toBeGreaterThan(start);

  return css.slice(start, end);
};

/** Selector of every innermost rule that declares the property, so `@supports` wrappers are looked through. */
const selectorsDeclaring = (css: string, property: RegExp): string[] => {
  return [...withoutComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter((match) => property.test(match[2]))
    .map((match) => match[1].replace(/\s+/gu, ' ').trim());
};

const STANDARD_PROPERTIES = /(?:^|[\s;])scrollbar-(?:color|width)\s*:/u;

describe('.mndw-scrollbar fallback', () => {
  it('is the same rule set in kit.css and in the shadow-root fragment', async () => {
    expect(normalized(String(scrollbarFallback))).toBe(normalized(kitBlock(await readKit())));
  });

  it('is the fragment <mndw-textarea> adopts, on its inner textarea', () => {
    expect(normalized(String(MndwTextarea.styles))).toContain(normalized(String(scrollbarFallback)));
  });

  it('sets the standard properties only on the class itself, and only where ::-webkit-scrollbar is unsupported', async () => {
    const kit = await readKit();

    for (const css of [kit, String(scrollbarFallback)]) {
      expect(selectorsDeclaring(css, STANDARD_PROPERTIES)).toEqual(['.mndw-scrollbar']);
      expect(normalized(css)).toMatch(
        /@supports not selector\(::-webkit-scrollbar\) \{ \.mndw-scrollbar \{[^}]*scrollbar-color:[^}]*\} \}/u,
      );
    }
  });

  it('keeps the unitless size steps and defaults them to the size token', async () => {
    const kit = await readKit();
    const tokens = await readFile(resolve(process.cwd(), '../sdk/src/tokens.css'), 'utf8');
    const token = tokens.match(/--mndw-scrollbar-size:\s*([0-9.]+)rem;/u)?.[1];

    expect(kit).toContain('width: calc(var(--scrollbar-size, 10) * 0.0625rem);');
    expect(kit).toContain('height: calc(var(--scrollbar-size, 10) * 0.0625rem);');
    expect(kit).not.toContain('var(--scrollbar-size, 10) * 1px');
    expect(10 * 0.0625).toBe(Number(token));
  });
});
