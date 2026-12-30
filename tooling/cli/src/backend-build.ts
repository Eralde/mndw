import {type SpawnSyncOptions} from 'node:child_process';
import crossSpawn from 'cross-spawn';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {isAbsolute, relative, resolve} from 'node:path';

import {parseJsonDocument} from '@mndw/sdk-internal';

import {type BackendBuildResult, parseBackendArtifact} from './backend-artifact.js';
import {CliError} from './errors.js';
import {type ProductTarget, isProductTarget} from './go-target.js';
import {detectPackageManager} from './package-manager.js';

export type {BackendArtifact, BackendBuildResult} from './backend-artifact.js';

export interface BackendBuildOptions {
  readonly pluginDir: string;
  readonly plugin: string;
  readonly target: string;
  readonly outDir: string;
  readonly spawn?: BackendSpawn;
}

export interface BackendSpawnResult {
  /** `null` when the process started (cross-spawn sets it so); absent for a plain `spawnSync`. */
  readonly error?: Error | null;
  readonly status: number | null;
}

export interface BackendScriptRunResult extends BackendSpawnResult {
  readonly command: string;
}

export type BackendSpawn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions,
) => BackendSpawnResult;

interface PluginPackage {
  readonly scripts?: Record<string, unknown>;
  readonly mndw?: {readonly backendBuildScript?: unknown};
}

function readBackendArtifact(outDir: string, plugin: string, target: ProductTarget): BackendBuildResult {
  const artifactPath = resolve(outDir, 'backend-artifact.json');

  if (!existsSync(artifactPath)) {
    throw new CliError(`backend build for ${plugin} produced no backend-artifact.json`);
  }

  let value: unknown;

  try {
    value = parseJsonDocument(readFileSync(artifactPath, 'utf8'), 'backend-artifact.json');
  } catch (error) {
    throw new CliError(`malformed backend artifact for ${plugin}: ${(error as Error).message}`);
  }

  let artifact: BackendBuildResult;

  try {
    artifact = parseBackendArtifact(value);
  } catch (error) {
    throw new CliError(
      `malformed backend artifact for ${plugin} at ${artifactPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (artifact.plugin !== plugin) {
    throw new CliError(`backend artifact plugin mismatch: expected ${plugin}, got ${String(artifact.plugin)}`);
  }

  if (artifact.target !== target) {
    throw new CliError(`backend artifact target mismatch: expected ${target}, got ${String(artifact.target)}`);
  }

  for (const [index, binary] of artifact.binaries.entries()) {
    const source = binary.source;

    const sourcePath = resolve(outDir, source);
    const sourceRelative = relative(resolve(outDir), sourcePath);

    if (
      sourceRelative.startsWith('..') || isAbsolute(sourceRelative) || !existsSync(sourcePath)
      || !statSync(sourcePath).isFile()
    ) {
      throw new CliError(`backend artifact binary ${index} source is outside output directory: ${source}`);
    }
  }

  return artifact;
}

export function runBackendScript(
  script: string,
  extraArgs: readonly string[],
  options: {cwd: string; spawn?: BackendSpawn},
): BackendScriptRunResult {
  const packageManager = detectPackageManager({cwd: options.cwd});
  const command = `${packageManager} run ${script}`;
  const args = ['run', script];

  if (extraArgs.length > 0) {
    args.push('--', ...extraArgs);
  }

  const spawn = options.spawn
    ?? ((spawnCommand, spawnArgs, spawnOptions) => crossSpawn.sync(spawnCommand, spawnArgs, spawnOptions));
  const result = spawn(packageManager, args, {cwd: options.cwd, stdio: 'inherit'});

  return {...result, command};
}

export function backendScriptError(
  label: string,
  plugin: string,
  script: string,
  result: {readonly error?: Error | null; readonly status: number | null; readonly command?: string},
): CliError {
  const tried = result.command === undefined ? `script "${script}"` : `"${result.command}"`;

  if (result.error) {
    return new CliError(`${label} for ${plugin} could not start ${tried}: ${result.error.message}`);
  }

  const exit = result.status === null ? 'killed by a signal' : `exit ${result.status}`;

  return new CliError(`${label} failed for ${plugin} (${tried}, ${exit})`);
}

export function buildBackend(options: BackendBuildOptions): BackendBuildResult | null {
  const packagePath = resolve(options.pluginDir, 'package.json');
  let packageJson: PluginPackage;

  try {
    packageJson = JSON.parse(readFileSync(packagePath, 'utf8')) as PluginPackage;
  } catch (error) {
    throw new CliError(`failed to read plugin package.json: ${(error as Error).message}`);
  }

  const script = packageJson.mndw?.backendBuildScript;

  if (typeof script !== 'string' || script.length === 0) {
    return null;
  }

  if (!isProductTarget(options.target)) {
    throw new CliError(`unknown product target: ${options.target}`);
  }

  if (packageJson.scripts?.[script] === undefined) {
    throw new CliError(`backend build script is not defined: ${script}`);
  }

  const outDir = resolve(options.outDir);
  const result = runBackendScript(
    script,
    [
      '--target',
      options.target,
      '--out-dir',
      outDir,
    ],
    {cwd: resolve(options.pluginDir), spawn: options.spawn},
  );

  if (result.error || result.status !== 0) {
    throw backendScriptError('backend build', options.plugin, script, result);
  }

  return readBackendArtifact(outDir, options.plugin, options.target);
}
