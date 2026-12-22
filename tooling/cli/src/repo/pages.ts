import {createHash} from 'node:crypto';
import {dirname, relative} from 'node:path/posix';
import type {RepositoryIndex} from '@mndw/sdk-internal';

import {PAGES_STYLE} from './pages-style.js';

type PageLanguage = 'en' | 'ru';

type IndexPlugin = RepositoryIndex['plugins'][number];
type IndexVersion = IndexPlugin['versions'][number];

type PageTarget =
  | {readonly kind: 'list'}
  | {readonly kind: 'plugin'; readonly name: string}
  | {readonly kind: 'author'; readonly id: string};

interface PageTexts {
  readonly languageName: string;
  readonly languageSwitch: string;
  readonly noPlugins: string;
  readonly byAuthor: string;
  readonly version: string;
  readonly license: string;
  readonly source: string;
  readonly author: string;
  readonly latestVersion: string;
  readonly worksWith: string;
  readonly devices: string;
  readonly allDevices: string;
  readonly backend: string;
  readonly yes: string;
  readonly no: string;
  readonly capabilities: string;
  readonly versions: string;
  readonly published: string;
  readonly commit: string;
  readonly withdrawn: string;
  readonly withdrawnSecurity: string;
  readonly allWithdrawn: string;
  readonly securityNotice: (version: string, reason: string) => string;
  readonly authorPlugins: string;
  readonly install: string;
  readonly catalogLine: (serial: number, generated: string, expires: string) => string;
}

const TEXTS: Record<PageLanguage, PageTexts> = {
  en: {
    languageName: 'English',
    languageSwitch: 'Language',
    noPlugins: 'No plugins have been published yet.',
    byAuthor: 'by',
    version: 'Version',
    license: 'License',
    source: 'Source',
    author: 'Author',
    latestVersion: 'Latest version',
    worksWith: 'Works with mndw',
    devices: 'Devices',
    allDevices: 'all devices',
    backend: 'Backend part',
    yes: 'yes',
    no: 'no',
    capabilities: 'Capabilities',
    versions: 'Versions',
    published: 'Published',
    commit: 'Source commit',
    withdrawn: 'Withdrawn',
    withdrawnSecurity: 'Withdrawn for a security reason',
    allWithdrawn: 'All versions of this plugin are withdrawn.',
    securityNotice: (version, reason) => `Version ${version} was withdrawn for a security reason: ${reason}.`,
    authorPlugins: 'Plugins by this author',
    install: 'To install a plugin, open the plugin manager in mndw on your device and choose it in the catalog.',
    catalogLine: (serial, generated, expires) => `Catalog ${serial}, generated ${generated}, valid until ${expires}.`,
  },
  ru: {
    languageName: 'Русский',
    languageSwitch: 'Язык',
    noPlugins: 'Пока не опубликовано ни одного плагина.',
    byAuthor: 'автор:',
    version: 'Версия',
    license: 'Лицензия',
    source: 'Исходный код',
    author: 'Автор',
    latestVersion: 'Последняя версия',
    worksWith: 'Работает с mndw',
    devices: 'Устройства',
    allDevices: 'все устройства',
    backend: 'Серверная часть',
    yes: 'есть',
    no: 'нет',
    capabilities: 'Доступы',
    versions: 'Версии',
    published: 'Опубликована',
    commit: 'Коммит исходного кода',
    withdrawn: 'Отозвана',
    withdrawnSecurity: 'Отозвана из-за проблемы безопасности',
    allWithdrawn: 'Все версии этого плагина отозваны.',
    securityNotice: (version, reason) => `Версия ${version} отозвана из-за проблемы безопасности: ${reason}.`,
    authorPlugins: 'Плагины этого автора',
    install:
      'Чтобы установить плагин, откройте менеджер плагинов в mndw на вашем устройстве и выберите его в каталоге.',
    catalogLine: (serial, generated, expires) => `Каталог ${serial}, создан ${generated}, действует до ${expires}.`,
  },
};

