import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

import {type Zippable, zipSync} from 'fflate';
import {type PluginManifest} from '@mndw/sdk-internal';

import {type BackendSpawn, buildBackend} from './backend-build.js';
import {CliError} from './errors.js';
import {type ProductTarget, ZIP_TARGET_CHOICES} from './go-target.js';
import {readManifest} from './manifest.js';
import {type PackOptions, type PackResult, packPlugin} from './pack.js';
import {resolvePluginDir} from './paths.js';
import {readPluginPackage} from './plugin-package.js';

export interface ZipOptions extends PackOptions {
  /** Archive destination. Defaults to `<plugin-dir>/<plugin-name>.zip`. */
  readonly output?: string;
}

export interface ZipResult {
  readonly outputPath: string;
  readonly pack: PackResult;
}

/** Returns backend command paths whose archive entries must be executable. */
export function backendCommandPaths(manifest: PluginManifest): ReadonlySet<string> {
  const backend = manifest.backend;

  if (backend === undefined) {
    return new Set();
  }

  const commands = backend.kind === 'exec' ? backend.routes.map((route) => route.command) : [backend.command];

  if (backend.removeCommand !== undefined) {
    commands.push(backend.removeCommand);
  }

  return new Set(commands);
}

function collectFiles(dir: string): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};

  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, {withFileTypes: true})) {
      // Skip hidden files and dirs; this also covers `.DS_Store`.
      if (entry.name.startsWith('.')) {
        continue;
      }

      const absolute = join(current, entry.name);
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;

      if (entry.isDirectory()) {
        walk(absolute, relative);
      } else if (entry.isFile()) {
        files[relative] = readFileSync(absolute);
      }
    }
  };

  walk(dir, '');

  return files;
}

/**
 * Builds a ZIP of a directory's contents (root-relative paths), skipping hidden files. Entries are
 * sorted and use a fixed timestamp from local date fields, so the same folder gives byte-identical
 * archives in any time zone.
 */
export function zipDirectory(dir: string, executables: ReadonlySet<string> = new Set()): Uint8Array {
  const files: Zippable = {};
  const entries = Object.entries(collectFiles(dir)).sort(([left], [right]) => {
    return left < right ? -1 : left > right ? 1 : 0;
  });

  for (const [path, contents] of entries) {
    const perm = executables.has(path) ? 0o755 : 0o644;

    files[path] = [
      contents,
      {mtime: new Date(1980, 0, 1), os: 3, attrs: (0o100000 + perm) * 0x10000},
    ];
  }

  return zipSync(files, {level: 9});
}

/**
 * Packs a plugin, then writes an uploadable ZIP whose root is the packed output — the daemon finds
 * `manifest.json` at the archive root, not inside a `dist/` wrapper. Hidden files (including
 * `.DS_Store`) are excluded.
 */
export async function zipPlugin(pluginDir: string, options: ZipOptions = {}): Promise<ZipResult> {
  const {output, ...packOptions} = options;
  const pack = await packPlugin(pluginDir, packOptions);
  const archive = zipDirectory(pack.outDir, backendCommandPaths(pack.manifest));

  const outputPath = output === undefined
    ? join(resolvePluginDir(pluginDir), `${pack.manifest.name}.zip`)
    : resolve(process.cwd(), output);

  mkdirSync(dirname(outputPath), {recursive: true});
  writeFileSync(outputPath, archive);

  return {outputPath, pack};
}

export interface ZipTargetsOptions extends ZipOptions {
  /** Parsed --target; undefined when the flag was not given. */
  readonly targets?: readonly ProductTarget[];
  /** Test seam forwarded to buildBackend. */
  readonly backendSpawn?: BackendSpawn;
}

export interface ZipTargetsResult {
  readonly archives: readonly ZipResult[];
  /** True when targets were given but the plugin has no backend build script. */
  readonly targetIgnored: boolean;
}

interface PendingArchive {
  readonly outputPath: string;
  readonly pack: PackResult;
  readonly archive: Uint8Array;
}

/**
 * Zips a plugin for the router. A plugin with a backend build script is cross-built once per target
 * and written as `<plugin>-<target>.zip`; without `--target` it is refused, because packing it would
 * ship a binary built for the dev machine. Other plugins zip exactly as `zipPlugin` does.
 */
export async function zipPluginTargets(
  pluginDir: string,
  options: ZipTargetsOptions = {},
): Promise<ZipTargetsResult> {
  const {targets, backendSpawn, output, ...packOptions} = options;
  const name = readManifest(pluginDir).manifest.name;
  const resolvedDir = resolvePluginDir(pluginDir);
  const buildScript = readPluginPackage(resolvedDir)?.mndw?.backendBuildScript;
  const needsTarget = typeof buildScript === 'string' && buildScript.length > 0;

  if (!needsTarget) {
    return {archives: [await zipPlugin(pluginDir, {...packOptions, output})], targetIgnored: targets !== undefined};
  }

  if (targets === undefined) {
    throw new CliError(
      `${name} builds a backend binary: pass --target ${ZIP_TARGET_CHOICES.join('|')} so it is built for the router, `
        + `for example: mndw zip ${pluginDir} --target ${ZIP_TARGET_CHOICES[0]}`,
    );
  }

  if (targets.length > 1 && output !== undefined) {
    throw new CliError('--output cannot be combined with --target all');
  }

  const pending: PendingArchive[] = [];

  for (const target of targets) {
    const backendOut = mkdtempSync(join(tmpdir(), 'mndw-zip-backend-'));

    try {
      const backend = buildBackend({
        pluginDir: resolvedDir,
        plugin: name,
        target,
        outDir: backendOut,
        spawn: backendSpawn,
      });

      if (backend === null) {
        throw new CliError(`${name} has no backend build script`);
      }

      const pack = await packPlugin(
        pluginDir,
        {
          ...packOptions,
          backendOverride: {
            target,
            sourceRoot: backendOut,
            files: backend.binaries.map((binary) => {
              return {source: join(backendOut, binary.source), destination: binary.destination, mode: 0o755};
            }),
          },
        },
      );

      pending.push({
        outputPath: output === undefined ? join(resolvedDir, `${name}-${target}.zip`) : resolve(process.cwd(), output),
        pack,
        archive: zipDirectory(pack.outDir, backendCommandPaths(pack.manifest)),
      });
    } finally {
      rmSync(backendOut, {recursive: true, force: true});
    }
  }

  // Write only after every target built, so `all` never leaves a partial set behind.
  for (const {outputPath, archive} of pending) {
    mkdirSync(dirname(outputPath), {recursive: true});
    writeFileSync(outputPath, archive);
  }

  return {archives: pending.map(({outputPath, pack}) => ({outputPath, pack})), targetIgnored: false};
}
