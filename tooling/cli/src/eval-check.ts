import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {isAbsolute, join, relative, resolve, sep} from 'node:path';
import type {Metafile} from 'esbuild';

const REMOTE_ADDRESS = /^https?:\/\//;
export const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|svelte|vue)$/;

// A `.` before `eval` is a method call on some object, not the global; bare `Function(...)` is not matched, so
// lodash's `Function('return this')()` stays quiet. `(0, eval)()` and global-object `eval` calls are the global
// function too.
const CODE_FROM_STRING =
  /(?<![\w$.])eval\s*\(|(?<![\w$.])(?:window|globalThis)\.eval\s*\(|\(\s*0\s*,\s*eval\s*\)\s*\(|\bnew\s+Function\s*\(/;

interface InputOrigin {
  /** The npm package a file belongs to, or the plugin-relative path for the plugin's own file. */
  readonly owner: string;
  /** What to call the file in a message. */
  readonly label: string;
}

function packageOf(path: string): {name: string; subpath: string} | undefined {
  const marker = `node_modules${sep}`;
  const index = path.lastIndexOf(marker);

  if (index === -1) {
    return undefined;
  }

  const parts = path.slice(index + marker.length).split(sep);
  const nameLength = parts[0]?.startsWith('@') ? 2 : 1;

  return {name: parts.slice(0, nameLength).join('/'), subpath: parts.slice(nameLength).join('/')};
}

export function describeInput(pluginDir: string, path: string): InputOrigin {
  const owningPackage = packageOf(path);

  if (owningPackage !== undefined) {
    return {
      owner: owningPackage.name,
      label: `${owningPackage.name}/${owningPackage.subpath}`,
    };
  }

  const inside = relative(pluginDir, path)
    .split(sep)
    .join('/');

  return {owner: inside, label: inside};
}

/** Maps an Angular compiler output back to the plugin source file it was compiled from. */
export function fromAngularCache(pluginDir: string, cacheDir: string, path: string): string | undefined {
  const inside = relative(cacheDir, path);

  if (inside === '' || inside.startsWith('..') || isAbsolute(inside) || !inside.endsWith('.js')) {
    return undefined;
  }

  const source = join(pluginDir, 'src', inside.replace(/\.js$/, '.ts'));

  return existsSync(source) ? source : undefined;
}

/** The input files esbuild kept code from; a bundled file that tree shaking dropped is not in the plugin. */
export function usedInputs(metafile: Metafile): Set<string> {
  const used = new Set<string>();

  for (const output of Object.values(metafile.outputs)) {
    for (const [input, {bytesInOutput}] of Object.entries(output.inputs)) {
      if (bytesInOutput > 0) {
        used.add(input);
      }
    }
  }

  return used;
}

function withoutCommentLines(source: string): string {
  return source
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join('\n');
}

/**
 * Warnings for code the browser's content security policy blocks: imports from other sites and code built from
 * a string. The input files come from esbuild's metafile, not the bundled output, so each warning can name the
 * package the code came from. `angularCacheDir` maps Angular compiler output back to the plugin's source.
 */
export function findScriptBlockingWarnings(
  metafile: Metafile,
  pluginDir: string,
  angularCacheDir?: string,
): string[] {
  const resolvedPluginDir = realpathSync(resolve(pluginDir));
  const resolvedCacheDir = angularCacheDir === undefined ? undefined : realpathSync(resolve(angularCacheDir));
  const warnings = new Set<string>();
  const evalOwners = new Set<string>();

  for (const input of usedInputs(metafile)) {
    const inputPath = resolve(process.cwd(), input);

    if (!SOURCE_FILE.test(inputPath) || !existsSync(inputPath)) {
      continue;
    }

    const realPath = realpathSync(inputPath);
    const sourcePath = resolvedCacheDir === undefined
      ? realPath
      : fromAngularCache(resolvedPluginDir, resolvedCacheDir, realPath) ?? realPath;
    const origin = describeInput(resolvedPluginDir, sourcePath);

    for (const imported of metafile.inputs[input]?.imports ?? []) {
      if (REMOTE_ADDRESS.test(imported.path)) {
        warnings.add(
          `${origin.label} imports ${imported.path}: mndw blocks scripts from other sites. `
            + 'Install the package and bundle it.',
        );
      }
    }

    if (!evalOwners.has(origin.owner) && CODE_FROM_STRING.test(withoutCommentLines(readFileSync(sourcePath, 'utf8')))) {
      evalOwners.add(origin.owner);
      warnings.add(
        `${origin.owner} uses eval or new Function: mndw blocks it in the browser. `
          + 'If the plugin runs this code, it will fail.',
      );
    }
  }

  return [...warnings].sort();
}
