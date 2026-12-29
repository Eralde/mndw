import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {CliError} from './errors.js';
import {type GoBuildSpawn} from './go-backend-build.js';
import {type NimBuildSpawn} from './nim-backend-build.js';
import {type BuildSpawn} from './zig-toolchain.js';
import {parseBackendBuildArgs, readBackendBuildConfig, runBuildBackendCommand} from './backend-build-run.js';

const buildCBackendSpy = vi.hoisted(() => vi.fn());

vi.mock('./c-backend-build.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./c-backend-build.js')>();

  return {...actual, buildCBackend: buildCBackendSpy};
});

const temporaryDirectories: string[] = [];

function pluginDirectory(
  options: {name?: unknown; backend?: unknown; manifestBackend?: unknown; backendAssets?: unknown} = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), 'mndw-build-run-'));

  temporaryDirectories.push(dir);
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      name: options.name ?? 'demo',
      ...(options.manifestBackend === undefined ? {} : {backend: options.manifestBackend}),
    }),
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      mndw: {
        backendBuildScript: 'build-backend',
        backend: options.backend,
        ...(options.backendAssets === undefined ? {} : {backendAssets: options.backendAssets}),
      },
    }),
  );

  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  buildCBackendSpy.mockReset();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('parseBackendBuildArgs', () => {
  it('returns empty for no args (local host build)', () => {
    expect(parseBackendBuildArgs([])).toEqual({});
  });

  it('parses --target and --out-dir', () => {
    expect(parseBackendBuildArgs(['--target', 'aarch64', '--out-dir', '/out'])).toEqual({
      target: 'aarch64',
      outDir: '/out',
    });
  });

  it('strips a leading pnpm-forwarded "--" separator', () => {
    expect(parseBackendBuildArgs(['--', '--target', 'aarch64', '--out-dir', '/out'])).toEqual({
      target: 'aarch64',
      outDir: '/out',
    });
  });

  it('rejects --target without --out-dir', () => {
    expect(() => parseBackendBuildArgs(['--target', 'aarch64'])).toThrow(CliError);
  });

  it('rejects unknown arguments', () => {
    expect(() => parseBackendBuildArgs(['--frobnicate', 'x'])).toThrow(CliError);
  });

  it('rejects an empty output directory', () => {
    expect(() => parseBackendBuildArgs(['--target', 'aarch64', '--out-dir', ''])).toThrow(CliError);
  });

  it('rejects duplicate flags', () => {
    expect(() =>
      parseBackendBuildArgs([
        '--target',
        'aarch64',
        '--target',
        'mips',
        '--out-dir',
        '/out',
      ])
    ).toThrow(CliError);
  });
});

