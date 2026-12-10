import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {buildCBackend} from './c-backend-build.js';
import {CliError} from './errors.js';
import {type ProductTarget} from './go-target.js';
import {type BuildSpawn} from './zig-toolchain.js';

const temporaryDirectories: string[] = [];

const YYJSON_DEFINES = [
  '-DYYJSON_DISABLE_INCR_READER=1',
  '-DYYJSON_DISABLE_NON_STANDARD=1',
  '-DYYJSON_DISABLE_FAST_FP_CONV=1',
];

const CORE_FILES = [
  'include/mndw_core.h',
  'include/mndw.hpp',
  'include/mndw_json.hpp',
  'third_party/yyjson/yyjson.h',
  'src/mndw_core.cpp',
  'src/mndw_run.c',
  'third_party/yyjson/yyjson.c',
];

/** One `-cflags … --` group: the flags every source group carries, before its standard. */
function compileFlags(standard: string, lto = true): string[] {
  return [
    '-cflags',
    standard,
    '-Wall',
    '-Wextra',
    '-ffunction-sections',
    '-fdata-sections',
    ...(lto ? ['-flto'] : []),
    ...YYJSON_DEFINES,
    '--',
  ];
}

interface SpawnCall {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly linkerScript?: string;
}

afterEach(() => {
  vi.unstubAllEnvs();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

function writeFiles(root: string, files: readonly string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(root, file)), {recursive: true});
    writeFileSync(join(root, file), '');
  }
}

/** A plugin and a CLI root; the core sits in the workspace, in the package, or both. */
function fixture(options: {
  readonly sources?: readonly string[];
  readonly workspaceCore?: readonly string[];
  readonly packagedCore?: readonly string[];
} = {}): {readonly root: string; readonly cliRoot: string; readonly backendDir: string} {
  const root = mkdtempSync(join(tmpdir(), 'mndw-c-build-test-'));
  const cliRoot = join(root, 'tooling', 'cli');
  const backendDir = join(root, 'plugin', 'backend');

  temporaryDirectories.push(root);
  mkdirSync(cliRoot, {recursive: true});
  writeFiles(join(backendDir, 'src'), options.sources ?? ['main.c']);

  if (options.workspaceCore !== undefined) {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), '');
    writeFiles(join(root, 'packages', 'mndw-core'), options.workspaceCore);
  }

  writeFiles(join(cliRoot, 'dist', 'mndw-core'), options.packagedCore ?? []);

  return {root, cliRoot, backendDir};
}

function recordingSpawn(calls: SpawnCall[], options: {zigVersion?: string; compileStatus?: number} = {}): BuildSpawn {
  return (command, args, spawnOptions) => {
    const linkerScriptIndex = args.indexOf('-T');

    calls.push({
      command,
      args,
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      ...(linkerScriptIndex === -1 ? {} : {linkerScript: readFileSync(args[linkerScriptIndex + 1], 'utf8')}),
    });

    return args[0] === 'version'
      ? {status: 0, stdout: `${options.zigVersion ?? '0.17.1'}\n`}
      : {status: options.compileStatus ?? 0};
  };
}

function compileCall(calls: readonly SpawnCall[]): SpawnCall | undefined {
  return calls.find((call) => call.args[0] === 'build-exe');
}

function compiledSources(call: SpawnCall | undefined, sourceDir: string): string[] {
  const prefix = `${sourceDir}/`;

  return (call?.args ?? []).filter((arg) => arg.startsWith(prefix)).map((arg) => arg.slice(prefix.length));
}

function expectResult(
  result: unknown,
  expected: {readonly binaryPath: string; readonly target?: ProductTarget; readonly outDir?: string},
): void {
  const {binaryPath, target, outDir} = expected;

  if (outDir === undefined) {
    expect(result).toEqual({binaryPath});
    expect(existsSync(join(dirname(binaryPath), 'backend-artifact.json'))).toBe(false);

    return;
  }

  const artifactPath = join(outDir, 'backend-artifact.json');

  expect(result).toEqual({binaryPath, artifactPath});
  expect(JSON.parse(readFileSync(artifactPath, 'utf8'))).toEqual({
    plugin: 'demo',
    target,
    binaries: [{source: 'demod', destination: 'backend/demod'}],
  });
}

