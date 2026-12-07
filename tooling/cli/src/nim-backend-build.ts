import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';

import {type BackendBuildResult} from './backend-artifact.js';
import {cliPackageRoot} from './cli-package-root.js';
import {CliError} from './errors.js';
import {type ProductTarget} from './go-target.js';

const NIM_VERSION = '2.4.2';
const ZIG_VERSION = '0.17.1';

export interface NimBuildSpawnOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly encoding?: 'utf8';
  readonly stdio?: 'inherit' | 'pipe';
}

export interface NimBuildSpawnResult {
  readonly error?: Error;
  readonly status: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout?: string | Buffer | null;
  readonly stderr?: string | Buffer | null;
}

export type NimBuildSpawn = (
  command: string,
  args: string[],
  options: NimBuildSpawnOptions,
) => NimBuildSpawnResult;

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

const defaultSpawn: NimBuildSpawn = (command, args, options) => {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: options.encoding,
    stdio: options.stdio ?? 'inherit',
  });

  return {
    error: result.error,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

function outputText(value: string | Buffer | null | undefined): string {
  return value === undefined || value === null ? '' : value.toString();
}

function runVersion(
  tool: 'Nim' | 'Zig',
  command: string,
  args: string[],
  wantedVersion: string,
  installSource: string,
  options: {cwd: string; env: NodeJS.ProcessEnv; spawn: NimBuildSpawn},
): {readonly output: string; readonly reason?: string} {
  const result = options.spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    stdio: 'pipe',
  });
  const output = `${outputText(result.stdout)}\n${outputText(result.stderr)}`.trim();

  if (result.error !== undefined || result.status !== 0 || (result.signal !== undefined && result.signal !== null)) {
    return {
      output,
      reason: `${tool} ${wantedVersion} is required; install ${tool} ${wantedVersion} (${installSource}) and retry`,
    };
  }

  return {output};
}

/** Checks the exact Nim and Zig versions supported by this CLI release. */
export function checkNimToolchain(
  options: {readonly spawn?: NimBuildSpawn; readonly cwd?: string; readonly zigCommand?: string} = {},
): NimToolchainResult {
  const spawn = options.spawn ?? defaultSpawn;
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = process.env;
  const zigCommand = options.zigCommand ?? process.env.ZIG ?? 'zig';
  const nim = runVersion('Nim', 'nim', ['--version'], NIM_VERSION, 'standalone archive from nim-lang.org', {
    cwd,
    env,
    spawn,
  });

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

  const zig = runVersion('Zig', zigCommand, ['version'], ZIG_VERSION, 'ziglang.org archive or Homebrew', {
    cwd,
    env,
    spawn,
  });

  if (zig.reason !== undefined) {
    return {available: false, reason: zig.reason};
  }

  const foundZig = zig.output.trim();

  if (foundZig !== ZIG_VERSION) {
    const found = foundZig.length === 0 ? 'an unrecognized version' : `version ${foundZig}`;

    return {
      available: false,
      reason: `Zig ${ZIG_VERSION} is required (found ${found}); install Zig ${ZIG_VERSION} `
        + '(ziglang.org archive or Homebrew) and retry',
    };
  }

  return {available: true, nim: foundNim, zig: foundZig};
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

function writeArtifact(plugin: string, target: ProductTarget, destinationDir: string, binaryName: string): string {
  const artifactPath = join(destinationDir, 'backend-artifact.json');
  const artifact: BackendBuildResult = {
    plugin,
    target,
    binaries: [{source: binaryName, destination: `backend/${binaryName}`}],
  };

  writeFileSync(artifactPath, `${JSON.stringify(artifact, null, 2)}\n`);

  return artifactPath;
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
  const zigCommand = process.env.ZIG ?? 'zig';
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

  // Zig's global cache holds its musl and libc++ builds per target, so it survives the build: the caller's
  // ZIG_GLOBAL_CACHE_DIR passes through untouched, and without one Zig uses its own default.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ZIG_LOCAL_CACHE_DIR: zigLocalCache,
  };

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
    runNimBuild(options.spawn ?? defaultSpawn, args, {
      plugin,
      backendDir,
      binaryName,
      env,
    });

    if (!crossMode || target === undefined) {
      return {binaryPath};
    }

    const artifactPath = writeArtifact(plugin, target, destinationDir, binaryName);

    return {binaryPath, artifactPath};
  } finally {
    rmSync(temporaryDirectory, {recursive: true, force: true});
  }
}