// The style sheet is a constant, so its hash is too; the page allows that one style element and no other style.
const STYLE_HASH = createHash('sha256').update(PAGES_STYLE)
  .digest('base64');

const LANGUAGES: readonly PageLanguage[] = ['en', 'ru'];
const TARGET_ORDER = ['aarch64', 'mips', 'mipsel', 'any'] as const;

// An index that passed validation has names and ids in this set already. The check keeps the generator from writing
// outside the site folder when it is handed an index that did not.
const PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Markup that is safe to place in a page. Plain strings are data and are always escaped; only this class is not. */
class Html {
  constructor(public readonly value: string) {}
}

const escapeText = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;');

type HtmlPart = Html | string | number | readonly HtmlPart[];

const renderPart = (part: HtmlPart): string => {
  if (part instanceof Html) {
    return part.value;
  }

  if (typeof part === 'string') {
    return escapeText(part);
  }

  if (typeof part === 'number') {
    return String(part);
  }

  return part.map(renderPart).join('');
};

/** Tagged template that escapes every interpolated string; only text built by `html` itself is inserted as markup. */
const html = (strings: TemplateStringsArray, ...parts: HtmlPart[]): Html => {
  let result = strings[0] ?? '';

  parts.forEach((part, position) => {
    result += renderPart(part);
    result += strings[position + 1] ?? '';
  });

  return new Html(result);
};

function assertPathSegment(value: string, what: string): void {
  if (!PATH_SEGMENT.test(value)) {
    throw new Error(`Cannot make a page path from ${what} ${JSON.stringify(value)}`);
  }
}

function pagePath(language: PageLanguage, target: PageTarget): string {
  const prefix = language === 'en' ? '' : `${language}/`;

  switch (target.kind) {
    case 'list':
      return `${prefix}index.html`;
    case 'plugin':
      return `${prefix}plugins/${target.name}/index.html`;
    case 'author':
      return `${prefix}authors/${target.id}/index.html`;
  }
}

/** A link between two pages of the site as a relative address, so the folder works from any address or from disk. */
function linkBetween(fromPath: string, toPath: string): string {
  return relative(dirname(fromPath), toPath);
}

function dateOf(timestamp: string): string {
  return timestamp.slice(0, 10);
}

function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);

  if (leftNumeric && rightNumeric) {
    return Math.sign(Number(left) - Number(right));
  }

  if (leftNumeric !== rightNumeric) {
    return leftNumeric ? -1 : 1;
  }

  return compareText(left, right);
}

/** SemVer precedence; build metadata is ignored. A release outranks its own pre-releases. */
function compareVersions(left: string, right: string): number {
  const [leftCore = '', leftPre] = (left.split('+')[0] ?? '').split(/-(.*)/s);
  const [rightCore = '', rightPre] = (right.split('+')[0] ?? '').split(/-(.*)/s);
  const leftParts = leftCore.split('.');
  const rightParts = rightCore.split('.');

  for (let position = 0; position < 3; position += 1) {
    const difference = Number(leftParts[position]) - Number(rightParts[position]);

    if (difference !== 0) {
      return Math.sign(difference);
    }
  }

  if (leftPre === undefined || rightPre === undefined) {
    return leftPre === rightPre ? 0 : leftPre === undefined ? 1 : -1;
  }

  const leftIds = leftPre.split('.');
  const rightIds = rightPre.split('.');

  for (let position = 0; position < Math.min(leftIds.length, rightIds.length); position += 1) {
    const difference = compareIdentifiers(leftIds[position] ?? '', rightIds[position] ?? '');

    if (difference !== 0) {
      return difference;
    }
  }

  return Math.sign(leftIds.length - rightIds.length);
}