describe('buildCBackend command', () => {
  it.each<{readonly name: string; readonly target?: ProductTarget; readonly targetArgs: string[]}>([
    {name: 'native', targetArgs: ['-target', 'native-linux-musl']},
    {name: 'aarch64', target: 'aarch64', targetArgs: ['-target', 'aarch64-linux-musl']},
    {name: 'mips', target: 'mips', targetArgs: ['-target', 'mips-linux.4.9-musleabi', '-mcpu=mips32r2']},
    {name: 'mipsel', target: 'mipsel', targetArgs: ['-target', 'mipsel-linux.4.9-musleabi', '-mcpu=mips32r2']},
  ])('builds a $name backend with one complete zig build-exe command', ({target, targetArgs}) => {
    vi.stubEnv('ZIG', '/toolchain/zig');

    const {root, cliRoot, backendDir} = fixture({sources: ['main.c', 'wrap.cpp'], workspaceCore: CORE_FILES});
    const core = join(root, 'packages', 'mndw-core');
    const sourceDir = join(backendDir, 'src');
    const outDir = target === undefined ? undefined : join(root, 'out');
    const binaryPath = join(outDir ?? backendDir, 'demod');
    const calls: SpawnCall[] = [];
    const result = buildCBackend({
      plugin: 'demo',
      backendDir,
      binaryName: 'demod',
      entryPackage: 'src',
      target,
      outDir,
      cliRoot,
      platform: 'linux',
      spawn: recordingSpawn(calls),
    });

    expect(calls.map((call) => call.command)).toEqual(['/toolchain/zig', '/toolchain/zig']);
    expect(compileCall(calls)?.cwd).toBe(backendDir);

    const args = compileCall(calls)?.args;
    const expectedArgs: unknown[] = [
      'build-exe',
      ...targetArgs,
      '-flto',
      '-O',
      'ReleaseSmall',
      '-fstrip',
      '-static',
      '-lc',
      '-lc++',
      `-I${core}/include`,
      `-I${core}/third_party/yyjson`,
      `-I${sourceDir}`,
      ...compileFlags('-std=c++17'),
      `${core}/src/mndw_core.cpp`,
      ...compileFlags('-std=c++20'),
      `${sourceDir}/wrap.cpp`,
      ...compileFlags('-std=c11'),
      `${core}/src/mndw_run.c`,
      `${core}/third_party/yyjson/yyjson.c`,
      `${sourceDir}/main.c`,
      `-femit-bin=${binaryPath}`,
    ];
    const discardsPdr = target === 'mips' || target === 'mipsel';

    if (discardsPdr) {
      expectedArgs.splice(2 + targetArgs.length, 0, '-T', expect.any(String));
    }

    expect(args).toEqual(expectedArgs);
    expect(compileCall(calls)?.linkerScript).toBe(
      discardsPdr ? 'SECTIONS { /DISCARD/ : { *(.pdr) } }\nINSERT AFTER .text;\n' : undefined,
    );

    expectResult(result, {binaryPath, target, outDir});
  });
});

describe('buildCBackend LTO modes', () => {
  it('can disable LTO without disabling MIPS .pdr removal', () => {
    vi.stubEnv('ZIG', '/toolchain/zig');

    const {root, cliRoot, backendDir} = fixture({sources: ['main.c'], workspaceCore: CORE_FILES});
    const outDir = join(root, 'out');
    const calls: SpawnCall[] = [];

    buildCBackend({
      plugin: 'demo',
      backendDir,
      binaryName: 'demod',
      entryPackage: 'src',
      target: 'mips',
      outDir,
      cliRoot,
      platform: 'linux',
      lto: false,
      spawn: recordingSpawn(calls),
    });

    const call = compileCall(calls);

    expect(call?.args).not.toContain('-flto');
    expect(call?.args).toContain('-T');
    expect(call?.linkerScript).toBe('SECTIONS { /DISCARD/ : { *(.pdr) } }\nINSERT AFTER .text;\n');
  });
});

