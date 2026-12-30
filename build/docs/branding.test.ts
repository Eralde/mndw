import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';

import config from '../../docs/plugin-author/.vitepress/config.mts';

const repoRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const publicDir = resolve(repoRoot, 'docs/plugin-author/public');
const read = (path: string): string => {
  return readFileSync(resolve(repoRoot, path), 'utf8');
};

function headLinks(): Array<{rel: string; href: string}> {
  return (config.head ?? []).flatMap((entry) => {
    const [tag, attributes] = entry;

    return tag === 'link' && attributes?.rel !== undefined
      ? [{rel: String(attributes.rel), href: String(attributes.href)}]
      : [];
  });
}

describe('site branding', () => {
  it('links the favicons under the site base, each to a file in public/', () => {
    const base = config.base ?? '/';

    expect(headLinks().map((link) => link.rel)).toEqual(['icon', 'icon', 'apple-touch-icon']);

    for (const link of headLinks()) {
      expect(link.href.startsWith(`${base}`), link.href).toBe(true);
      expect(existsSync(resolve(publicDir, link.href.slice(base.length))), link.href).toBe(true);
    }
  });

  it('shows the logo in the top bar in place of the site title, light and dark', () => {
    const themeConfig = config.themeConfig as {logo?: {light: string; dark: string; alt: string}; siteTitle?: unknown};

    expect(themeConfig.siteTitle).toBe(false);
    expect(themeConfig.logo?.alt).toBe('mndw');

    for (const file of [themeConfig.logo?.light, themeConfig.logo?.dark]) {
      expect(existsSync(resolve(publicDir, `.${file}`)), file).toBe(true);
    }

    expect(read('docs/plugin-author/public/logo.svg')).toContain('fill="#0d1114" d="M88.25');
    expect(read('docs/plugin-author/public/logo-dark.svg')).toContain('fill="#eaf3fb" d="M88.25');
  });

  it('names the home page heading by the logo, not by text', () => {
    const hero = read('docs/plugin-author/.vitepress/theme/components/HomeHero.vue');
    const heading = hero.match(/<h1\b[\s\S]*?<\/h1>/u)?.[0] ?? '';

    expect(heading).toContain('<VPImage');
    expect(heading).toContain('/logo.svg');
    expect(heading).toContain('/logo-dark.svg');
    expect(heading).toContain('alt: \'mndw\'');
    expect(heading.replace(/<[\s\S]*?>/gu, '').trim()).toBe('');
  });
});

describe('README logo', () => {
  it('opens with the logo in a picture with a dark and a light source, named mndw', () => {
    const readme = read('README.md');
    const heading = readme.match(/^<h1>[\s\S]*?<\/h1>/u)?.[0] ?? '';
    const sources = [...heading.matchAll(/<source media="\(prefers-color-scheme: (dark|light)\)" srcset="([^"]+)">/gu)];

    expect(heading).toContain('<picture>');
    expect(heading).toMatch(/<img src="[^"]+" alt="mndw"/u);
    expect(sources.map((source) => source[1])).toEqual(['dark', 'light']);

    for (const file of [...sources.map((source) => source[2]), /<img src="([^"]+)"/u.exec(heading)?.[1]]) {
      expect(existsSync(resolve(repoRoot, file ?? 'missing')), file).toBe(true);
    }
  });
});
