import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';

import {type PackedPluginArtifact, parsePackedPluginArtifact} from '@mndw/cli/packed-plugin-artifact';
import {type BackendBuildResult, buildBackend} from '../tooling/cli/src/backend-build.js';
import {packPlugin} from '../tooling/cli/src/pack.js';
import {readPluginPackage} from '../tooling/cli/src/plugin-package.js';
import {promoteDirectory} from '../tooling/cli/src/promote-directory.js';
import {type NimToolchainResult, checkNimToolchain} from '../tooling/cli/src/nim-backend-build.js';
import {
  type ZigToolchainResult,
  checkZigToolchain as defaultCheckZigToolchain,
} from '../tooling/cli/src/zig-toolchain.js';
import {zipDirectory} from '../tooling/cli/src/zip.js';
import {isMainModule} from './lib/is-main-module.mjs';
import {PRODUCT_TARGETS, type ProductTarget} from './targets.js';
import {verifyElfBytes} from './packaging/build-ipk.js';

export const EXAMPLE_TARGETS = PRODUCT_TARGETS;

interface ExamplePlugin {
  readonly directory: string;
  readonly name: string;
  readonly hasBackendBuildScript: boolean;
  readonly backendLanguage?: string;
}

interface RawManifest {
  readonly name?: unknown;
}

interface ExampleBackendBuildOptions {
  readonly pluginDir: string;
  readonly plugin: string;
  readonly target: ProductTarget;
  readonly outDir: string;
}

type ExampleBackendBuilder = (options: ExampleBackendBuildOptions) => BackendBuildResult | null;

function defaultRepoRoot(): string {
  return resolve(import.meta.dirname, '..');
}

export function discoverExamplePlugins(sourceRoot: string): ExamplePlugin[] {
  const plugins: ExamplePlugin[] = [];
  const names = new Set<string>();

  for (const entry of readdirSync(sourceRoot, {withFileTypes: true})) {
    if (!entry.isDirectory()) {
      continue;
    }

    const directory = join(sourceRoot, entry.name);
    const manifestPath = join(directory, 'manifest.json');

    if (!existsSync(manifestPath)) {
      continue;
    }

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as RawManifest;

    if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
      throw new Error(`Example plugin manifest has no name: ${manifestPath}`);
    }

    if (names.has(manifest.name)) {
      throw new Error(`Duplicate example plugin name: ${manifest.name}`);
    }

    names.add(manifest.name);

    const pkg = readPluginPackage(directory);
    const buildScript = pkg?.mndw?.backendBuildScript;

    plugins.push({
      directory,
      name: manifest.name,
      hasBackendBuildScript: typeof buildScript === 'string' && buildScript.length > 0,
      backendLanguage: typeof pkg?.mndw?.backend?.language === 'string'
        ? pkg.mndw.backend.language
        : undefined,
    });
  }

  return plugins.sort((first, second) => first.name.localeCompare(second.name));
}

export function expectedExampleArchiveNames(
  sourceRoot = join(defaultRepoRoot(), 'plugins', 'examples'),
  nimToolchain?: NimToolchainResult,
  zigToolchain?: ZigToolchainResult,
): string[] {
  return discoverExamplePlugins(sourceRoot).flatMap((plugin) => {
    if (plugin.backendLanguage === 'nim' && nimToolchain?.available !== true) {
      return [];
    }

    if ((plugin.backendLanguage === 'c' || plugin.backendLanguage === 'cpp') && zigToolchain?.available !== true) {
      return [];
    }

    return plugin.hasBackendBuildScript
      ? EXAMPLE_TARGETS.map((target) => `${plugin.name}-${target}.zip`)
      : [`${plugin.name}.zip`];
  });
}

export interface ExampleBuildOptions {
  readonly repoRoot?: string;
  readonly outputRoot?: string;
  readonly requireNim?: boolean;
  readonly requireZig?: boolean;
  readonly checkNimToolchain?: typeof checkNimToolchain;
  readonly checkZigToolchain?: typeof defaultCheckZigToolchain;
  readonly buildBackend?: ExampleBackendBuilder;
}

export function requiredToolchainsFromArgs(
  args: readonly string[],
): {readonly requireNim: boolean; readonly requireZig: boolean} {
  const forwardedArgs = args[0] === '--' ? args.slice(1) : args;
  const unknown = forwardedArgs.find((argument) => argument !== '--require-nim' && argument !== '--require-zig');

  if (unknown !== undefined) {
    throw new Error(`unknown argument: ${unknown}`);
  }

  return {
    requireNim: forwardedArgs.includes('--require-nim'),
    requireZig: forwardedArgs.includes('--require-zig'),
  };
}

export function requireNimFromArgs(args: readonly string[]): boolean {
  return requiredToolchainsFromArgs(args).requireNim;
}

function writeArchive(outputRoot: string, name: string, packedRoot: string): void {
  writeFileSync(join(outputRoot, name), zipDirectory(packedRoot));
}

function resolveNimToolchain(
  plugins: readonly ExamplePlugin[],
  options: ExampleBuildOptions,
): NimToolchainResult | undefined {
  const nimPlugins = plugins.filter((plugin) => plugin.backendLanguage === 'nim');

  if (nimPlugins.length === 0) {
    return undefined;
  }

  const result = (options.checkNimToolchain ?? checkNimToolchain)();

  if (result.available === false) {
    if (options.requireNim === true) {
      throw new Error(result.reason);
    }

    for (const plugin of nimPlugins) {
      console.log(`skipped ${plugin.name}: ${result.reason}`);
    }
  }

  return result;
}

