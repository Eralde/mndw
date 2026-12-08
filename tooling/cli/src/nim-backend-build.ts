import {existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';

import {writeBackendArtifact} from './backend-artifact.js';
import {cliPackageRoot} from './cli-package-root.js';
import {CliError} from './errors.js';
import {type ProductTarget} from './go-target.js';
import {
  type BuildSpawn,
  type BuildSpawnOptions,
  type BuildSpawnResult,
  ZIG_VERSION,
  checkZigToolchain,
  defaultBuildSpawn,
  runToolVersion,
  zigBuildEnvironment,
  zigCommand as defaultZigCommand,
} from './zig-toolchain.js';

const NIM_VERSION = '2.4.2';

export type NimBuildSpawnOptions = BuildSpawnOptions;

export type NimBuildSpawnResult = BuildSpawnResult;

export type NimBuildSpawn = BuildSpawn;

export type NimToolchainResult =
  | {readonly available: true; readonly nim: string; readonly zig: string}
  | {readonly available: false; readonly reason: string};

export interface BuildNimBackendOptions {
  readonly plugin: string;
  readonly backendDir: string;
  readonly binaryName: string;
  readonly entryPackage: string;
  readonly target?: ProductTarget;
  readonly outDir?: string;
  readonly cliRoot?: string;
  readonly spawn?: NimBuildSpawn;
}

export interface BuildNimBackendResult {
  readonly binaryPath: string;
  readonly artifactPath?: string;
}

/** Checks the exact Nim and Zig versions supported by this CLI release. */
export function checkNimToolchain(
  options: {readonly spawn?: NimBuildSpawn; readonly cwd?: string; readonly zigCommand?: string} = {},
): NimToolchainResult {
  const spawn = options.spawn ?? defaultBuildSpawn;
  const cwd = resolve(options.cwd ?? process.cwd());
  const nim = runToolVersion(
    'Nim',
    'nim',
    ['--version'],
    {version: NIM_VERSION, installSource: 'standalone archive from nim-lang.org'},
    {cwd, env: process.env, spawn},
  );

  if (nim.reason !== undefined) {
    return {available: false, reason: nim.reason};
  }

  const foundNim = /Nim Compiler Version\s+([^\s]+)/i.exec(nim.output)?.[1];

  if (foundNim !== NIM_VERSION) {
    const found = foundNim === undefined ? 'an unrecognized version' : `version ${foundNim}`;

    return {
      available: false,
      reason: `Nim ${NIM_VERSION} is required (found ${found}); install Nim ${NIM_VERSION} `
        + '(standalone archive from nim-lang.org) and retry',
    };
  }

  const zig = checkZigToolchain({spawn, cwd, zigCommand: options.zigCommand});

  if (!zig.available) {
    return zig;
  }

  return {available: true, nim: foundNim, zig: zig.zig};
}

function nimSdkSource(cliRoot: string): string {
  const packaged = resolve(cliRoot, 'dist/nim-mndw-backend/src');
  const workspace = resolve(cliRoot, '../../packages/nim-mndw-backend/src');
  const workspaceMarker = resolve(cliRoot, '../../pnpm-workspace.yaml');

  if (existsSync(workspaceMarker) && existsSync(workspace)) {
    return workspace;
  }

  if (existsSync(packaged)) {
    return packaged;
  }

  throw new CliError(`Nim backend SDK sources are missing from ${cliRoot}`);
}

function cpuForTarget(target: ProductTarget): string {
  if (target === 'aarch64') {
    return 'arm64';
  }

  return target;
}

function buildArguments(options: {
  readonly crossMode: boolean;
  readonly target?: ProductTarget;
  readonly wrapper: string;
  readonly nimCache: string;
  readonly sdkPath: string;
  readonly binaryPath: string;
  readonly entryPackage: string;
}): string[] {
  const args = [
    'c',
    '--cc:clang',
    `--clang.exe:${options.wrapper}`,
    `--clang.linkerexe:${options.wrapper}`,
  ];

  if (options.crossMode && options.target !== undefined) {
    args.push(
      '--os:linux',
      `--cpu:${cpuForTarget(options.target)}`,
    );
  }

  args.push('-d:release', '--opt:size', '--mm:orc', '--threads:off');

  if (options.crossMode) {
    args.push(
      '--passC:-ffunction-sections',
      '--passC:-fdata-sections',
      '--passL:-Wl,--gc-sections',
      '--passL:-static',
      '--passL:-s',
    );
  }

  args.push(
    `--nimcache:${options.nimCache}`,
    `--path:${options.sdkPath}`,
    `--out:${options.binaryPath}`,
    options.entryPackage,
  );

  return args;
}

function runNimBuild(
  spawn: NimBuildSpawn,
  args: string[],
  options: {plugin: string; backendDir: string; binaryName: string; env: NodeJS.ProcessEnv},
): void {
  const result = spawn('nim', args, {
    cwd: resolve(options.backendDir),
    env: options.env,
    stdio: 'inherit',
  });

  if (result.error !== undefined) {
    throw new CliError(`Nim build failed for ${options.plugin} (${options.binaryName}): ${result.error.message}`);
  }

  if (result.signal !== undefined && result.signal !== null) {
    throw new CliError(
      `Nim build for ${options.plugin} (${options.binaryName}) terminated by signal ${result.signal}`,
    );
  }

  if (result.status !== 0) {
    throw new CliError(`Nim build for ${options.plugin} (${options.binaryName}) exited with status ${result.status}`);
  }
}

/** Builds one Nim backend for the host or a supported product target. */
export function buildNimBackend(options: BuildNimBackendOptions): BuildNimBackendResult {
  const {plugin, backendDir, binaryName, entryPackage, target, outDir} = options;

  if ((target === undefined) !== (outDir === undefined)) {
    throw new CliError(`${plugin}: cross build requires both --target and --out-dir`);
  }

  const crossMode = target !== undefined && outDir !== undefined;
  const destinationDir = crossMode ? resolve(outDir) : resolve(backendDir);
  const binaryPath = join(destinationDir, binaryName);
  const zigCommand = defaultZigCommand();
  const check = checkNimToolchain({spawn: options.spawn, zigCommand});

  if (!check.available) {
    throw new CliError(check.reason ?? `Nim ${NIM_VERSION} and Zig ${ZIG_VERSION} are required`);
  }

  const cliRoot = resolve(options.cliRoot ?? cliPackageRoot());
  const sdkPath = nimSdkSource(cliRoot);
  const wrapper = resolve(cliRoot, 'scripts/zig-cc-wrapper.sh');

  if (!existsSync(wrapper)) {
    throw new CliError(`Nim cross-build wrapper is missing: ${wrapper}`);
  }

  mkdirSync(destinationDir, {recursive: true});

  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'mndw-nim-build-'));
  const nimCache = join(temporaryDirectory, 'nimcache');
  const zigLocalCache = join(temporaryDirectory, 'zig-local');

  mkdirSync(nimCache);
  mkdirSync(zigLocalCache);

  const env = zigBuildEnvironment(zigLocalCache);

  env.MNDW_ZIG_TARGET = target ?? 'native';
  env.MNDW_ZIG = zigCommand;

  const args = buildArguments({
    crossMode,
    target,
    wrapper,
    nimCache,
    sdkPath,
    binaryPath,
    entryPackage,
  });

  try {
    runNimBuild(options.spawn ?? defaultBuildSpawn, args, {
      plugin,
      backendDir,
      binaryName,
      env,
    });

    if (!crossMode || target === undefined) {
      return {binaryPath};
    }

    const artifactPath = writeBackendArtifact(plugin, target, destinationDir, binaryName);

    return {binaryPath, artifactPath};
  } finally {
    rmSync(temporaryDirectory, {recursive: true, force: true});
  }
}