const versionsNewestFirst = (plugin: IndexPlugin): IndexVersion[] =>
  // Versions that differ only in build metadata compare equal; the text breaks the tie so the order never depends on the input.
  [...plugin.versions].sort((left, right) =>
    compareVersions(right.version, left.version) || compareText(right.version, left.version)
  );

/** The version a reader should look at first: the newest one that is not withdrawn, else the newest at all. */
function shownVersion(plugin: IndexPlugin): IndexVersion | undefined {
  const sorted = versionsNewestFirst(plugin);

  return sorted.find((version) => version.yanked === undefined) ?? sorted[0];
}

function safeHttpUrl(value: string): string | undefined {
  try {
    const url = new URL(value);

    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** A link only for http and https; any other address is shown as plain text. */
function externalLink(address: string): Html {
  const href = safeHttpUrl(address);

  if (href === undefined) {
    return html`${address}`;
  }

  // The text is the address the link goes to, so a look-alike host shows up in its punycode form.
  return html`<a href="${href}" rel="noopener noreferrer">${href}</a>`;
}

/** The commit page for a GitHub source address; any other address, or one with a query or fragment, gets the bare id. */
function commitView(source: string, commit: string): Html {
  const href = safeHttpUrl(source);
  const url = href === undefined ? undefined : new URL(href);
  const match = url?.protocol === 'https:' && url.hostname === 'github.com' && url.search === '' && url.hash === ''
    ? /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.pathname)
    : null;

  if (match === null || match === undefined) {
    return html`<code>${commit}</code>`;
  }

  return html`<a href="https://github.com/${match[1] ?? ''}/${
    match[2] ?? ''
  }/commit/${commit}" rel="noopener noreferrer"><code>${commit.slice(0, 12)}</code></a>`;
}

function capabilitiesOf(version: IndexVersion): string[] {
  const value = version.manifest.capabilities;

  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

const hasBackend = (version: IndexVersion): boolean => {
  const backend = version.manifest.backend;

  return typeof backend === 'object' && backend !== null;
};

function targetsOf(version: IndexVersion, texts: PageTexts): string {
  return TARGET_ORDER
    .filter((target) => version.archives[target] !== undefined)
    .map((target) => target === 'any' ? texts.allDevices : target)
    .join(', ');
}

function labelOf(plugin: IndexPlugin, version: IndexVersion | undefined, language: PageLanguage): string {
  return version?.texts[language].label ?? plugin.name;
}

function descriptionOf(version: IndexVersion | undefined, language: PageLanguage): string | undefined {
  const description = version?.texts[language].description;

  return description === undefined || description === '' ? undefined : description;
}

interface PageContext {
  readonly index: RepositoryIndex;
  readonly language: PageLanguage;
  readonly texts: PageTexts;
  readonly path: string;
}

function linkTo(context: PageContext, target: PageTarget, content: HtmlPart): Html {
  const href = linkBetween(context.path, pagePath(context.language, target));

  return html`<a href="${href}">${content}</a>`;
}

function authorOf(index: RepositoryIndex, id: string): IndexPlugin['author'] | undefined {
  return index.plugins.find((plugin) => plugin.author.id === id)?.author;
}

function pluginCard(context: PageContext, plugin: IndexPlugin, heading: 'h2' | 'h3'): Html {
  const version = shownVersion(plugin);
  const description = descriptionOf(version, context.language);

  return html`<li>
<${heading}>${
    linkTo(context, {kind: 'plugin', name: plugin.name}, labelOf(plugin, version, context.language))
  }</${heading}>
<p class="muted"><code>${plugin.name}</code>${
    version === undefined ? '' : html` · ${context.texts.version} ${version.version}`
  } · ${context.texts.byAuthor} ${linkTo(context, {kind: 'author', id: plugin.author.id}, plugin.author.name)}</p>
${description === undefined ? '' : html`<p>${description}</p>`}
</li>`;
}

function cardList(context: PageContext, plugins: readonly IndexPlugin[], heading: 'h2' | 'h3'): Html {
  if (plugins.length === 0) {
    return html`<p>${context.texts.noPlugins}</p>`;
  }

  return html`<ul class="cards">
${plugins.map((plugin) => pluginCard(context, plugin, heading))}
</ul>`;
}

function listBody(context: PageContext, plugins: readonly IndexPlugin[]): Html {
  return html`<h1>${context.index.repository.name}</h1>
${cardList(context, plugins, 'h2')}`;
}

function authorBody(context: PageContext, author: IndexPlugin['author'], plugins: readonly IndexPlugin[]): Html {
  return html`<h1>${author.name}</h1>
<p class="muted"><code>${author.id}</code></p>
<h2>${context.texts.authorPlugins}</h2>
${cardList(context, plugins, 'h3')}`;
}

/** The notice text adds its own period after the reason, so one period already at the end of the reason is dropped. */
const withoutFinalPeriod = (reason: string): string => reason.endsWith('.') ? reason.slice(0, -1) : reason;

function versionRow(context: PageContext, plugin: IndexPlugin, version: IndexVersion): Html {
  const {texts} = context;
  const notice = version.yanked === undefined
    ? ''
    : html`<div class="yanked"><strong>${
      version.yanked.security ? texts.withdrawnSecurity : texts.withdrawn
    }.</strong> ${version.yanked.reason}</div>`;

  // The withdrawal notice sits in the first cell, so a narrow screen shows it without scrolling the table sideways.
  return html`<tr>
<td class="${
    version.yanked === undefined ? 'version' : 'version withdrawn'
  }"><span class="nowrap">${version.version}</span>${notice}</td>
<td class="nowrap">${dateOf(version.publishedAt)}</td>
<td>${version.mndw}</td>
<td>${targetsOf(version, texts)}</td>
<td>${commitView(plugin.source, version.sourceCommit)}</td>
</tr>`;
}

function pluginBody(context: PageContext, plugin: IndexPlugin): Html {
  const {texts, language} = context;
  const version = shownVersion(plugin);
  const description = descriptionOf(version, language);
  const capabilities = version === undefined ? [] : capabilitiesOf(version);
  const securityWithdrawn = versionsNewestFirst(plugin).filter((item) => item.yanked?.security === true);
  const allWithdrawn = plugin.versions.length > 0 && plugin.versions.every((item) => item.yanked !== undefined);

  return html`<h1>${labelOf(plugin, version, language)}</h1>
<p class="muted"><code>${plugin.name}</code></p>
${description === undefined ? '' : html`<p>${description}</p>`}
${
    securityWithdrawn.map((item) =>
      html`<p class="yanked">${texts.securityNotice(item.version, withoutFinalPeriod(item.yanked?.reason ?? ''))}</p>`
    )
  }
${allWithdrawn ? html`<p class="yanked">${texts.allWithdrawn}</p>` : ''}
<dl>
<dt>${texts.author}</dt><dd>${linkTo(context, {kind: 'author', id: plugin.author.id}, plugin.author.name)}</dd>
<dt>${texts.license}</dt><dd>${plugin.license}</dd>
<dt>${texts.source}</dt><dd>${externalLink(plugin.source)}</dd>
${
    version === undefined ? '' : html`<dt>${texts.latestVersion}</dt><dd>${version.version}</dd>
<dt>${texts.worksWith}</dt><dd>${version.mndw}</dd>
<dt>${texts.devices}</dt><dd>${targetsOf(version, texts)}</dd>
<dt>${texts.backend}</dt><dd>${hasBackend(version) ? texts.yes : texts.no}</dd>`
  }
</dl>
${
    capabilities.length === 0 ? '' : html`<h2>${texts.capabilities}</h2>
<ul class="plain">
${capabilities.map((capability) => html`<li><code>${capability}</code></li>`)}
</ul>`
  }
<h2>${texts.versions}</h2>
<div class="table-wrap">
<table>
<thead><tr><th>${texts.version}</th><th>${texts.published}</th><th>${texts.worksWith}</th><th>${texts.devices}</th><th>${texts.commit}</th></tr></thead>
<tbody>
${versionsNewestFirst(plugin).map((item) => versionRow(context, plugin, item))}
</tbody>
</table>
</div>
<p class="muted">${texts.install}</p>`;
}

function languageSwitch(context: PageContext, target: PageTarget): Html {
  const items = LANGUAGES.map((language) => {
    const name = TEXTS[language].languageName;

    if (language === context.language) {
      return html`<span aria-current="page">${name}</span>`;
    }

    const href = linkBetween(context.path, pagePath(language, target));

    return html`<a href="${href}" hreflang="${language}" lang="${language}">${name}</a>`;
  });

  return html`<nav aria-label="${context.texts.languageSwitch}">${items}</nav>`;
}

function pageDocument(context: PageContext, target: PageTarget, title: string, body: Html): string {
  const {index, texts} = context;
  const generated = dateOf(index.generatedAt);
  const expires = dateOf(index.expiresAt);
  const listHref = linkBetween(context.path, pagePath(context.language, {kind: 'list'}));

  const page = html`<!doctype html>
<html lang="${context.language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'sha256-${STYLE_HASH}'; base-uri 'none'; form-action 'none'">
<title>${title}</title>
<style>${new Html(PAGES_STYLE)}</style>
</head>
<body>
<header>
<a class="brand" href="${listHref}">${index.repository.name}</a>
${languageSwitch(context, target)}
</header>
<main>
${body}
</main>
<footer>
<p>${texts.catalogLine(index.serial, generated, expires)}</p>
</footer>
</body>
</html>
`;

  return page.value;
}

/**
 * Builds the public pages for a repository index: a plugin list, a page per plugin and a page per author, in English
 * at the site root and in Russian under `ru/`. The result maps a path inside the site folder to the page's HTML. The
 * pages are plain HTML with an inline style sheet, no scripts and nothing loaded from outside, and the same index
 * always gives the same bytes.
 */
export function renderRepositoryPages(index: RepositoryIndex): Record<string, string> {
  const plugins = [...index.plugins].sort((left, right) => compareText(left.name, right.name));
  const authorIds = [...new Set(plugins.map((plugin) => plugin.author.id))].sort(compareText);
  const pages: Record<string, string> = {};

  plugins.forEach((plugin) => assertPathSegment(plugin.name, 'plugin name'));
  authorIds.forEach((id) => assertPathSegment(id, 'author id'));

  for (const language of LANGUAGES) {
    const texts = TEXTS[language];
    const make = (target: PageTarget): PageContext => ({index, language, texts, path: pagePath(language, target)});

    const listTarget: PageTarget = {kind: 'list'};
    const listContext = make(listTarget);

    pages[listContext.path] = pageDocument(
      listContext,
      listTarget,
      index.repository.name,
      listBody(listContext, plugins),
    );

    for (const plugin of plugins) {
      const target: PageTarget = {kind: 'plugin', name: plugin.name};
      const context = make(target);
      const label = labelOf(plugin, shownVersion(plugin), language);

      pages[context.path] = pageDocument(
        context,
        target,
        `${label} — ${index.repository.name}`,
        pluginBody(context, plugin),
      );
    }

    for (const id of authorIds) {
      const author = authorOf(index, id);
      const target: PageTarget = {kind: 'author', id};
      const context = make(target);

      if (author === undefined) {
        continue;
      }

      pages[context.path] = pageDocument(
        context,
        target,
        `${author.name} — ${index.repository.name}`,
        authorBody(context, author, plugins.filter((plugin) => plugin.author.id === id)),
      );
    }
  }

  return Object.fromEntries(Object.entries(pages).sort(([left], [right]) => compareText(left, right)));
}