function resolveZigToolchain(
  plugins: readonly ExamplePlugin[],
  options: ExampleBuildOptions,
): ZigToolchainResult | undefined {
  const nativePlugins = plugins.filter((plugin) => plugin.backendLanguage === 'c' || plugin.backendLanguage === 'cpp');

  if (nativePlugins.length === 0) {
    return undefined;
  }

  const result = (options.checkZigToolchain ?? defaultCheckZigToolchain)();

  if (result.available === false) {
    if (options.requireZig === true) {
      throw new Error(result.reason);
    }

    for (const plugin of nativePlugins) {
      console.log(`skipped ${plugin.name}: ${result.reason}`);
    }
  }

  return result;
}

function shouldBuildPlugin(
  plugin: ExamplePlugin,
  nimToolchain: NimToolchainResult | undefined,
  zigToolchain: ZigToolchainResult | undefined,
): boolean {
  if (plugin.backendLanguage === 'nim' && nimToolchain?.available !== true) {
    return false;
  }

  if ((plugin.backendLanguage === 'c' || plugin.backendLanguage === 'cpp') && zigToolchain?.available !== true) {
    return false;
  }

  return true;
}

export function verifyPackedBackend(
  packedRoot: string,
  target: ProductTarget,
  binaries: readonly {readonly destination: string}[],
): void {
  const artifactPath = join(packedRoot, 'mndw-artifact.json');
  let value: unknown;

  try {
    value = JSON.parse(readFileSync(artifactPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `invalid packed plugin artifact: ${artifactPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let artifact: PackedPluginArtifact;

  try {
    artifact = parsePackedPluginArtifact(value);
  } catch (error) {
    throw new Error(
      `invalid packed plugin artifact: ${artifactPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const metadata = artifact.backend;

  if (metadata?.target !== target || metadata.files?.length !== binaries.length) {
    throw new Error(`packed backend metadata does not describe target ${target}`);
  }

  for (const binary of binaries) {
    const backendPath = join(packedRoot, binary.destination);
    let contents: Buffer;

    try {
      if (!statSync(backendPath).isFile()) {
        throw new Error(`packed backend is not a regular file: ${backendPath}`);
      }

      contents = readFileSync(backendPath);
    } catch (error) {
      throw new Error(
        `packed backend file unavailable for ${target}: ${backendPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (contents.subarray(0, 4).toString('ascii') === '\x7fELF') {
      verifyElfBytes(contents, target);
    }

    const digest = createHash('sha256').update(contents)
      .digest('hex');
    const file = metadata.files?.find((candidate) => candidate.path === binary.destination);

    if (file?.sha256 !== digest) {
      throw new Error(`packed backend metadata does not match injected backend for ${target}`);
    }
  }
}

export async function buildExamplePlugins(options: ExampleBuildOptions = {}): Promise<string[]> {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot());
  const outputRoot = resolve(options.outputRoot ?? join(repoRoot, 'out', 'example-plugins'));
  const sourceRoot = join(repoRoot, 'plugins', 'examples');
  const plugins = discoverExamplePlugins(sourceRoot);
  const nimToolchain = resolveNimToolchain(plugins, options);
  const zigToolchain = resolveZigToolchain(plugins, options);

  const stagingRoot = mkdtempSync(join(dirname(outputRoot), '.mndw-example-'));
  const archiveRoot = join(stagingRoot, 'archives');

  mkdirSync(archiveRoot);

  try {
    for (const plugin of plugins) {
      if (!shouldBuildPlugin(plugin, nimToolchain, zigToolchain)) { continue; }

      if (!plugin.hasBackendBuildScript) {
        const packedRoot = join(stagingRoot, `packed-${plugin.name}`);

        await packPlugin(plugin.directory, {outDir: packedRoot});
        writeArchive(archiveRoot, `${plugin.name}.zip`, packedRoot);

        continue;
      }

      for (const target of EXAMPLE_TARGETS) {
        const backendOut = join(stagingRoot, `backend-${plugin.name}-${target}`);
        const backend = (options.buildBackend ?? buildBackend)({
          pluginDir: plugin.directory,
          plugin: plugin.name,
          target,
          outDir: backendOut,
        });

        if (backend === null) {
          throw new Error(`${plugin.name} has no backend build hook`);
        }

        const packedRoot = join(stagingRoot, `packed-${plugin.name}-${target}`);

        await packPlugin(
          plugin.directory,
          {
            outDir: packedRoot,
            backendOverride: {
              target,
              sourceRoot: backendOut,
              files: backend.binaries.map((binary) => ({
                source: join(backendOut, binary.source),
                destination: binary.destination,
                mode: 0o755,
              })),
            },
          },
        );
        verifyPackedBackend(packedRoot, target, backend.binaries);
        writeArchive(archiveRoot, `${plugin.name}-${target}.zip`, packedRoot);
      }
    }

    const names = expectedExampleArchiveNames(sourceRoot, nimToolchain, zigToolchain);

    promoteDirectory(archiveRoot, outputRoot);
    rmSync(stagingRoot, {recursive: true, force: true});

    return names;
  } catch (error) {
    if (existsSync(stagingRoot)) {
      rmSync(stagingRoot, {recursive: true, force: true});
    }

    throw error;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  Promise.resolve()
    .then(() => buildExamplePlugins(requiredToolchainsFromArgs(process.argv.slice(2))))
    .then((names) => {
      process.stdout.write(`Built example plugin archives: ${names.join(', ')}\n`);
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : error);

      process.exitCode = 1;
    });
}
