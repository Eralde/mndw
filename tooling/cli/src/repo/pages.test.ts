import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path/posix';
import {fileURLToPath} from 'node:url';
import {type RepositoryIndex, validateRepositoryIndex} from '@mndw/sdk-internal';
import {describe, expect, it} from 'vitest';

import {renderRepositoryPages} from './pages.js';

type Version = RepositoryIndex['plugins'][number]['versions'][number];

const COMPLETE_INDEX = fileURLToPath(
  new URL('../../fixtures/repository/index/valid/complete.json', import.meta.url),
);
const ATTACK = '<script>alert(1)</script>';
const ATTACK_ATTRIBUTE = '"><img src=x onerror=alert(1)>';

function loadIndex(): RepositoryIndex {
  const result = validateRepositoryIndex(JSON.parse(readFileSync(COMPLETE_INDEX, 'utf8')));

  if (result.status !== 'ok') {
    throw new Error('the complete fixture must be a valid index');
  }

  return result.index;
}

/** Two plugins by two authors; the first has three versions, the newest of them withdrawn. */
function sampleIndex(): RepositoryIndex {
  const index = loadIndex();
  const base = index.plugins[0];

  if (base === undefined) {
    throw new Error('the complete fixture must hold a plugin');
  }

  const release = (version: string, overrides: Partial<Version> = {}): Version => ({
    ...base.versions[0],
    version,
    manifest: {...base.versions[0]?.manifest, version},
    ...overrides,
  });

  return {
    ...index,
    plugins: [
      {
        ...base,
        versions: [
          release('1.0.0', {publishedAt: '2026-10-01T10:00:00Z'}),
          release('1.10.0-beta.1', {manifest: {capabilities: ['rci:read'], backend: {kind: 'service'}}}),
          release('1.10.0', {yanked: {reason: 'Leaks the session token.', security: true}}),
          release('1.9.0'),
        ],
      },
      {
        ...base,
        name: 'alpha-widget',
        author: {id: 'a-other', name: 'Other Author'},
        versions: [release('0.1.0', {archives: {any: {path: 'a/b.zip', size: 10, sha256: 'a'.repeat(64)}}})],
      },
    ],
  };
}

function allHtml(pages: Record<string, string>): string {
  return Object.values(pages).join('\n');
}

