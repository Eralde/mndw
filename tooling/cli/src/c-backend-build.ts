import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync} from 'node:fs';
import {basename, join, relative, resolve} from 'node:path';
import {tmpdir} from 'node:os';

import {writeBackendArtifact} from './backend-artifact.js';
import {cliPackageRoot} from './cli-package-root.js';
import {CliError} from './errors.js';
import {PRODUCT_TARGETS, type ProductTarget} from './go-target.js';
import {writeMipsPdrDiscardLinkerScript} from './mips-linker-script.js';
import {
  type BuildSpawn,
  ZIG_TARGETS,
  checkZigToolchain,
  defaultBuildSpawn,
  zigBuildEnvironment,
  zigCommand as defaultZigCommand,
} from './zig-toolchain.js';

export interface BuildCcBackendOptions {
  readonly plugin: string;
  readonly backendDir: string;
  readonly binaryName: string;
  readonly entryPackage: string;
  readonly target?: ProductTarget;
  readonly outDir?: string;
  readonly cliRoot?: string;
  readonly platform?: NodeJS.Platform;
  /** Internal build mode; omitted for release builds, which use LTO. */
  readonly lto?: boolean;
  readonly spawn?: BuildSpawn;
}

export interface BuildCcBackendResult {
  readonly binaryPath: string;
  readonly artifactPath?: string;
}

// The core's own sources, compiled into every binary, by language group; yyjson is the core's JSON library.
const CORE_SOURCES = {cpp: ['src/mndw_core.cpp'], c: ['src/mndw_run.c', 'third_party/yyjson/yyjson.c']} as const;

const CORE_FILES = [
  'include/mndw_core.h',
  'include/mndw.hpp',
  'include/mndw_json.hpp',
  'third_party/yyjson/yyjson.h',
  ...CORE_SOURCES.cpp,
  ...CORE_SOURCES.c,
] as const;

// Section flags let the linker drop the core functions a plugin never calls, and most of yyjson; Zig already collects
// unused sections in release builds, so `--gc-sections` would add nothing.
const COMPILE_FLAGS = ['-Wall', '-Wextra', '-ffunction-sections', '-fdata-sections'] as const;
const LTO_FLAGS = ['-flto'] as const;

// The defines packages/mndw-core/tests/run.sh builds yyjson.c with. Every group gets them, so a source that includes
// yyjson.h sees the same configuration as the compiled yyjson.c.
const YYJSON_DEFINES = [
  '-DYYJSON_DISABLE_INCR_READER=1',
  '-DYYJSON_DISABLE_NON_STANDARD=1',
  '-DYYJSON_DISABLE_FAST_FP_CONV=1',
] as const;

function mndwCoreSource(cliRoot: string): string {
  const packaged = resolve(cliRoot, 'dist/mndw-core');
  const workspace = resolve(cliRoot, '../../packages/mndw-core');
  const workspaceMarker = resolve(cliRoot, '../../pnpm-workspace.yaml');
  const core = existsSync(workspaceMarker) && existsSync(workspace) ? workspace : packaged;
  const missing = CORE_FILES.filter((file) => !existsSync(join(core, file)));

  if (missing.length > 0) {
    throw new CliError(`mndw core sources are missing from ${core}: ${missing.join(', ')}`);
  }

  return core;
}

// Shared core build inputs for the C/C++ and Nim backend builders.
export const MNDW_CORE_BUILD = {
  sources: CORE_SOURCES,
  files: CORE_FILES,
  compileFlags: COMPILE_FLAGS,
  ltoFlags: LTO_FLAGS,
  defines: YYJSON_DEFINES,
  resolveSource: mndwCoreSource,
} as const;

function codePointOrder(left: string, right: string): number {
  if (left === right) {
    return 0;
  }

  return left < right ? -1 : 1;
}

// Dirent types come from lstat, so a symlink is neither a file nor a directory here and is never followed.
function collectSources(directory: string, found: string[]): void {
  for (const entry of readdirSync(directory, {withFileTypes: true})) {
    if (entry.name.startsWith('.')) {
      continue;
    }

    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      collectSources(path, found);
    } else if (entry.isFile() && (entry.name.endsWith('.c') || entry.name.endsWith('.cpp'))) {
      found.push(path);
    }
  }
}

/** Every `.c` and `.cpp` file under `sourceDir`, sorted by their path relative to it. */
function findCSources(plugin: string, sourceDir: string): {readonly c: string[]; readonly cpp: string[]} {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new CliError(`${plugin}: mndw.backend.entryPackage must name a directory; ${sourceDir} is not one`);
  }

  const found: string[] = [];

  collectSources(sourceDir, found);
  found.sort((left, right) => codePointOrder(relative(sourceDir, left), relative(sourceDir, right)));

  if (found.length === 0) {
    throw new CliError(`${plugin}: no .c or .cpp files under ${sourceDir}`);
  }

  return {
    c: found.filter((path) => path.endsWith('.c')),
    cpp: found.filter((path) => path.endsWith('.cpp')),
  };
}

// A native build links musl statically too, like the router builds, instead of the host's glibc.
function targetArguments(target: ProductTarget | undefined): string[] {
  if (target === undefined) {
    return ['-target', 'native-linux-musl'];
  }

  const {triple, cpu} = ZIG_TARGETS[target];

  return ['-target', triple, ...(cpu === undefined ? [] : [`-mcpu=${cpu}`])];
}

