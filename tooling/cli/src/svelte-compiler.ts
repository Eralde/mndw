import {createHash} from 'node:crypto';
import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, posix} from 'node:path';
import type * as SvelteCompiler from 'svelte/compiler';
import {
  type OnLoadArgs,
  type OnLoadResult,
  type OnResolveArgs,
  type PartialMessage,
  type Plugin,
  type ResolveResult,
  transform,
} from 'esbuild';
import {mndwSvelteWarningFilter} from '@mndw/sdk/svelte';

import {cliNodePaths, packNodePaths} from './cli-node-paths.js';
import {cliPackageRoot} from './cli-package-root.js';
import {CliError} from './errors.js';

/**
 * The oldest Svelte whose compiler `mndw pack` accepts: the oldest `@mndw/ui-svelte` accepts as a peer (the test next
 * to this file keeps the two equal). Svelte 6 is not known yet.
 */
export const OLDEST_SUPPORTED_SVELTE = '5.29.0';

const NEXT_UNSUPPORTED_MAJOR = 6;

/** A Svelte package and its compiler: the pair a component is compiled with, taken from one folder. */
export interface SvelteToolchain {
  readonly version: string;
  /** Real path of the Svelte package folder. */
  readonly dir: string;
  readonly compiler: typeof SvelteCompiler;
}

const toolchains = new Map<string, SvelteToolchain>();

function parseVersion(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] =
    version.split(/[-+]/)[0]?.split('.').map((part) => Number.parseInt(part, 10))
      ?? [];

  return [major, minor, patch];
}

function isSupported(version: string): boolean {
  const [major, minor, patch] = parseVersion(version);
  const [oldestMajor = 0, oldestMinor = 0, oldestPatch = 0] = parseVersion(OLDEST_SUPPORTED_SVELTE);

  if (major !== oldestMajor || major >= NEXT_UNSUPPORTED_MAJOR) {
    return false;
  }

  return minor !== oldestMinor ? minor > oldestMinor : patch >= oldestPatch;
}

function readVersion(dir: string): string {
  const manifest: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

  return typeof manifest === 'object' && manifest !== null && 'version' in manifest
      && typeof manifest.version === 'string'
    ? manifest.version
    : '0.0.0';
}

/** The folder of the first `name` package that a bundler would import from `fromDir`, then from the CLI. */
function findPackageDir(name: string, fromDir: string, pluginDir: string): string | undefined {
  // esbuild looks from the real folder of a plugin that is given through a link.
  for (const modules of new Set([...cliNodePaths(realpathSync(fromDir)), ...packNodePaths(realpathSync(pluginDir))])) {
    if (existsSync(join(modules, name, 'package.json'))) {
      return realpathSync(join(modules, name));
    }
  }

  return undefined;
}

/**
 * The Svelte package a bundler imports from `fromDir`: the `node_modules` chain from that folder upward first, then
 * the plugin's, then the CLI's. The packer calls it with the plugin's folder only; the bundle holds that one Svelte.
 */
export function findSvelteDir(fromDir: string, pluginDir: string): string {
  const found = findPackageDir('svelte', fromDir, pluginDir);

  if (found === undefined) {
    throw new CliError(`Cannot find the "svelte" package from ${fromDir}: add "svelte" to the plugin's package.json.`);
  }

  return found;
}

function cliSvelteVersion(): string {
  const dir = findPackageDir('svelte', cliPackageRoot(), cliPackageRoot());

  return dir === undefined ? 'none' : readVersion(dir);
}

/**
 * Loads the compiler that sits in the same package as the runtime that goes into the bundle. A compiler of one version
 * writes code for the runtime of the same version only: the 5.56 compiler's output fails to start on the 5.61
 * runtime, and the other way round.
 */
