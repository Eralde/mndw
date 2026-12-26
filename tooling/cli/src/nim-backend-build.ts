import {existsSync, mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';

import {writeBackendArtifact} from './backend-artifact.js';
import {MNDW_CORE_BUILD} from './c-backend-build.js';
import {cliPackageRoot} from './cli-package-root.js';
import {CliError} from './errors.js';
import {type ProductTarget} from './go-target.js';
import {writeMipsPdrDiscardLinkerScript} from './mips-linker-script.js';
import {
  type BuildSpawn,
  type BuildSpawnOptions,
  type BuildSpawnResult,
  ZIG_TARGETS,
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
  /** Internal build mode; omitted for release builds, which use LTO. */
  readonly lto?: boolean;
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
  readonly core: string;
  readonly coreObjects: {readonly cpp: string; readonly c: string};
  readonly binaryPath: string;
  readonly entryPackage: string;
  readonly linkerScript?: string;
  readonly lto: boolean;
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

  args.push(
    `--passC:-I${join(options.core, 'include')}`,
    `--passL:${options.coreObjects.cpp}`,
    `--passL:${options.coreObjects.c}`,
    '--passL:-lc++',
    ...(options.lto ? ['--passC:-flto', '--passL:-flto'] : []),
  );

  if (options.crossMode) {
    args.push(
      '--passC:-ffunction-sections',
      '--passC:-fdata-sections',
      '--passL:-Wl,--gc-sections',
      '--passL:-static',
      '--passL:-s',
    );
  }

  if (options.linkerScript !== undefined) {
    args.push(`--passL:-Wl,-T,${options.linkerScript}`);
  }

  args.push(
    `--nimcache:${options.nimCache}`,
    `--path:${options.sdkPath}`,
    `--out:${options.binaryPath}`,
    options.entryPackage,
  );

  return args;
}

function coreTargetArguments(target: ProductTarget): string[] {
  const {triple, cpu} = ZIG_TARGETS[target];

  return ['-target', triple, ...(cpu === undefined ? [] : [`-mcpu=${cpu}`])];
}

function compileCoreObjects(options: {
  readonly spawn: NimBuildSpawn;
  readonly plugin: string;
  readonly backendDir: string;
  readonly target?: ProductTarget;
  readonly core: string;
  readonly outputDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly zigCommand: string;
  readonly lto: boolean;
}): {readonly cpp: string; readonly c: string} {
  const {spawn, plugin, backendDir, target, core, outputDir, env, zigCommand, lto} = options;
  const cppObject = join(outputDir, 'mndw_core.o');
  const cObject = join(outputDir, 'yyjson.o');
  const includeArgs = [
    `-I${join(core, 'include')}`,
    `-I${join(core, 'third_party', 'yyjson')}`,
  ];
  const commonArgs = [
    '-Os',
    ...MNDW_CORE_BUILD.compileFlags,
    ...(lto ? MNDW_CORE_BUILD.ltoFlags : []),
    ...includeArgs,
    ...MNDW_CORE_BUILD.defines,
  ];
  const targetArgs = target === undefined ? [] : coreTargetArguments(target);
  const cppCommand = zigCommand;
  const cCommand = zigCommand;
  const cppArgs = [
    'c++',
    ...targetArgs,
    '-std=c++17',
    ...commonArgs,
    '-c',
    join(core, MNDW_CORE_BUILD.sources.cpp[0]),
    '-o',
    cppObject,
  ];
  const cArgs = [
    'cc',
    ...targetArgs,
    '-std=c11',
    ...commonArgs,
    '-c',
    join(core, MNDW_CORE_BUILD.sources.c[1]),
    '-o',
    cObject,
  ];

  for (
    const [command, args, label] of [
      [cppCommand, cppArgs, 'C++ core'] as const,
      [cCommand, cArgs, 'yyjson'] as const,
    ]
  ) {
    const result = spawn(command, args, {cwd: resolve(backendDir), env, stdio: 'inherit'});

    if (result.error !== undefined) {
      throw new CliError(`${label} compile failed for ${plugin}: ${result.error.message}`);
    }

    if (result.signal !== undefined && result.signal !== null) {
      throw new CliError(`${label} compile for ${plugin} terminated by signal ${result.signal}`);
    }

    if (result.status !== 0) {
      throw new CliError(`${label} compile for ${plugin} exited with status ${result.status}`);
    }
  }

  return {cpp: cppObject, c: cObject};
}

function runNimBuild(
  spawn: NimBuildSpawn,
  args: string[],
  options: {plugin: string; backendDir: string; binaryName: string; env: NodeJS.ProcessEnv},
): void {
  const result = spawn(
    'nim',
    args,
    {
      cwd: resolve(options.backendDir),
      env: options.env,
      stdio: 'inherit',
    },
  );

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

function compileNimBackend(options: {
  readonly plugin: string;
  readonly backendDir: string;
  readonly binaryName: string;
  readonly entryPackage: string;
  readonly target?: ProductTarget;
  readonly crossMode: boolean;
  readonly wrapper: string;
  readonly nimCache: string;
  readonly sdkPath: string;
  readonly core: string;
  readonly binaryPath: string;
  readonly temporaryDirectory: string;
  readonly linkerScript?: string;
  readonly zigCommand: string;
  readonly spawn: NimBuildSpawn;
  readonly lto: boolean;
}): void {
  const zigLocalCache = join(options.temporaryDirectory, 'zig-local');

  mkdirSync(zigLocalCache);

  const env = zigBuildEnvironment(zigLocalCache);
  const coreObjects = compileCoreObjects({
    spawn: options.spawn,
    plugin: options.plugin,
    backendDir: options.backendDir,
    target: options.target,
    core: options.core,
    outputDir: options.temporaryDirectory,
    env,
    zigCommand: options.zigCommand,
    lto: options.lto,
  });

  env.MNDW_ZIG_TARGET = options.target ?? 'native';
  env.MNDW_ZIG = options.zigCommand;

  const args = buildArguments({
    crossMode: options.crossMode,
    target: options.target,
    wrapper: options.wrapper,
    nimCache: options.nimCache,
    sdkPath: options.sdkPath,
    core: options.core,
    coreObjects,
    binaryPath: options.binaryPath,
    entryPackage: options.entryPackage,
    linkerScript: options.linkerScript,
    lto: options.lto,
  });

  runNimBuild(
    options.spawn,
    args,
    {
      plugin: options.plugin,
      backendDir: options.backendDir,
      binaryName: options.binaryName,
      env,
    },
  );
}

/** Builds one Nim backend for the host or a supported product target. */
export function buildNimBackend(options: BuildNimBackendOptions): BuildNimBackendResult {
  const {plugin, backendDir, binaryName, entryPackage, target, outDir, lto = true} = options;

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
  const core = MNDW_CORE_BUILD.resolveSource(cliRoot);
  const wrapper = resolve(cliRoot, 'scripts/zig-cc-wrapper.sh');

  if (!existsSync(wrapper)) {
    throw new CliError(`Nim cross-build wrapper is missing: ${wrapper}`);
  }

  mkdirSync(destinationDir, {recursive: true});

  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'mndw-nim-build-'));
  const nimCache = join(temporaryDirectory, 'nimcache');

  try {
    const linkerScript = writeMipsPdrDiscardLinkerScript(target, temporaryDirectory);

    mkdirSync(nimCache);

    compileNimBackend({
      plugin,
      backendDir,
      binaryName,
      target,
      crossMode,
      wrapper,
      nimCache,
      sdkPath,
      core,
      binaryPath,
      temporaryDirectory,
      linkerScript,
      zigCommand,
      spawn: options.spawn ?? defaultBuildSpawn,
      entryPackage,
      lto,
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