describe('readBackendBuildConfig', () => {
  it('refuses repeated members in manifest.json', () => {
    const dir = pluginDirectory();

    writeFileSync(join(dir, 'manifest.json'), '{"name":"first","name":"second"}');

    expect(() => readBackendBuildConfig(dir)).toThrow('manifest.json: "name" is written twice');
  });

  it('reads plugin name from manifest.json and binaryName/entryPackage from mndw.backend', () => {
    const dir = pluginDirectory({name: 'demo', backend: {binaryName: 'demod', entryPackage: './cmd/demod'}});

    expect(readBackendBuildConfig(dir)).toEqual({
      plugin: 'demo',
      binaryName: 'demod',
      entryPackage: './cmd/demod',
    });
  });

  it('derives binaryName from manifest.backend.command when package.json omits it', () => {
    const dir = pluginDirectory({
      name: 'demo',
      manifestBackend: {kind: 'service', protocolVersion: 1, command: 'backend/demod', routes: []},
      backend: {entryPackage: './cmd/demod'},
    });

    expect(readBackendBuildConfig(dir)).toEqual({
      plugin: 'demo',
      binaryName: 'demod',
      entryPackage: './cmd/demod',
    });
  });

  it('accepts an explicit binaryName that matches the manifest command', () => {
    const dir = pluginDirectory({
      name: 'demo',
      manifestBackend: {kind: 'service', protocolVersion: 1, command: 'backend/demod', routes: []},
      backend: {binaryName: 'demod', entryPackage: './cmd/demod'},
    });

    expect(readBackendBuildConfig(dir).binaryName).toBe('demod');
  });

  it('rejects an explicit binaryName that disagrees with the manifest command', () => {
    const dir = pluginDirectory({
      name: 'demo',
      manifestBackend: {kind: 'service', protocolVersion: 1, command: 'backend/demod', routes: []},
      backend: {binaryName: 'other', entryPackage: './cmd/demod'},
    });

    expect(() => readBackendBuildConfig(dir)).toThrow(
      `mndw.backend.binaryName in ${dir}/package.json is "other" but manifest.backend.command is "backend/demod"`,
    );
  });

  it('allows a wrapper command when backendAssets carries the explicit binary', () => {
    const dir = pluginDirectory({
      name: 'demo',
      manifestBackend: {kind: 'service', protocolVersion: 1, command: 'backend/start.sh', routes: []},
      backend: {binaryName: 'server', entryPackage: './cmd/server'},
      backendAssets: ['backend/server'],
    });

    expect(readBackendBuildConfig(dir).binaryName).toBe('server');
  });

  it('rejects a service command that does not name a binary under backend/', () => {
    const dir = pluginDirectory({
      name: 'demo',
      manifestBackend: {kind: 'service', protocolVersion: 1, command: 'backend/bin/server', routes: []},
      backend: {entryPackage: './cmd/server'},
    });

    expect(() => readBackendBuildConfig(dir)).toThrow(
      `manifest.backend.command in ${dir}/manifest.json must name a binary under backend/, got "backend/bin/server"`,
    );
  });

  it('rejects an unknown mndw.backend key', () => {
    const dir = pluginDirectory({
      name: 'demo',
      backend: {binaryNmae: 'demod', entryPackage: './cmd/demod'},
    });

    expect(() => readBackendBuildConfig(dir)).toThrow(/unknown key "binaryNmae"/);
  });

  it('throws a CliError when mndw.backend is missing', () => {
    const dir = pluginDirectory({name: 'demo', backend: undefined});

    expect(() => readBackendBuildConfig(dir)).toThrow(CliError);
  });

  it('throws a CliError when a backend field is empty', () => {
    const dir = pluginDirectory({name: 'demo', backend: {binaryName: '', entryPackage: './cmd/demod'}});

    expect(() => readBackendBuildConfig(dir)).toThrow(CliError);
  });

  it('throws a CliError for malformed JSON shapes', () => {
    const dir = pluginDirectory({name: 'demo', backend: {binaryName: 'demod', entryPackage: './cmd/demod'}});

    writeFileSync(join(dir, 'manifest.json'), 'null');
    expect(() => readBackendBuildConfig(dir)).toThrow(CliError);

    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({name: 'demo'}));
    writeFileSync(join(dir, 'package.json'), 'null');
    expect(() => readBackendBuildConfig(dir)).toThrow(CliError);
  });

  it('names the four languages when the language is unknown', () => {
    const dir = pluginDirectory({backend: {language: 'rust', binaryName: 'demod', entryPackage: 'src'}});

    expect(() => readBackendBuildConfig(dir)).toThrow(
      /backend\.language: Invalid option: expected one of "go"\|"nim"\|"c"\|"cpp"/,
    );
  });

  it('rejects unsafe binary and entry-package paths', () => {
    const binaryPath = pluginDirectory({
      name: 'demo',
      backend: {binaryName: '../demod', entryPackage: './cmd/demod'},
    });
    const entryPath = pluginDirectory({
      name: 'demo',
      backend: {binaryName: 'demod', entryPackage: '../cmd/demod'},
    });

    expect(() => readBackendBuildConfig(binaryPath)).toThrow(CliError);
    expect(() => readBackendBuildConfig(entryPath)).toThrow(CliError);
  });
});

describe('runBuildBackendCommand', () => {
  it('builds the host binary from ./backend when no target is given', () => {
    const dir = pluginDirectory({name: 'demo', backend: {binaryName: 'demod', entryPackage: './cmd/demod'}});
    const calls: Array<{args: string[]; cwd: string}> = [];
    const spawn: GoBuildSpawn = (_command, args, spawnOptions) => {
      calls.push({args, cwd: spawnOptions.cwd});

      return {status: 0, signal: null};
    };

    runBuildBackendCommand({pluginDir: dir, args: [], goSpawn: spawn});

    expect(calls[0]?.cwd).toBe(join(dir, 'backend'));
    expect(calls[0]?.args).toEqual([
      'build',
      '-buildvcs=false',
      '-ldflags',
      '-s -w',
      '-o',
      join(dir, 'backend', 'demod'),
      './cmd/demod',
    ]);
  });

  it('cross-builds when the pnpm-forwarded "--" args are passed through', () => {
    const dir = pluginDirectory({name: 'demo', backend: {binaryName: 'demod', entryPackage: './cmd/demod'}});
    const outDir = join(dir, 'out');
    const calls: Array<{args: string[]}> = [];
    const spawn: GoBuildSpawn = (_command, args) => {
      calls.push({args});

      return {status: 0, signal: null};
    };

    runBuildBackendCommand({
      pluginDir: dir,
      args: ['--', '--target', 'aarch64', '--out-dir', outDir],
      goSpawn: spawn,
      goLicenses: {
        buildInfo: () => 'demod: go1.27.4\n\tpath\tdemo/cmd/demod\n\tmod\tdemo\t(devel)\t\n',
        goEnvironment: () => ({goRoot: '/nonexistent', moduleCache: '/nonexistent'}),
      },
    });

    expect(calls[0]?.args).toEqual([
      'build',
      '-buildvcs=false',
      '-ldflags',
      '-s -w',
      '-o',
      join(outDir, 'demod'),
      './cmd/demod',
    ]);
  });
});