function buildArguments(options: {
  readonly target?: ProductTarget;
  readonly core: string;
  readonly sourceDir: string;
  readonly sources: {readonly c: string[]; readonly cpp: string[]};
  readonly binaryPath: string;
  readonly lto: boolean;
  readonly linkerScript?: string;
}): string[] {
  const {target, core, sourceDir, sources, binaryPath, lto, linkerScript} = options;

  // `zig build-exe` picks the compiler by extension; `zig c++` would compile the `.c` files as C++.
  return [
    'build-exe',
    ...targetArguments(target),
    ...(lto ? LTO_FLAGS : []),
    ...(linkerScript === undefined ? [] : ['-T', linkerScript]),
    '-O',
    'ReleaseSmall',
    '-fstrip',
    '-static',
    '-lc',
    '-lc++',
    `-I${join(core, 'include')}`,
    `-I${join(core, 'third_party', 'yyjson')}`,
    `-I${sourceDir}`,
    // The core's C++ stays at the standard its tests build it with; a plugin's `.cpp` files get C++20.
    '-cflags',
    '-std=c++17',
    ...COMPILE_FLAGS,
    ...(lto ? LTO_FLAGS : []),
    ...YYJSON_DEFINES,
    '--',
    ...CORE_SOURCES.cpp.map((file) => join(core, file)),
    '-cflags',
    '-std=c++20',
    ...COMPILE_FLAGS,
    ...(lto ? LTO_FLAGS : []),
    ...YYJSON_DEFINES,
    '--',
    ...sources.cpp,
    '-cflags',
    '-std=c11',
    ...COMPILE_FLAGS,
    ...(lto ? LTO_FLAGS : []),
    ...YYJSON_DEFINES,
    '--',
    ...CORE_SOURCES.c.map((file) => join(core, file)),
    ...sources.c,
    `-femit-bin=${binaryPath}`,
  ];
}

function runZigBuild(
  spawn: BuildSpawn,
  command: string,
  args: string[],
  options: {plugin: string; backendDir: string; binaryName: string; env: NodeJS.ProcessEnv},
): void {
  const label = `C/C++ build for ${options.plugin} (${options.binaryName})`;
  const result = spawn(command, args, {cwd: resolve(options.backendDir), env: options.env, stdio: 'inherit'});

  if (result.error !== undefined) {
    throw new CliError(`${label} failed: ${result.error.message}`);
  }

  if (result.signal !== undefined && result.signal !== null) {
    throw new CliError(`${label} terminated by signal ${result.signal}`);
  }

  if (result.status !== 0) {
    throw new CliError(`${label} exited with status ${result.status}`);
  }
}

/** Builds one C or C++ backend, with the mndw core compiled in, for the host or a supported product target. */
export function buildCBackend(options: BuildCcBackendOptions): BuildCcBackendResult {
  const {plugin, backendDir, binaryName, entryPackage, target, outDir, lto = true} = options;

  if ((target === undefined) !== (outDir === undefined)) {
    throw new CliError(`${plugin}: cross build requires both --target and --out-dir`);
  }

  if (target === undefined && (options.platform ?? process.platform) !== 'linux') {
    throw new CliError(
      `${plugin}: a native C or C++ backend build runs on Linux only, because the core's mndw_run.c uses `
        + `Linux-only socket flags; cross-build with --target ${PRODUCT_TARGETS.join('|')} --out-dir <dir>`,
    );
  }

  const spawn = options.spawn ?? defaultBuildSpawn;
  const zigCommand = defaultZigCommand();
  const check = checkZigToolchain({spawn, zigCommand});

  if (!check.available) {
    throw new CliError(check.reason);
  }

  const core = mndwCoreSource(resolve(options.cliRoot ?? cliPackageRoot()));
  const sourceDir = resolve(backendDir, entryPackage);
  const sources = findCSources(plugin, sourceDir);

  const yyjsonSource = sources.c.find((path) => basename(path) === 'yyjson.c');

  if (yyjsonSource !== undefined) {
    throw new CliError(
      `${plugin}: ${relative(sourceDir, yyjsonSource)} is a core source; mndw core already compiles yyjson`,
    );
  }

  const destinationDir = outDir === undefined ? resolve(backendDir) : resolve(outDir);
  const binaryPath = join(destinationDir, binaryName);

  mkdirSync(destinationDir, {recursive: true});

  const temporaryDirectory = mkdtempSync(join(tmpdir(), 'mndw-c-build-'));

  try {
    const linkerScript = writeMipsPdrDiscardLinkerScript(target, temporaryDirectory);

    runZigBuild(
      spawn,
      zigCommand,
      buildArguments({target, core, sourceDir, sources, binaryPath, lto, linkerScript}),
      {
        plugin,
        backendDir,
        binaryName,
        env: zigBuildEnvironment(temporaryDirectory),
      },
    );

    if (target === undefined) {
      return {binaryPath};
    }

    return {binaryPath, artifactPath: writeBackendArtifact(plugin, target, destinationDir, binaryName)};
  } finally {
    rmSync(temporaryDirectory, {recursive: true, force: true});
  }
}