describe('buildCBackend refusals before compiling', () => {
  it('refuses a native build on a host that is not Linux, before running Zig', () => {
    const {cliRoot, backendDir} = fixture({workspaceCore: CORE_FILES});
    const calls: SpawnCall[] = [];
    const build = (): unknown =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        cliRoot,
        platform: 'darwin',
        spawn: recordingSpawn(calls),
      });

    expect(build).toThrow(CliError);
    expect(build).toThrow(/Linux only.*mndw_run\.c.*--target aarch64\|mips\|mipsel --out-dir/);
    expect(calls).toEqual([]);
  });

  it('refuses a Zig other than 0.17.1', () => {
    const {root, cliRoot, backendDir} = fixture({workspaceCore: CORE_FILES});
    const calls: SpawnCall[] = [];

    expect(() =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        target: 'aarch64',
        outDir: join(root, 'out'),
        cliRoot,
        spawn: recordingSpawn(calls, {zigVersion: '0.16.0'}),
      })
    ).toThrow('Zig 0.17.1 is required (found version 0.16.0)');
    expect(compileCall(calls)).toBeUndefined();
  });
});

describe('buildCBackend sources', () => {
  it('compiles every .c and .cpp file under the entry directory in path order, skipping dot entries and links', () => {
    const {root, cliRoot, backendDir} = fixture({
      // Created in reverse order. `net.c` sorts before `net/a.c`, but a directory walk visits `net/` first; `B.c`
      // sorts before `a.c` by code point, but after it in locale order.
      sources: [
        'z.c',
        'notes.txt',
        'net/deep/x.c',
        'net/b.cpp',
        'net/a.c',
        'net.c',
        'api.h',
        'a.cpp',
        'a.c',
        'B.c',
        '.cache/gen.c',
      ],
      workspaceCore: CORE_FILES,
    });
    const sourceDir = join(backendDir, 'src');
    const outside = join(root, 'outside');

    writeFiles(outside, ['linked.c']);
    symlinkSync(join(outside, 'linked.c'), join(sourceDir, 'file-link.c'));
    symlinkSync(outside, join(sourceDir, 'dir-link'));

    const calls: SpawnCall[] = [];

    buildCBackend({
      plugin: 'demo',
      backendDir,
      binaryName: 'demod',
      entryPackage: 'src',
      target: 'mips',
      outDir: join(root, 'out'),
      cliRoot,
      spawn: recordingSpawn(calls),
    });

    expect(compiledSources(compileCall(calls), sourceDir)).toEqual([
      'a.cpp',
      'net/b.cpp',
      'B.c',
      'a.c',
      'net.c',
      'net/a.c',
      'net/deep/x.c',
      'z.c',
    ]);
  });

  it('accepts "." as the entry directory', () => {
    const {cliRoot, backendDir} = fixture({workspaceCore: CORE_FILES});
    const calls: SpawnCall[] = [];

    writeFiles(backendDir, ['top.c']);
    buildCBackend({
      plugin: 'demo',
      backendDir,
      binaryName: 'demod',
      entryPackage: '.',
      cliRoot,
      platform: 'linux',
      spawn: recordingSpawn(calls),
    });

    expect(compileCall(calls)?.args).toContain(`-I${backendDir}`);
    expect(compiledSources(compileCall(calls), backendDir)).toEqual(['src/main.c', 'top.c']);
  });
});