export function loadSvelteToolchain(svelteDir: string): SvelteToolchain {
  const cached = toolchains.get(svelteDir);

  if (cached !== undefined) {
    return cached;
  }

  const version = readVersion(svelteDir);

  if (!isSupported(version)) {
    const brings = cliSvelteVersion();

    throw new CliError(
      `Svelte ${version} (${svelteDir}) is outside the range this mndw CLI compiles (>=${OLDEST_SUPPORTED_SVELTE} `
        + `<${NEXT_UNSUPPORTED_MAJOR}; the CLI brings ${brings}): set "svelte" in the plugin's package.json to `
        + `^${brings} and install again.`,
    );
  }

  const compiler = createRequire(join(svelteDir, 'package.json'))('svelte/compiler') as typeof SvelteCompiler;
  const toolchain: SvelteToolchain = {version, dir: svelteDir, compiler};

  toolchains.set(svelteDir, toolchain);

  return toolchain;
}

/** Fails with one plain sentence when the plugin's own Svelte cannot be compiled by this CLI. */
export function checkPluginSvelte(pluginDir: string): SvelteToolchain {
  return loadSvelteToolchain(findSvelteDir(pluginDir, pluginDir));
}

function readPackageName(manifestPath: string): string | undefined {
  if (!existsSync(manifestPath)) {
    return undefined;
  }

  const manifest: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));

  return typeof manifest === 'object' && manifest !== null && 'name' in manifest && typeof manifest.name === 'string'
    ? manifest.name
    : undefined;
}

/**
 * Where a file sits for the class name of its scoped styles: the path inside the plugin, or from the last
 * `node_modules/` on for a library (a pnpm and an npm install then agree), or, for a package linked from outside the
 * plugin, the package's name with the path inside it. Forward slashes on every system. Never the folder of the
 * plugin, of the command or of the machine.
 */
export function svelteScopePath(file: string, pluginDir: string): string {
  const slashed = file.replaceAll('\\', '/');
  const inside = posix.relative(pluginDir.replaceAll('\\', '/'), slashed);
  const outside = inside.startsWith('../') || posix.isAbsolute(inside);
  const segments = (outside ? slashed : inside).split('/');
  const modules = segments.lastIndexOf('node_modules');

  if (modules >= 0 && modules < segments.length - 1) {
    return segments.slice(modules + 1).join('/');
  }

  if (!outside) {
    return inside;
  }

  for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
    const name = readPackageName(join(dir, 'package.json'));

    if (name !== undefined) {
      return `${name}/${posix.relative(dir.replaceAll('\\', '/'), slashed)}`;
    }
  }

  return inside;
}

/**
 * The class Svelte puts on the elements of a component and in its selectors. All plugins share one page, so it depends
 * on the plugin and on the file inside it. The names Svelte makes by itself, the dashboard's among them, have at most
 * seven characters after `svelte-`; this one has ten, so it can never be equal to one of them.
 */
export function svelteScopeClass(pluginName: string, scopePath: string): string {
  const digest = createHash('sha256')
    .update(`${pluginName}\0${scopePath}`)
    .digest('hex');

  return `svelte-${digest.slice(0, 10)}`;
}

const COMPONENT_FILTER = /\.svelte$/;
const MODULE_FILTER = /\.svelte\.[jt]s$/;
const SOURCE_FILTER = /\.svelte(?:\.[jt]s)?$/;
const FAKE_CSS_FILTER = /\.esbuild-svelte-fake-css$/;
const PLUGIN_NAME = 'mndw-svelte';

interface SvelteMessage {
  readonly message: string;
  readonly start?: {readonly line: number; readonly column: number};
  readonly end?: {readonly line: number; readonly column: number};
}

function convertMessage(message: SvelteMessage, file: string, source: string): PartialMessage {
  const {start, end} = message;

  if (start === undefined || end === undefined) {
    return {text: message.message};
  }

  const lineText = source.split(/\r\n|\r|\n/g)[start.line - 1] ?? '';
  const lineEnd = start.line === end.line ? end.column : lineText.length;

  return {
    text: message.message,
    location: {file, line: start.line, column: start.column, length: lineEnd - start.column, lineText},
  };
}

