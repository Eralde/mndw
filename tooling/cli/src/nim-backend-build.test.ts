import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {cliPackageRoot} from './cli-package-root.js';
import {type NimBuildSpawn, type NimBuildSpawnResult, buildNimBackend, checkNimToolchain} from './nim-backend-build.js';
import {type ProductTarget} from './go-target.js';

const temporaryDirectories: string[] = [];

function failingToolchainSpawn(
  failure: {readonly command: string; readonly result: NimBuildSpawnResult},
): NimBuildSpawn {
  return (command) => {
    if (command === failure.command) {
      return failure.result;
    }

    return {status: 0, stdout: 'Nim Compiler Version 2.4.2'};
  };
}

afterEach(() => {
  vi.unstubAllEnvs();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

interface NimSpawnCall {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly linkerScript?: string;
}

function recordNimSpawnCall(
  calls: NimSpawnCall[],
  command: string,
  args: string[],
  options: {readonly cwd: string; readonly env: NodeJS.ProcessEnv},
): void {
  const linkerScriptArg = args.find((arg) => arg.startsWith('--passL:-Wl,-T,'));

  calls.push({
    command,
    args,
    cwd: options.cwd,
    env: options.env,
    ...(linkerScriptArg === undefined
      ? {}
      : {linkerScript: readFileSync(linkerScriptArg.slice('--passL:-Wl,-T,'.length), 'utf8')}),
  });
}

describe('checkNimToolchain', () => {
  it('accepts only Nim 2.4.2 and Zig 0.17.1', () => {
    vi.stubEnv('ZIG', '/toolchain/zig');

    const calls: Array<[string, string[]]> = [];
    const spawn: NimBuildSpawn = (command, args) => {
      calls.push([command, args]);

      if (command === 'nim') {
        return {status: 0, stdout: 'Nim Compiler Version 2.4.2 [Linux: amd64]'};
      }

      return {status: 0, stdout: '0.17.1\n'};
    };

    expect(checkNimToolchain({spawn})).toEqual({available: true, nim: '2.4.2', zig: '0.17.1'});
    expect(calls).toEqual([
      ['nim', ['--version']],
      ['/toolchain/zig', ['version']],
    ]);
  });

  it.each([
    {
      command: 'nim',
      result: {error: new Error('spawn nim ENOENT'), status: null},
      message: 'Nim 2.4.2 is required; install Nim 2.4.2 (standalone archive from nim-lang.org) and retry',
    },
    {
      command: 'nim',
      result: {status: 0, stdout: 'Nim Compiler Version 2.2.0'},
      message:
        'Nim 2.4.2 is required (found version 2.2.0); install Nim 2.4.2 (standalone archive from nim-lang.org) and retry',
    },
    {
      command: 'zig',
      result: {status: 0, stdout: '0.17.2'},
      message:
        'Zig 0.17.1 is required (found version 0.17.2); install Zig 0.17.1 (ziglang.org archive or Homebrew) and retry',
    },
  ])('reports a useful requirement when $command is unavailable or unsupported', ({command, result, message}) => {
    const spawn = failingToolchainSpawn({command, result});

    expect(checkNimToolchain({spawn})).toEqual({available: false, reason: expect.stringContaining(message)});
  });
});

function verifyNimCompileCall(
  compileCall: {
    readonly args: string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly linkerScript?: string;
  } | undefined,
  options: {
    readonly target?: ProductTarget;
    readonly cpu?: string;
    readonly binaryPath: string;
    readonly backendDir: string;
    readonly zigGlobalCache?: string;
    readonly lto?: boolean;
  },
): void {
  const {target, cpu, binaryPath, backendDir, zigGlobalCache, lto = true} = options;
  const wrapper = resolve(cliPackageRoot(), 'scripts/zig-cc-wrapper.sh');
  const sdkPath = resolve(cliPackageRoot(), '../../packages/nim-mndw-backend/src');
  const coreIncludePath = resolve(cliPackageRoot(), '../../packages/mndw-core/include');

  expect(compileCall?.cwd).toBe(backendDir);
  expect(compileCall?.args).toEqual([
    'c',
    '--cc:clang',
    `--clang.exe:${wrapper}`,
    `--clang.linkerexe:${wrapper}`,
    ...(target === undefined ? [] : ['--os:linux', `--cpu:${cpu}`]),
    '-d:release',
    '--opt:size',
    '--mm:orc',
    '--threads:off',
    `--passC:-I${coreIncludePath}`,
    expect.stringMatching(/^--passL:.*\/mndw_core\.o$/),
    expect.stringMatching(/^--passL:.*\/yyjson\.o$/),
    '--passL:-lc++',
    ...(lto ? ['--passC:-flto', '--passL:-flto'] : []),
    ...(target === undefined ? [] : [
      '--passC:-ffunction-sections',
      '--passC:-fdata-sections',
      '--passL:-Wl,--gc-sections',
      '--passL:-static',
      '--passL:-s',
    ]),
    ...(target === 'mips' || target === 'mipsel'
      ? [expect.stringMatching(/^--passL:-Wl,-T,\/.*\/mndw-nim-build-.*\/discard-pdr\.ld$/)]
      : []),
    expect.stringMatching(/^--nimcache:\/.*\/mndw-nim-build-.*\/nimcache$/),
    `--path:${sdkPath}`,
    `--out:${binaryPath}`,
    './main.nim',
  ]);
  expect(compileCall?.linkerScript).toBe(
    target === 'mips' || target === 'mipsel'
      ? 'SECTIONS { /DISCARD/ : { *(.pdr) } }\nINSERT AFTER .text;\n'
      : undefined,
  );
  expect(compileCall?.env.MNDW_ZIG_TARGET).toBe(target ?? 'native');
  expect(compileCall?.env.MNDW_ZIG).toBe('/toolchain/zig');
  expect(compileCall?.env.ZIG_LOCAL_CACHE_DIR).toMatch(/mndw-nim-build-.*\/zig-local$/);
  expect(existsSync(compileCall?.env.ZIG_LOCAL_CACHE_DIR ?? '')).toBe(false);

  if (zigGlobalCache === undefined) {
    expect(compileCall?.env.ZIG_GLOBAL_CACHE_DIR).toBeUndefined();
  } else {
    expect(compileCall?.env.ZIG_GLOBAL_CACHE_DIR).toBe(zigGlobalCache);
    expect(existsSync(zigGlobalCache)).toBe(true);
  }

  const nimCacheArg = compileCall?.args.find((arg) => arg.startsWith('--nimcache:'));

  expect(nimCacheArg).toBeDefined();
  expect(existsSync(nimCacheArg?.slice('--nimcache:'.length) ?? '')).toBe(false);
}

function verifyCoreBuildCalls(
  calls: Array<{command: string; args: string[]}>,
  target: ProductTarget | undefined,
  buildOutDir: string,
  lto = true,
): void {
  const coreRoot = resolve(cliPackageRoot(), '../../packages/mndw-core');
  const coreCppCall = calls.find((call) =>
    call.command === '/toolchain/zig' && call.args[0] === 'c++'
    && call.args.includes(`${coreRoot}/src/mndw_core.cpp`)
  );
  const coreCCall = calls.find((call) =>
    call.command === '/toolchain/zig' && call.args[0] === 'cc'
    && call.args.includes(`${coreRoot}/third_party/yyjson/yyjson.c`)
  );
  const coreDefines = [
    '-DYYJSON_DISABLE_INCR_READER=1',
    '-DYYJSON_DISABLE_NON_STANDARD=1',
    '-DYYJSON_DISABLE_FAST_FP_CONV=1',
  ];
  const coreCompileFlags = ['-Wall', '-Wextra', '-ffunction-sections', '-fdata-sections'];

  expect(coreCppCall?.args).toContain('-std=c++17');
  expect(coreCppCall?.args).toContain(`${coreRoot}/src/mndw_core.cpp`);
  expect(coreCCall?.args).toContain('-std=c11');
  expect(coreCCall?.args).toContain(`${coreRoot}/third_party/yyjson/yyjson.c`);
  expect(coreCCall?.args[0]).toBe('cc');

  for (const define of [...coreDefines, ...coreCompileFlags]) {
    expect(coreCppCall?.args).toContain(define);
    expect(coreCCall?.args).toContain(define);
  }

  expect(coreCppCall?.args.includes('-flto')).toBe(lto);
  expect(coreCCall?.args.includes('-flto')).toBe(lto);

  if (target !== undefined) {
    const targetConfig = target === 'aarch64'
      ? 'aarch64-linux-musl'
      : target === 'mips'
      ? 'mips-linux.4.9-musleabi'
      : 'mipsel-linux.4.9-musleabi';

    expect(coreCppCall?.args).toContain(targetConfig);
    expect(coreCCall?.args).toContain(targetConfig);
  }

  if (target !== undefined) {
    expect(existsSync(join(buildOutDir, 'backend-artifact.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(buildOutDir, 'backend-artifact.json'), 'utf8'))).toEqual({
      plugin: 'demo',
      target,
      binaries: [{source: 'demod', destination: 'backend/demod'}],
    });
  }
}

function verifyNimBuild(options: {
  readonly target?: ProductTarget;
  readonly cpu?: string;
  readonly reuseZigGlobalCache?: boolean;
  readonly lto?: boolean;
}): void {
  const {target, cpu, reuseZigGlobalCache, lto = true} = options;
  const root = mkdtempSync(join(tmpdir(), 'mndw-nim-build-test-'));

  temporaryDirectories.push(root);
  vi.stubEnv('ZIG', '/toolchain/zig');

  const zigGlobalCache = reuseZigGlobalCache === true ? join(root, 'zig-global') : undefined;

  vi.stubEnv('ZIG_GLOBAL_CACHE_DIR', zigGlobalCache);

  if (zigGlobalCache !== undefined) {
    mkdirSync(zigGlobalCache);
  }

  const backendDir = join(root, 'backend');
  const buildOutDir = join(root, 'out');
  const outDir = target === undefined ? undefined : buildOutDir;
  const binaryPath = join(outDir ?? backendDir, 'demod');

  mkdirSync(backendDir, {recursive: true});

  const calls: NimSpawnCall[] = [];
  const spawn: NimBuildSpawn = (command, args, spawnOptions) => {
    recordNimSpawnCall(calls, command, args, spawnOptions);

    if (command === 'nim' && args[0] === '--version') {
      return {status: 0, stdout: 'Nim Compiler Version 2.4.2'};
    }

    if (command === '/toolchain/zig') {
      return {status: 0, stdout: '0.17.1'};
    }

    return {status: 0};
  };

  const result = buildNimBackend({
    plugin: 'demo',
    backendDir,
    binaryName: 'demod',
    entryPackage: './main.nim',
    target,
    outDir,
    lto,
    spawn,
  });
  const compileCall = calls.find((call) => call.command === 'nim' && call.args[0] === 'c');

  if (target === undefined) {
    expect(result).toEqual({binaryPath});
  } else {
    expect(result).toEqual({binaryPath, artifactPath: join(buildOutDir, 'backend-artifact.json')});
  }

  verifyNimCompileCall(compileCall, {target, cpu, binaryPath, backendDir, zigGlobalCache, lto});

  verifyCoreBuildCalls(calls, target, buildOutDir, lto);
}

describe('buildNimBackend', () => {
  it.each(
    [
      {name: 'host', target: undefined, cpu: undefined},
      {name: 'aarch64', target: 'aarch64', cpu: 'arm64'},
      {name: 'mips', target: 'mips', cpu: 'mips'},
      {name: 'mipsel', target: 'mipsel', cpu: 'mipsel'},
    ] as const,
  )('builds a $name backend with the expected complete command', ({target, cpu}) => {
    verifyNimBuild({target, cpu});
  });

  it('passes the caller ZIG_GLOBAL_CACHE_DIR through and keeps the cache after the build', () => {
    verifyNimBuild({reuseZigGlobalCache: true});
  });

  it('can disable LTO while keeping MIPS .pdr removal', () => {
    verifyNimBuild({target: 'mips', cpu: 'mips', lto: false});
  });
});

describe('Nim SDK source resolution', () => {
  it('uses the packaged SDK when an installed CLI has no workspace marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-nim-installed-cli-test-'));

    temporaryDirectories.push(root);
    vi.stubEnv('ZIG', '/toolchain/zig');

    const cliRoot = join(root, 'tooling', 'cli');
    const workspaceSdk = resolve(cliRoot, '../../packages/nim-mndw-backend/src');
    const packagedSdk = resolve(cliRoot, 'dist/nim-mndw-backend/src');
    const packagedCore = resolve(cliRoot, 'dist/mndw-core');
    const wrapper = join(cliRoot, 'scripts/zig-cc-wrapper.sh');
    const backendDir = join(root, 'plugin', 'backend');
    const outDir = join(root, 'out');

    mkdirSync(workspaceSdk, {recursive: true});
    mkdirSync(packagedSdk, {recursive: true});

    for (const directory of ['include', 'src', 'third_party/yyjson']) {
      mkdirSync(join(packagedCore, directory), {recursive: true});
    }

    for (
      const file of [
        'include/mndw_core.h',
        'include/mndw.hpp',
        'include/mndw_json.hpp',
        'src/mndw_core.cpp',
        'src/mndw_run.c',
        'third_party/yyjson/yyjson.c',
        'third_party/yyjson/yyjson.h',
      ]
    ) {
      writeFileSync(join(packagedCore, file), '');
    }

    mkdirSync(join(cliRoot, 'scripts'), {recursive: true});
    mkdirSync(backendDir, {recursive: true});
    writeFileSync(wrapper, '#!/bin/sh\n');

    const calls: Array<{command: string; args: string[]}> = [];
    const spawn: NimBuildSpawn = (command, args) => {
      calls.push({command, args});

      if (command === 'nim' && args[0] === '--version') {
        return {status: 0, stdout: 'Nim Compiler Version 2.4.2'};
      }

      if (command === '/toolchain/zig') {
        return {status: 0, stdout: '0.17.1'};
      }

      return {status: 0};
    };

    buildNimBackend({
      plugin: 'demo',
      backendDir,
      binaryName: 'demod',
      entryPackage: './main.nim',
      target: 'mips',
      outDir,
      cliRoot,
      spawn,
    });

    const compileCall = calls.find((call) => call.command === 'nim' && call.args[0] === 'c');

    expect(compileCall?.args).toContain(`--path:${packagedSdk}`);
    expect(compileCall?.args).not.toContain(`--path:${workspaceSdk}`);
    expect(compileCall?.args).toContain(`--passC:-I${join(packagedCore, 'include')}`);
  });
});