describe('runBuildBackendCommand for Nim', () => {
  it('uses the Nim backend builder when package metadata selects Nim', () => {
    const dir = pluginDirectory({
      name: 'demo',
      backend: {language: 'nim', binaryName: 'demod', entryPackage: './main.nim'},
    });
    const outDir = join(dir, 'out');
    const calls: Array<{command: string; args: string[]; env: NodeJS.ProcessEnv}> = [];

    vi.stubEnv('ZIG', 'zig');

    const spawn: NimBuildSpawn = (command, args, options) => {
      calls.push({command, args, env: options.env});

      const stdout = command === 'nim' && args[0] === '--version'
        ? 'Nim Compiler Version 2.4.2'
        : command === 'zig'
        ? '0.17.1'
        : undefined;

      return {status: 0, stdout};
    };

    runBuildBackendCommand({
      pluginDir: dir,
      args: ['--target', 'mips', '--out-dir', outDir],
      nimSpawn: spawn,
    });

    const compileCall = calls.find((call) => call.command === 'nim' && call.args[0] === 'c');

    expect(compileCall).toBeDefined();
    expect(compileCall?.args).toContain('--cpu:mips');
    expect(compileCall?.args).toContain('./main.nim');
    expect(compileCall?.env.MNDW_ZIG_TARGET).toBe('mips');
    expect(compileCall?.env.MNDW_ZIG).toBe('zig');
    expect(JSON.parse(readFileSync(join(outDir, 'backend-artifact.json'), 'utf8'))).toEqual({
      plugin: 'demo',
      target: 'mips',
      binaries: [{source: 'demod', destination: 'backend/demod'}],
    });
    expect(calls.map((call) => [call.command, call.args])).toEqual(expect.arrayContaining([
      ['nim', ['--version']],
      ['zig', ['version']],
    ]));
  });
});

describe('runBuildBackendCommand internal LTO mode for Nim', () => {
  it('passes the internal no-LTO mode through to Nim and core compilation', () => {
    const dir = pluginDirectory({
      name: 'demo',
      backend: {language: 'nim', binaryName: 'demod', entryPackage: './main.nim'},
    });
    const calls: Array<{command: string; args: string[]}> = [];

    vi.stubEnv('ZIG', 'zig');

    const spawn: NimBuildSpawn = (command, args) => {
      calls.push({command, args});

      return {
        status: 0,
        stdout: command === 'nim' && args[0] === '--version'
          ? 'Nim Compiler Version 2.4.2'
          : command === 'zig'
          ? '0.17.1'
          : undefined,
      };
    };

    runBuildBackendCommand({pluginDir: dir, args: [], lto: false, nimSpawn: spawn});

    const compileCall = calls.find((call) => call.command === 'nim' && call.args[0] === 'c');

    expect(compileCall?.args).not.toContain('--passC:-flto');
    expect(compileCall?.args).not.toContain('--passL:-flto');
    expect(calls.filter((call) => call.command === 'zig').every((call) => !call.args.includes('-flto'))).toBe(true);
  });
});

describe('runBuildBackendCommand for C and C++', () => {
  it.each(['c', 'cpp'])('uses the C and C++ backend builder for language %s', (language) => {
    const dir = pluginDirectory({backend: {language, binaryName: 'demod', entryPackage: 'src'}});
    const outDir = join(dir, 'out');
    const cSpawn: BuildSpawn = () => ({status: 0});

    runBuildBackendCommand({pluginDir: dir, args: ['--target', 'mips', '--out-dir', outDir], lto: false, cSpawn});

    expect(buildCBackendSpy).toHaveBeenCalledExactlyOnceWith({
      plugin: 'demo',
      backendDir: join(dir, 'backend'),
      binaryName: 'demod',
      entryPackage: 'src',
      target: 'mips',
      outDir,
      lto: false,
      spawn: cSpawn,
    });
  });
});

describe('runBuildBackendCommand target validation', () => {
  const okSpawn: GoBuildSpawn = () => ({status: 0, signal: null});

  it('rejects an unknown --target before spawning', () => {
    const dir = pluginDirectory({name: 'demo', backend: {binaryName: 'demod', entryPackage: './cmd/demod'}});

    expect(() =>
      runBuildBackendCommand({pluginDir: dir, args: ['--target', 'not-a-target', '--out-dir', '/out'],
        goSpawn: okSpawn})
    ).toThrow(CliError);
  });
});