// eslint-disable-next-line spaced-comment -- a legal comment: esbuild keeps `/*!` in the CLI bundle
/*!
 * The loader below follows `esbuild-svelte` (https://github.com/EMH333/esbuild-svelte): the file filters, the
 * fake-CSS module for `css: 'external'`, and the conversion of Svelte messages into esbuild messages.
 * MIT License, Copyright (c) 2020 Ethan Hampton.
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
 * documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
 * rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright
 * notice and this permission notice shall be included in all copies or substantial portions of the Software.
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
 * WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS
 * OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
 * OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

/**
 * Compiles `.svelte` components and `.svelte.js`/`.svelte.ts` modules, and hands the component CSS to esbuild as a
 * separate file. The bundle holds one Svelte, the plugin's (or the CLI's when the plugin has none), so every `svelte`
 * import, also from a library that has a Svelte of its own, resolves from the plugin's folder, and every file is
 * compiled with the compiler of that same package. `esbuild-svelte` cannot do this: it imports one compiler, the CLI's,
 * whatever runtime the bundle ends up with.
 */
export function svelteEsbuildPlugin(pluginDir: string, pluginName: string): Plugin {
  return {
    name: PLUGIN_NAME,
    setup(build) {
      const toolchain = checkPluginSvelte(pluginDir);
      const cssByPath = new Map<string, string>();
      // esbuild hands out real paths of files.
      const realPluginDir = realpathSync(pluginDir);
      const compileSource = async (args: OnLoadArgs): Promise<OnLoadResult> => {
        const original = readFileSync(args.path, 'utf8');
        const filename = svelteScopePath(args.path, realPluginDir);
        const cssHash = (): string => svelteScopeClass(pluginName, filename);

        try {
          if (MODULE_FILTER.test(args.path)) {
            const source = args.path.endsWith('.ts')
              ? (await transform(original, {loader: 'ts'})).code
              : original;

            return {contents: toolchain.compiler.compileModule(source, {filename}).js.code};
          }

          const {js, css, warnings} = toolchain.compiler.compile(
            original,
            {filename, cssHash, css: 'external', warningFilter: mndwSvelteWarningFilter},
          );
          let contents = js.code;

          if (css !== null && css.code.length > 0) {
            const cssPath = args.path.replace(COMPONENT_FILTER, '.esbuild-svelte-fake-css').replaceAll('\\', '/');

            cssByPath.set(cssPath, css.code);

            contents += `\nimport "${cssPath}";`;
          }

          return {
            contents,
            warnings: warnings.map((warning) => ({
              ...convertMessage(warning, args.path, original),
              pluginName: PLUGIN_NAME,
            })),
          };
        } catch (error) {
          return {errors: [convertMessage(error as SvelteMessage, args.path, original)]};
        }
      };

      const loadCss = ({path}: OnLoadArgs): OnLoadResult | null => {
        const css = cssByPath.get(path);

        return css === undefined ? null : {contents: css, loader: 'css', resolveDir: dirname(path)};
      };
      // A library may carry a Svelte of its own; two runtimes in one bundle start no page.
      const resolveSvelte = ({path, kind, pluginData}: OnResolveArgs): Promise<ResolveResult> | undefined => {
        return pluginData === PLUGIN_NAME
          ? undefined
          : build.resolve(path, {kind, resolveDir: pluginDir, pluginData: PLUGIN_NAME});
      };

      build.onResolve({filter: /^svelte(?:\/|$)/}, resolveSvelte);
      build.onLoad({filter: SOURCE_FILTER}, compileSource);
      build.onResolve({filter: FAKE_CSS_FILTER}, ({path}) => ({path, namespace: 'fakecss'}));
      build.onLoad({filter: FAKE_CSS_FILTER, namespace: 'fakecss'}, loadCss);
    },
  };
}