describe('renderRepositoryPages', () => {
  it('writes an English page at the root and a Russian one under ru/ for the list, each plugin and each author', () => {
    const pages = renderRepositoryPages(sampleIndex());

    expect(Object.keys(pages)).toEqual([
      'authors/a-mndw-team/index.html',
      'authors/a-other/index.html',
      'index.html',
      'plugins/alpha-widget/index.html',
      'plugins/sample-widget/index.html',
      'ru/authors/a-mndw-team/index.html',
      'ru/authors/a-other/index.html',
      'ru/index.html',
      'ru/plugins/alpha-widget/index.html',
      'ru/plugins/sample-widget/index.html',
    ]);
    expect(pages['index.html']).toContain('<html lang="en">');
    expect(pages['ru/index.html']).toContain('<html lang="ru">');
    expect(pages['ru/plugins/sample-widget/index.html']).toContain('Пример');
  });

  it('escapes every string from the index and loads nothing from outside', () => {
    const index = sampleIndex();
    const plugin = index.plugins[0];
    const version = plugin?.versions[0];

    if (plugin === undefined || version === undefined) {
      throw new Error('the sample index must hold a version');
    }

    const hostile: RepositoryIndex = {
      ...index,
      repository: {...index.repository, name: ATTACK},
      plugins: [
        {
          ...plugin,
          author: {id: plugin.author.id, name: ATTACK_ATTRIBUTE},
          license: ATTACK,
          versions: [
            {
              ...version,
              texts: {en: {label: ATTACK, description: ATTACK}, ru: {label: ATTACK_ATTRIBUTE, description: ATTACK}},
              manifest: {...version.manifest, capabilities: [ATTACK]},
              yanked: {reason: ATTACK_ATTRIBUTE, security: false},
            },
          ],
        },
      ],
    };
    const output = allHtml(renderRepositoryPages(hostile));

    expect(output).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(output).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(output).not.toMatch(/<(?:script|img|link|iframe)|<[^>]*\ssrc=/);
  });

  it('links a source address only for http and https and shows any other scheme as plain text', () => {
    const index = sampleIndex();
    const plugin = index.plugins[0];

    if (plugin === undefined) {
      throw new Error('the sample index must hold a plugin');
    }

    const pageFor = (source: string): string =>
      renderRepositoryPages({...index, plugins: [{...plugin, source}]})['plugins/sample-widget/index.html'] ?? '';
    const github = pageFor('https://github.com/Eralde/mndw-examples');
    const other = pageFor('https://git.example.org/team/repo');

    expect(github).toContain('<a href="https://github.com/Eralde/mndw-examples" rel="noopener noreferrer">');
    expect(github).toContain(
      'href="https://github.com/Eralde/mndw-examples/commit/0123456789abcdef0123456789abcdef01234567"',
    );
    expect(other).toContain('<a href="https://git.example.org/team/repo" rel="noopener noreferrer">');
    expect(other).not.toContain('/commit/');

    // A query or fragment would put the commit path inside it: the bare commit id is shown instead.
    expect(pageFor('https://github.com/Eralde/mndw-examples?x=1')).not.toContain('/commit/');
    expect(pageFor('https://github.com/Eralde/mndw-examples#readme')).not.toContain('/commit/');

    // The link text is the address the link goes to, so a look-alike host shows its punycode form.
    expect(pageFor('https://g\u0456thub.com/a/b')).toContain('>https://xn--gthub-n2e.com/a/b</a>');

    for (const source of ['javascript:alert(1)', 'ftp://example.org/repo', 'not an address']) {
      const page = pageFor(source);

      expect(page).not.toMatch(/href="(?:javascript|ftp|not)/);
      expect(page).toContain(`<dd>${source.replace('&', '&amp;')}</dd>`);
    }
  });

  it('gives the same bytes for the same index, whatever the order of its plugins and versions', () => {
    const index = sampleIndex();
    const shuffled: RepositoryIndex = {
      ...index,
      plugins: index.plugins.map((plugin) => ({...plugin, versions: [...plugin.versions].reverse()})).reverse(),
    };

    expect(renderRepositoryPages(index)).toEqual(renderRepositoryPages(index));
    expect(renderRepositoryPages(shuffled)).toEqual(renderRepositoryPages(index));
  });

  it('orders versions that differ only in build metadata the same way for any input order', () => {
    const index = sampleIndex();
    const plugin = index.plugins[0];
    const version = plugin?.versions[0];

    if (plugin === undefined || version === undefined) {
      throw new Error('the sample index must hold a version');
    }

    const withBuilds = (builds: string[]): RepositoryIndex => ({
      ...index,
      plugins: [{...plugin, versions: builds.map((build) => ({...version, version: `1.0.0+${build}`}))}],
    });

    expect(renderRepositoryPages(withBuilds(['a', 'b']))).toEqual(renderRepositoryPages(withBuilds(['b', 'a'])));
  });

  it('shows a withdrawn version with its reason and the newest available version in the summary', () => {
    const pages = renderRepositoryPages(sampleIndex());
    const english = pages['plugins/sample-widget/index.html'] ?? '';
    const russian = pages['ru/plugins/sample-widget/index.html'] ?? '';

    expect(english).toContain('Withdrawn for a security reason.</strong> Leaks the session token.');
    expect(russian).toContain('Отозвана из-за проблемы безопасности.</strong> Leaks the session token.');
    expect(english).toContain('<dt>Latest version</dt><dd>1.10.0-beta.1</dd>');
    expect(english).toContain('<li><code>rci:read</code></li>');
    expect(english).toContain('<dt>Backend part</dt><dd>yes</dd>');
    expect(english.indexOf('<span class="nowrap">1.10.0</span>')).toBeLessThan(
      english.indexOf('<span class="nowrap">1.10.0-beta.1</span>'),
    );
    expect(english.indexOf('<span class="nowrap">1.10.0-beta.1</span>')).toBeLessThan(
      english.indexOf('<span class="nowrap">1.9.0</span>'),
    );
    expect(english.indexOf('<span class="nowrap">1.9.0</span>')).toBeLessThan(
      english.indexOf('<span class="nowrap">1.0.0</span>'),
    );
  });

  it('shows a notice at the top of the plugin page for a security-withdrawn version, in both languages', () => {
    const pages = renderRepositoryPages(sampleIndex());
    const english = pages['plugins/sample-widget/index.html'] ?? '';
    const russian = pages['ru/plugins/sample-widget/index.html'] ?? '';

    expect(english).toContain(
      '<p class="yanked">Version 1.10.0 was withdrawn for a security reason: Leaks the session token.</p>',
    );
    expect(russian).toContain(
      '<p class="yanked">Версия 1.10.0 отозвана из-за проблемы безопасности: Leaks the session token.</p>',
    );
    expect(english.indexOf('was withdrawn for a security reason')).toBeLessThan(english.indexOf('<dl>'));
    expect(pages['plugins/alpha-widget/index.html']).not.toContain('was withdrawn');
  });

  it('escapes the reason in the top security notice', () => {
    const index = sampleIndex();
    const versions = index.plugins[0]?.versions ?? [];
    const target = versions.find((item) => item.version === '1.10.0');

    if (target !== undefined) {
      target.yanked = {reason: ATTACK, security: true};
    }

    const english = renderRepositoryPages(index)['plugins/sample-widget/index.html'] ?? '';

    expect(english).toContain('withdrawn for a security reason: &lt;script&gt;alert(1)&lt;/script&gt;.</p>');
    expect(english).not.toContain(ATTACK);
  });

  it('drops one final period of the reason in the top notice only, and keeps the reason as written in the table', () => {
    const index = sampleIndex();
    const versions = index.plugins[0]?.versions ?? [];

    for (const item of versions) {
      if (item.version === '1.10.0') {
        item.yanked = {reason: 'No final period', security: true};
      } else if (item.version === '1.9.0') {
        item.yanked = {reason: 'Ellipsis...', security: true};
      }
    }

    const english = renderRepositoryPages(index)['plugins/sample-widget/index.html'] ?? '';

    expect(english).toContain(
      '<p class="yanked">Version 1.10.0 was withdrawn for a security reason: No final period.</p>',
    );
    expect(english).toContain('<p class="yanked">Version 1.9.0 was withdrawn for a security reason: Ellipsis...</p>');
    expect(english).toContain('</strong> Ellipsis...</div>');
    expect(
      renderRepositoryPages(sampleIndex())['plugins/sample-widget/index.html'],
    ).toContain('</strong> Leaks the session token.</div>');
  });

  it('shows no top notice for an ordinary withdrawal', () => {
    const index = sampleIndex();
    const target = index.plugins[0]?.versions.find((item) => item.version === '1.10.0');

    if (target !== undefined) {
      target.yanked = {reason: 'Superseded.', security: false};
    }

    const pages = renderRepositoryPages(index);

    for (const path of ['plugins/sample-widget/index.html', 'ru/plugins/sample-widget/index.html']) {
      expect(pages[path]).not.toContain('<p class="yanked">');
      expect(pages[path]).toContain('Superseded.');
    }
  });

  it('lists several security-withdrawn versions one per line, newest first', () => {
    const index = sampleIndex();

    for (const item of index.plugins[0]?.versions ?? []) {
      if (item.version === '1.0.0' || item.version === '1.9.0') {
        item.yanked = {reason: `Old flaw ${item.version}.`, security: true};
      }
    }

    const english = renderRepositoryPages(index)['plugins/sample-widget/index.html'] ?? '';
    const lines = [...english.matchAll(/<p class="yanked">(Version [^<]*)<\/p>/g)].map((match) => match[1]);

    expect(lines).toEqual([
      'Version 1.10.0 was withdrawn for a security reason: Leaks the session token.',
      'Version 1.9.0 was withdrawn for a security reason: Old flaw 1.9.0.',
      'Version 1.0.0 was withdrawn for a security reason: Old flaw 1.0.0.',
    ]);
  });

  it('puts the withdrawal notice in the first cell of the version row, so a narrow screen shows it', () => {
    const english = renderRepositoryPages(sampleIndex())['plugins/sample-widget/index.html'] ?? '';
    const columns = [...(/<thead><tr>(.*?)<\/tr><\/thead>/s.exec(english)?.[1] ?? '').matchAll(/<th>(.*?)<\/th>/g)];
    const row = /<tr>\n(<td class="version withdrawn">.*?)<\/tr>/s.exec(english)?.[1] ?? '';
    const firstCell = /^<td[^>]*>(.*?)<\/td>/s.exec(row)?.[1] ?? '';

    expect(columns.map((column) => column[1])).toEqual([
      'Version',
      'Published',
      'Works with mndw',
      'Devices',
      'Source commit',
    ]);
    expect(firstCell).toContain('<span class="nowrap">1.10.0</span><div class="yanked">');
    expect(firstCell).toContain('Leaks the session token.');
  });

  it('allows only its own style sheet by hash and uses h3 for the plugin cards of an author page', () => {
    const pages = renderRepositoryPages(sampleIndex());
    const page = pages['index.html'] ?? '';
    const style = /<style>(.*?)<\/style>/s.exec(page)?.[1] ?? '';
    const hash = createHash('sha256').update(style)
      .digest('base64');
    const author = pages['authors/a-mndw-team/index.html'] ?? '';

    expect(page).toContain(`style-src 'sha256-${hash}'`);
    expect(page).not.toContain('unsafe-inline');
    expect(author).toMatch(/<h3><a href="[^"]+">Sample widget<\/a><\/h3>/);
    expect(author).not.toMatch(/<h2><a /);
  });

  it('links every page to pages that exist, including the switch to the other language', () => {
    const pages = renderRepositoryPages(sampleIndex());

    for (const [path, page] of Object.entries(pages)) {
      const hrefs = [...page.matchAll(/ href="([^"]+)"/g)].map((match) => match[1] ?? '');
      const internal = hrefs.filter((href) => !href.startsWith('https://'));

      expect(internal.length).toBeGreaterThan(0);

      for (const href of internal) {
        expect(pages, `${path} links to ${href}`).toHaveProperty([join(dirname(path), href)]);
      }
    }

    expect(pages['plugins/sample-widget/index.html']).toContain('href="../../ru/plugins/sample-widget/index.html"');
    expect(pages['ru/plugins/sample-widget/index.html']).toContain('href="../../../plugins/sample-widget/index.html"');
  });

  it('refuses a plugin name or author id that would leave the site folder', () => {
    const index = sampleIndex();
    const plugin = index.plugins[0];

    if (plugin === undefined) {
      throw new Error('the sample index must hold a plugin');
    }

    expect(() => renderRepositoryPages({...index, plugins: [{...plugin, name: '../escape'}]})).toThrow('plugin name');
    expect(() => renderRepositoryPages({...index, plugins: [{...plugin, author: {id: 'a/b', name: 'x'}}]})).toThrow(
      'author id',
    );
  });

  it('says so when the repository has no plugins', () => {
    const pages = renderRepositoryPages({...sampleIndex(), plugins: []});

    expect(Object.keys(pages)).toEqual(['index.html', 'ru/index.html']);
    expect(pages['index.html']).toContain('No plugins have been published yet.');
    expect(pages['ru/index.html']).toContain('Пока не опубликовано ни одного плагина.');
  });
});
