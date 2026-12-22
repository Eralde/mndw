import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {CliError, errorMessage} from '../errors.js';

export interface SitePluginConfig {
  readonly author: {readonly id: string; readonly name: string};
  readonly source: string;
  readonly license: string;
}

export interface SiteConfig {
  readonly name: string;
  readonly homepage: string;
  readonly keepPerLevel: number;
  readonly plugins: Readonly<Record<string, SitePluginConfig>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanUrl(value: unknown, subject: string, httpsOnly = false): string {
  if (typeof value !== 'string') {
    throw new CliError(`mndw-repo.json: ${subject} must be a URL`);
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new CliError(`mndw-repo.json: ${subject} must be a URL`);
  }

  if (
    (url.protocol !== 'https:' && (httpsOnly || url.protocol !== 'http:'))
    || url.username !== ''
    || url.password !== ''
    || url.search !== ''
    || url.hash !== ''
  ) {
    throw new CliError(`mndw-repo.json: ${subject} must be a clean ${httpsOnly ? 'https' : 'http or https'} URL`);
  }

  return url.href;
}

function parsePlugin(value: unknown, name: string): SitePluginConfig {
  if (!isRecord(value) || !isRecord(value.author)) {
    throw new CliError(`mndw-repo.json: plugin ${JSON.stringify(name)} must define author, source, and license`);
  }

  const author = value.author;

  if (
    typeof author.id !== 'string'
    || !/^[a-z0-9][a-z0-9-]*$/.test(author.id)
    || typeof author.name !== 'string'
    || author.name.trim() === ''
  ) {
    throw new CliError(`mndw-repo.json: plugin ${JSON.stringify(name)} has an invalid author`);
  }

  if (typeof value.license !== 'string' || value.license.trim() === '') {
    throw new CliError(`mndw-repo.json: plugin ${JSON.stringify(name)} has an invalid license`);
  }

  return {
    author: {id: author.id, name: author.name},
    source: cleanUrl(value.source, `plugin ${JSON.stringify(name)} source`, true),
    license: value.license,
  };
}

export function parseSiteConfig(value: unknown): SiteConfig {
  if (!isRecord(value)) {
    throw new CliError('mndw-repo.json must contain a JSON object');
  }

  if (typeof value.name !== 'string' || value.name.trim() === '') {
    throw new CliError('mndw-repo.json: name must not be empty');
  }

  const homepage = cleanUrl(value.homepage, 'homepage');
  const keepPerLevel = value.keepPerLevel ?? 1;

  if (!Number.isSafeInteger(keepPerLevel) || (keepPerLevel as number) < 1) {
    throw new CliError('mndw-repo.json: keepPerLevel must be a positive integer');
  }

  if (!isRecord(value.plugins)) {
    throw new CliError('mndw-repo.json: plugins must be an object keyed by plugin name');
  }

  const plugins: Record<string, SitePluginConfig> = {};

  for (const [name, plugin] of Object.entries(value.plugins)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
      throw new CliError(`mndw-repo.json: invalid plugin name ${JSON.stringify(name)}`);
    }

    plugins[name] = parsePlugin(plugin, name);
  }

  return {name: value.name, homepage, keepPerLevel: keepPerLevel as number, plugins};
}

export function readSiteConfig(siteRoot: string): SiteConfig {
  let text: string;

  try {
    text = readFileSync(join(siteRoot, 'mndw-repo.json'), 'utf8');
  } catch {
    throw new CliError('Could not read mndw-repo.json from the site folder');
  }

  let value: unknown;

  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw new CliError(`mndw-repo.json is not valid JSON: ${errorMessage(error)}`);
  }

  return parseSiteConfig(value);
}