describe('buildCBackend errors', () => {
  it('names the directory when it holds no sources', () => {
    const {cliRoot, backendDir} = fixture({sources: ['api.h'], workspaceCore: CORE_FILES});

    expect(() =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        target: 'aarch64',
        outDir: join(backendDir, 'out'),
        cliRoot,
        spawn: recordingSpawn([]),
      })
    ).toThrow(`demo: no .c or .cpp files under ${join(backendDir, 'src')}`);
  });

  it('names the core files that are missing', () => {
    const {root, cliRoot, backendDir} = fixture({workspaceCore: ['include/mndw_core.h', 'src/mndw_core.cpp']});

    expect(() =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        target: 'aarch64',
        outDir: join(root, 'out'),
        cliRoot,
        spawn: recordingSpawn([]),
      })
    ).toThrow(
      `mndw core sources are missing from ${join(root, 'packages', 'mndw-core')}: include/mndw.hpp, `
        + 'include/mndw_json.hpp, third_party/yyjson/yyjson.h, src/mndw_run.c, third_party/yyjson/yyjson.c',
    );
  });

  it('requires the C++ wrapper header in the core sources', () => {
    const {root, cliRoot, backendDir} = fixture({
      workspaceCore: CORE_FILES.filter((file) => file !== 'include/mndw.hpp'),
    });

    expect(() =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        target: 'aarch64',
        outDir: join(root, 'out'),
        cliRoot,
        spawn: recordingSpawn([]),
      })
    ).toThrow(`mndw core sources are missing from ${join(root, 'packages', 'mndw-core')}: include/mndw.hpp`);
  });

  it('refuses a plugin source named yyjson.c because the core already compiles yyjson', () => {
    const {root, cliRoot, backendDir} = fixture({sources: ['yyjson.c'], workspaceCore: CORE_FILES});

    expect(() =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        target: 'aarch64',
        outDir: join(root, 'out'),
        cliRoot,
        spawn: recordingSpawn([]),
      })
    ).toThrow('demo: yyjson.c is a core source; mndw core already compiles yyjson');
  });
});

describe('buildCBackend toolchain and core', () => {
  it.each([
    {name: 'the workspace core in a workspace', workspace: true, expected: 'packages/mndw-core'},
    {name: 'the packaged core in an installed CLI', workspace: false, expected: 'tooling/cli/dist/mndw-core'},
  ])('uses $name', ({workspace, expected}) => {
    const {root, cliRoot, backendDir} = fixture({
      workspaceCore: workspace ? CORE_FILES : undefined,
      packagedCore: CORE_FILES,
    });

    if (!workspace) {
      writeFiles(join(root, 'packages', 'mndw-core'), CORE_FILES);
    }

    const calls: SpawnCall[] = [];

    buildCBackend({
      plugin: 'demo',
      backendDir,
      binaryName: 'demod',
      entryPackage: 'src',
      target: 'mipsel',
      outDir: join(root, 'out'),
      cliRoot,
      spawn: recordingSpawn(calls),
    });

    expect(compileCall(calls)?.args).toContain(`${join(root, expected)}/src/mndw_core.cpp`);
  });

  it.each([
    {name: 'succeeds', compileStatus: 0},
    {name: 'fails', compileStatus: 1},
  ])('removes its local Zig cache when the build $name and passes the global cache through', ({compileStatus}) => {
    const {root, cliRoot, backendDir} = fixture({workspaceCore: CORE_FILES});
    const globalCache = join(root, 'zig-global');

    mkdirSync(globalCache);
    vi.stubEnv('ZIG_GLOBAL_CACHE_DIR', globalCache);

    const calls: SpawnCall[] = [];
    const build = (): unknown =>
      buildCBackend({
        plugin: 'demo',
        backendDir,
        binaryName: 'demod',
        entryPackage: 'src',
        target: 'aarch64',
        outDir: join(root, 'out'),
        cliRoot,
        spawn: recordingSpawn(calls, {compileStatus}),
      });

    if (compileStatus === 0) {
      build();
    } else {
      expect(build).toThrow('C/C++ build for demo (demod) exited with status 1');
    }

    const env = compileCall(calls)?.env;

    expect(env?.ZIG_LOCAL_CACHE_DIR).toMatch(/mndw-c-build-/);
    expect(existsSync(env?.ZIG_LOCAL_CACHE_DIR ?? '')).toBe(false);
    expect(env?.ZIG_GLOBAL_CACHE_DIR).toBe(globalCache);
    expect(existsSync(globalCache)).toBe(true);
  });
});
