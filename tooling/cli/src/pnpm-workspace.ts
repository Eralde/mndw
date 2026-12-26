import {existsSync, readFileSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';

export const PNPM_WORKSPACE_FILE = 'pnpm-workspace.yaml';

/**
 * Dependencies of `@mndw/cli` whose install scripts must be approved: `esbuild` directly and through Vite, and
 * `@parcel/watcher` through Sass. Every template depends on the CLI, so every scaffold needs the same two.
 */
export const PNPM_ALLOWED_BUILDS = ['@parcel/watcher', 'esbuild'] as const;

/**
 * The file `mndw create` writes into a new plugin for pnpm 11 and later, which fail an install whose
 * dependencies have unapproved install scripts. pnpm 11+ reads `allowBuilds`; pnpm 10 reads
 * `onlyBuiltDependencies`; pnpm 9 and 10.0 reject the file without `packages`, which also keeps the plugin its
 * own workspace under a parent folder that has a `pnpm-workspace.yaml`.
 */
export const PNPM_PLUGIN_WORKSPACE_YAML = [
  '# Written by mndw create: approves the install scripts of the build tools @mndw/cli uses.',
  'packages:',
  '  - "."',
  'allowBuilds:',
  ...PNPM_ALLOWED_BUILDS.map((name) => `  ${JSON.stringify(name)}: true`),
  'onlyBuiltDependencies:',
  ...PNPM_ALLOWED_BUILDS.map((name) => `  - ${JSON.stringify(name)}`),
  '',
].join('\n');

/** True for pnpm 11 and later, whose `strictDepBuilds` default fails an install over unapproved install scripts. */
export function pnpmRequiresBuildApproval(version: string): boolean {
  const major = Number.parseInt(version.split('.')[0] ?? '', 10);

  return Number.isInteger(major) && major >= 11;
}

/** The pnpm version from `npm_config_user_agent` (`pnpm/12.23.0 npm/? node/…`), or undefined for another agent. */
export function pnpmVersionFromUserAgent(userAgent: string | undefined): string | undefined {
  const match = /^pnpm\/(\d+\.\d+\.\d+\S*)/.exec(userAgent?.trim() ?? '');

  return match?.[1];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  const quoted = /^(["'])(.*)\1$/.exec(trimmed);

  return quoted?.[2] ?? trimmed;
}

function withoutComment(value: string): string {
  return value.replace(/\s+#.*$/, '').trim();
}

/** Splits a flow list's inside at the commas that separate items, not those inside quotes or `{a,b}` braces. */
function splitFlowItems(inside: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote = '';
  let braces = 0;

  for (const char of inside) {
    if (quote !== '') {
      quote = char === quote ? '' : quote;
    } else if (char === '"' || char === '\'') {
      quote = char;
    } else if (char === '{') {
      braces++;
    } else if (char === '}') {
      braces--;
    } else if (char === ',' && braces === 0) {
      items.push(current);

      current = '';
      continue;
    }

    current += char;
  }

  items.push(current);

  return items;
}

const PACKAGES_KEY = /^(["']?)packages\1\s*:/;

/**
 * The `packages` globs of a `pnpm-workspace.yaml`: a block list or a one-line flow list. An empty array when the key
 * is absent (pnpm then treats only the workspace root as a project); undefined for a form this reader does not
 * know, so the caller can fall back to the safe answer.
 */
export function workspacePackagePatterns(yaml: string): readonly string[] | undefined {
  const lines = yaml.replace(/^\uFEFF/, '').split(/\r?\n/);
  const start = lines.findIndex((line) => PACKAGES_KEY.test(line));

  if (start === -1) {
    return [];
  }

  const inline = withoutComment((lines[start] ?? '').replace(PACKAGES_KEY, ''));

  if (inline !== '') {
    const flow = /^\[(.*)\]$/.exec(inline);
    const items = splitFlowItems(flow?.[1] ?? '');

    return flow === null ? undefined : items.map(unquote).filter((item) => item !== '');
  }

  const patterns: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) {
      continue;
    }

    const item = /^\s*-\s+(.*)$/.exec(line);

    if (item !== null) {
      patterns.push(unquote(withoutComment(item[1] ?? '')));
    } else if (/^\s/.test(line)) {
      // An indented line that is not an item, such as a flow list on the next line: a form this reader skips.
      return undefined;
    } else {
      break;
    }
  }

  return patterns;
}

/**
 * Character classes and extglobs (`[…]`, `@(…)`, `!(…)`) are not converted; a list that uses them is read as
 * unknown, so the folder counts as a member rather than being split off a workspace that may list it.
 */
function hasUnsupportedGlob(pattern: string): boolean {
  return /[[(]/.test(pattern);
}

/** Converts a workspace glob (`*`, `**`, `?`, `{a,b}`) to an anchored expression over POSIX paths. */
function globToRegExp(pattern: string): RegExp {
  let source = '';
  let braces = 0;

  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index);

    if (char === '*' && pattern.charAt(index + 1) === '*') {
      index++;

      if (pattern.charAt(index + 1) === '/') {
        index++;
        source += '(?:.*/)?';
      } else if (index === pattern.length - 1 && source.endsWith('/')) {
        // pnpm lists `plugins` itself under `plugins/**`.
        source = `${source.slice(0, -1)}(?:/.*)?`;
      } else {
        source += '.*';
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '{') {
      braces++;
      source += '(?:';
    } else if (char === '}' && braces > 0) {
      braces--;
      source += ')';
    } else if (char === ',' && braces > 0) {
      source += '|';
    } else {
      source += char.replace(/[.+^$(){}|[\]\\]/g, '\\$&');
    }
  }

  return new RegExp(`^${source}$`);
}

function normalizePattern(pattern: string): string {
  const normalized = pattern.replace(/^\.\//, '').replace(/\/+$/, '');

  return normalized === '.' ? '' : normalized;
}

function matchesPatterns(path: string, patterns: readonly string[]): boolean {
  const positive = patterns.filter((pattern) => !pattern.startsWith('!'));
  const negative = patterns.filter((pattern) => pattern.startsWith('!')).map((pattern) => pattern.slice(1));
  const matches = (pattern: string): boolean => globToRegExp(normalizePattern(pattern)).test(path);

  return positive.some(matches) && !negative.some(matches);
}

/**
 * The root of the existing pnpm workspace that `dir` is a project of, or undefined: the nearest
 * `pnpm-workspace.yaml` above `dir` must list it in `packages`. pnpm installs such a folder as part of that
 * workspace, under the root file's build approvals. A folder below a workspace file that does not list it installs
 * as a project of its own and gets none of the root's approvals. A workspace file or `packages` list this reader
 * cannot use counts as listing the folder, which leaves that workspace untouched.
 */
export function pnpmWorkspaceRoot(dir: string): string | undefined {
  let current = resolve(dir);

  while (true) {
    const file = join(current, PNPM_WORKSPACE_FILE);

    if (existsSync(file)) {
      try {
        const patterns = workspacePackagePatterns(readFileSync(file, 'utf8'));
        const segments = relative(current, resolve(dir)).split(sep);
        const listed = patterns === undefined
          || patterns.some(hasUnsupportedGlob)
          || matchesPatterns(segments.join('/'), patterns);

        return listed ? current : undefined;
      } catch {
        // An unreadable file, or a glob that builds no valid expression (unbalanced braces), counts as listed.
        return current;
      }
    }

    const parent = dirname(current);

    if (parent === current) {
      return undefined;
    }

    current = parent;
  }
}
