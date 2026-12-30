import {readFileSync} from 'node:fs';
import {isAbsolute, join, resolve} from 'node:path';

import {parseJsonDocument} from '@mndw/sdk-internal';

import {buildCBackend} from './c-backend-build.js';
import {CliError} from './errors.js';
import {type GoBuildSpawn, buildGoBackend} from './go-backend-build.js';
import {type ProductTarget, isProductTarget} from './go-target.js';
import {type NimBuildSpawn, buildNimBackend} from './nim-backend-build.js';
import {type BackendLanguage, readPluginPackage} from './plugin-package.js';
import {type LicenseSources} from './third-party-licenses.js';
import {type BuildSpawn} from './zig-toolchain.js';

export interface BackendBuildArgs {
  readonly target?: string;
  readonly outDir?: string;
}

export const BACKEND_BUILD_FLAGS = {
  target: '--target',
  outDir: '--out-dir',
} as const;

export interface BackendBuildConfig {
  readonly plugin: string;
  readonly binaryName: string;
  readonly entryPackage: string;
  readonly language?: BackendLanguage;
}

export interface RunBuildBackendOptions {
  readonly pluginDir: string;
  readonly args: readonly string[];
  /** Internal build mode used by `mndw dev`; release entry points leave this unset. */
  readonly lto?: boolean;
  readonly goSpawn?: GoBuildSpawn;
  readonly goLicenses?: LicenseSources;
  readonly nimSpawn?: NimBuildSpawn;
  readonly cSpawn?: BuildSpawn;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function readJson(path: string, label: string): unknown {
  try {
    return parseJsonDocument(readFileSync(path, 'utf8'), label);
  } catch (error) {
    throw new CliError(`failed to read ${label} at ${path}: ${(error as Error).message}`);
  }
}

// This strict parser is also the single place the pnpm `--` separator is handled.
// `pnpm run build-backend -- --target ...` forwards ["--","--target",...] (verified:
// pnpm 10.32.1). On the CLI path, commander v15 with allowUnknownOption/
// allowExcessArguments STRIPS that `--` before it reaches command.args (verified), so
// this leading-`--` strip is belt-and-suspenders — it keeps the parser correct for
// direct callers and tests, which pass the raw ["--", ...] form. Do NOT remove it as
// "dead": the two layers disagree about whether `--` is present. Accept either no args
// or exactly `--target <t> --out-dir <d>` (either order); reject duplicates, empty values,
// and anything else.
export function parseBackendBuildArgs(rawArgs: readonly string[]): BackendBuildArgs {
  const args = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;

  let target: string | undefined;
  let outDir: string | undefined;
  let index = 0;

  while (index < args.length) {
    const flag = args[index];
    const value = args[index + 1];

    if (value === undefined) {
      throw new CliError(`build-backend: missing value for ${flag}`);
    }

    if (value.length === 0) {
      throw new CliError(`build-backend: ${flag} must be a non-empty value`);
    }

    if (flag === BACKEND_BUILD_FLAGS.target) {
      if (target !== undefined) {
        throw new CliError(`build-backend: duplicate ${BACKEND_BUILD_FLAGS.target}`);
      }

      target = value;
    } else if (flag === BACKEND_BUILD_FLAGS.outDir) {
      if (outDir !== undefined) {
        throw new CliError(`build-backend: duplicate ${BACKEND_BUILD_FLAGS.outDir}`);
      }

      outDir = value;
    } else {
      throw new CliError(`build-backend: unexpected argument ${flag}`);
    }

    index += 2;
  }

  if ((target === undefined) !== (outDir === undefined)) {
    throw new CliError(
      `build-backend: ${BACKEND_BUILD_FLAGS.target} and ${BACKEND_BUILD_FLAGS.outDir} must be provided together`,
    );
  }

  return {target, outDir};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads the optional language declaration used to select a native dev rebuild. */
export function readBackendBuildLanguage(pluginDir: string): BackendLanguage | undefined {
  return readPluginPackage(resolve(pluginDir))?.mndw?.backend?.language;
}

function isSafeBinaryName(value: unknown): value is string {
  return nonEmptyString(value)
    && !isAbsolute(value)
    && !value.includes('/')
    && !value.includes('\\')
    && value !== '.'
    && value !== '..';
}

function isSafeEntryPackage(value: unknown): value is string {
  return nonEmptyString(value)
    && !isAbsolute(value)
    && !value.startsWith('\\')
    && !value.includes('\\')
    && !value.split('/').includes('..');
}

/** The service command a manifest declares, when the plugin has one. */
function serviceCommand(manifestValue: Record<string, unknown>): string | undefined {
  const backend = manifestValue.backend;

  if (!isRecord(backend) || backend.kind !== 'service') {
    return undefined;
  }

  return nonEmptyString(backend.command) ? backend.command : undefined;
}

/** Binary name a manifest service command names, when the build can put it at that path. */
function binaryNameFromCommand(command: string): string | undefined {
  const prefix = 'backend/';

  if (!command.startsWith(prefix)) {
    return undefined;
  }

  const name = command.slice(prefix.length);

  return isSafeBinaryName(name) ? name : undefined;
}

export function readBackendBuildConfig(pluginDir: string): BackendBuildConfig {
  const dir = resolve(pluginDir);
  const manifestValue = readJson(join(dir, 'manifest.json'), 'manifest.json');
  const packageValue = readPluginPackage(dir);

  if (!isRecord(manifestValue)) {
    throw new CliError(`manifest.json in ${dir} must contain a JSON object`);
  }

  if (packageValue === null) {
    throw new CliError(`Missing package.json in ${dir}`);
  }

  const plugin = manifestValue.name;
  const mndw = packageValue.mndw;
  const backend = mndw?.backend;
  const declaredBinaryName = backend?.binaryName;
  const entryPackage = backend?.entryPackage;
  const language = backend?.language;
  const backendAssets = mndw?.backendAssets ?? [];
  const command = serviceCommand(manifestValue);
  const derivedBinaryName = command === undefined ? undefined : binaryNameFromCommand(command);

  if (!nonEmptyString(plugin)) {
    throw new CliError(`manifest.json in ${dir} must set a non-empty "name"`);
  }

  if (command !== undefined && derivedBinaryName === undefined) {
    throw new CliError(
      `manifest.backend.command in ${dir}/manifest.json must name a binary under backend/, got "${command}"`,
    );
  }

  if (declaredBinaryName !== undefined && !isSafeBinaryName(declaredBinaryName)) {
    throw new CliError(`mndw.backend in ${dir}/package.json must set a safe binaryName`);
  }

  // A wrapper command may start another binary built beside it; backendAssets then carries that binary.
  const declaredIsAsset = declaredBinaryName !== undefined
    && backendAssets.includes(`backend/${declaredBinaryName}`);

  if (
    declaredBinaryName !== undefined
    && derivedBinaryName !== undefined
    && declaredBinaryName !== derivedBinaryName
    && !declaredIsAsset
  ) {
    throw new CliError(
      `mndw.backend.binaryName in ${dir}/package.json is "${declaredBinaryName}" but manifest.backend.command `
        + `is "${command ?? ''}"`,
    );
  }

  const binaryName = declaredBinaryName ?? derivedBinaryName;

  if (!isSafeBinaryName(binaryName)) {
    throw new CliError(`mndw.backend in ${dir}/package.json must set a safe binaryName`);
  }

  if (!isSafeEntryPackage(entryPackage)) {
    throw new CliError(`mndw.backend in ${dir}/package.json must set a safe relative entryPackage`);
  }

  return {plugin, binaryName, entryPackage, ...(language === undefined ? {} : {language})};
}

export function runBuildBackendCommand(options: RunBuildBackendOptions): void {
  const {target, outDir} = parseBackendBuildArgs(options.args);

  let productTarget: ProductTarget | undefined;

  if (target !== undefined) {
    if (!isProductTarget(target)) {
      throw new CliError(`unknown product target: ${target}`);
    }

    productTarget = target;
  }

  const config = readBackendBuildConfig(options.pluginDir);

  const buildOptions = {
    plugin: config.plugin,
    backendDir: join(resolve(options.pluginDir), 'backend'),
    binaryName: config.binaryName,
    entryPackage: config.entryPackage,
    target: productTarget,
    outDir,
  };
  const ltoOption = options.lto === undefined ? {} : {lto: options.lto};

  if (config.language === 'nim') {
    buildNimBackend({...buildOptions, ...ltoOption, spawn: options.nimSpawn});

    return;
  }

  if (config.language === 'c' || config.language === 'cpp') {
    buildCBackend({...buildOptions, ...ltoOption, spawn: options.cSpawn});

    return;
  }

  buildGoBackend({...buildOptions, spawn: options.goSpawn, licenses: options.goLicenses});
}
