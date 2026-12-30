import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';

import {afterEach, describe, expect, test, vi} from 'vitest';

const packPluginSpy = vi.hoisted(() => vi.fn());
const runDevSpy = vi.hoisted(() => vi.fn());
const buildBackendSpy = vi.hoisted(() => vi.fn());
const zipPluginTargetsSpy = vi.hoisted(() => vi.fn());
const runTestBackendSpy = vi.hoisted(() => vi.fn());

vi.mock('./pack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pack.js')>();

  return {...actual, packPlugin: packPluginSpy};
});

vi.mock('./dev.js', () => ({runDev: runDevSpy}));

vi.mock('./zip.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./zip.js')>();

  return {...actual, zipPluginTargets: zipPluginTargetsSpy};
});

vi.mock('./test-backend.js', () => ({runTestBackend: runTestBackendSpy}));

vi.mock('./backend-build-run.js', () => ({runBuildBackendCommand: buildBackendSpy}));

import {createProgram} from './index.js';
import {runProcess} from './test-process.js';

interface ExecutionResult {
  readonly stderr: string;
  readonly stdout: string;
}

interface CliResult {
  readonly status: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_ROOT = resolve(WORKSPACE_ROOT, 'tooling/cli');
const temporaryDirectories: string[] = [];
const skipSlowTests = process.env.MNDW_SKIP_SLOW_TESTS === '1';

function createPluginDirectory(manifest: string): string {
  const pluginDir = mkdtempSync(resolve(tmpdir(), 'mndw-cli-command-'));

  temporaryDirectories.push(pluginDir);
  writeFileSync(resolve(pluginDir, 'manifest.json'), manifest);

  return pluginDir;
}

function createLocalizedPluginDirectory(): string {
  const pluginDir = createPluginDirectory(JSON.stringify({
    manifestVersion: 1,
    name: 'localized-command-plugin',
    version: '0.1.0',
    type: 'widget',
    label: 'Localized Command Plugin',
    entry: 'index.js',
    size: {w: 3, h: 2},
    i18n: {
      defaultLocale: 'en',
      locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
    },
  }));

  mkdirSync(resolve(pluginDir, 'src'));
  writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
  mkdirSync(resolve(pluginDir, 'i18n'));
  writeFileSync(resolve(pluginDir, 'i18n/en.json'), '{"title":"Title"}');
  writeFileSync(resolve(pluginDir, 'i18n/ru.json'), '{"title":"Заголовок","extra":"Extra"}');

  return pluginDir;
}

const VALID_MANIFEST = JSON.stringify({
  manifestVersion: 1,
  name: 'source-entry-plugin',
  version: '0.1.0',
  type: 'page',
  label: 'Source Entry Plugin',
  route: '/source-entry',
  entry: 'index.js',
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }

  packPluginSpy.mockReset();
  buildBackendSpy.mockReset();
  zipPluginTargetsSpy.mockReset();
  runTestBackendSpy.mockReset();

  process.exitCode = undefined;
});

function expectExpectedError(result: CliResult, message: string, path: string): void {
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(message);
  expect(result.stderr).toContain(path);
  expect(result.stderr).not.toMatch(/\bat\s+.+\(.+\.ts:\d+:\d+\)/);
}

async function runPnpm(args: string[]): Promise<string> {
  const result = await runProcess('pnpm', args, {cwd: WORKSPACE_ROOT});

  if (result.status !== 0) {
    throw new Error(`${result.stdout}\n${result.stderr}`);
  }

  return result.stdout;
}

async function runCli(args: string[]): Promise<CliResult> {
  return runProcess('pnpm', ['exec', 'mndw', ...args], {cwd: WORKSPACE_ROOT});
}

async function runCliFrom(cwd: string, args: string[]): Promise<CliResult> {
  return runProcess(
    resolve(WORKSPACE_ROOT, 'node_modules/.bin/tsx'),
    [resolve(CLI_ROOT, 'src/index.ts'), ...args],
    {cwd},
  );
}

function execute(args: string[]): {result: ExecutionResult; run: Promise<unknown>} {
  let stdout = '';
  let stderr = '';
  const program = createProgram();

  for (const command of [program, ...program.commands]) {
    command.configureOutput({
      writeErr: (message: string): void => {
        stderr += message;
      },
      writeOut: (message: string): void => {
        stdout += message;
      },
    });
    command.exitOverride();
  }

  return {
    result: {get stderr() {
      return stderr;
    }, get stdout() {
      return stdout;
    }},
    run: program.parseAsync(['node', 'mndw', ...args], {from: 'node'}),
  };
}

describe('createProgram', () => {
  test('creates mndw program with the implemented commands', () => {
    const program = createProgram();

    expect(program.name()).toBe('mndw');
    expect(program.commands.map((command) => command.name())).toEqual([
      'create',
      'dev',
      'test-backend',
      'validate',
      'pack',
      'zip',
      'build-backend',
      'repo',
    ]);
  });

  test('lists repository keygen and verify in repo help', async () => {
    const execution = execute(['repo', '--help']);

    await expect(execution.run).rejects.toMatchObject({code: 'commander.helpDisplayed', exitCode: 0});
    expect(execution.result.stdout).toContain('keygen');
    expect(execution.result.stdout).toContain('verify [options] <folder-or-address>');
  });

  describe('test-backend', () => {
    const RUN_ARGS = ['test-backend', 'plugin', '--scenario', 's.json'];

    test.each([
      [['--', 'node', '--test', 'x.js', '--help'], ['node', '--test', 'x.js', '--help']],
      [['--', 'mytool', '--scenario', 'other', '--daemon', 'd', '-h'], [
        'mytool',
        '--scenario',
        'other',
        '--daemon',
        'd',
        '-h',
      ]],
      [['--', '--', 'x'], ['--', 'x']],
    ])('passes everything after -- to the command: %j', async (tail, command) => {
      runTestBackendSpy.mockResolvedValue(3);

      await execute([...RUN_ARGS, '--daemon', '/opt/mndwd', ...tail]).run;

      expect(runTestBackendSpy).toHaveBeenCalledWith(
        'plugin',
        {
          scenario: 's.json',
          daemonBinary: '/opt/mndwd',
          command,
        },
      );
      expect(process.exitCode).toBe(3);
    });

    test('accepts the plugin directory after --', async () => {
      runTestBackendSpy.mockResolvedValue(0);

      await execute(['test-backend', '--scenario', 's.json', '--', 'plugin', 'node', 'x.js']).run;
      expect(runTestBackendSpy).toHaveBeenCalledWith('plugin', expect.objectContaining({command: ['node', 'x.js']}));
    });

    test('runs without a command', async () => {
      runTestBackendSpy.mockResolvedValue(0);

      await execute(RUN_ARGS).run;
      expect(runTestBackendSpy).toHaveBeenCalledWith('plugin', expect.objectContaining({command: []}));
    });

    test.each([
      [['node', 'x.js']],
      [['sh', '--daemon', 'd']],
      [['node', '--', 'x.js']],
    ])('refuses a command given without -- as the only separator: %j', async (words) => {
      await expect(execute([...RUN_ARGS, ...words]).run).rejects.toThrow(/put the command after --/);
      expect(runTestBackendSpy).not.toHaveBeenCalled();
    });
  });

  test('passes --skip-backend-build through to packPlugin', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    packPluginSpy.mockResolvedValue({manifest: {name: 'source-entry-plugin'}, outDir: pluginDir, warnings: []});

    const execution = execute(['pack', pluginDir, '--skip-backend-build']);

    await execution.run;

    expect(packPluginSpy).toHaveBeenCalledWith(pluginDir, expect.objectContaining({skipBackendBuild: true}));
  });

  test('shows and passes --fresh through to mndw dev', async () => {
    runDevSpy.mockResolvedValue(undefined);

    const help = execute(['dev', '--help']);

    await expect(help.run).rejects.toMatchObject({code: 'commander.helpDisplayed', exitCode: 0});
    expect(help.result.stdout).toContain('--fresh');
    expect(help.result.stdout).toContain('delete the data kept from earlier runs of this');

    await execute(['dev', 'plugin-dir', '--fresh']).run;

    expect(runDevSpy).toHaveBeenCalledWith('plugin-dir', expect.objectContaining({fresh: true}));
  });

  describe('zip --target', () => {
    const INSTALL_HINT = 'To install: in mndw, open Settings → Plugins → Add plugin → Install from file.\n';
    const archive = (outputPath: string, warnings: readonly string[] = []): unknown => {
      return {outputPath, pack: {manifest: {name: 'source-entry-plugin'}, warnings}};
    };

    test('passes parsed --target to zipPluginTargets', async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);

      zipPluginTargetsSpy.mockResolvedValue({archives: [archive('p-mipsel.zip')], targetIgnored: false});

      await execute(['zip', pluginDir, '--target', 'mipsel']).run;

      expect(zipPluginTargetsSpy).toHaveBeenCalledWith(pluginDir, expect.objectContaining({targets: ['mipsel']}));
    });

    test('expands --target all and prints one line per archive', async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);
      const names = ['p-aarch64.zip', 'p-mips.zip', 'p-mipsel.zip'];
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      zipPluginTargetsSpy.mockResolvedValue({archives: names.map((name) => archive(name)), targetIgnored: false});

      try {
        await execute(['zip', pluginDir, '--target', 'all']).run;

        const lines = write.mock.calls.map(([chunk]) => String(chunk));

        expect(zipPluginTargetsSpy).toHaveBeenCalledWith(
          pluginDir,
          expect.objectContaining({targets: ['aarch64', 'mips', 'mipsel']}),
        );
        expect(lines).toEqual([...names.map((name) => `Zipped source-entry-plugin → ${name}\n`), INSTALL_HINT]);
      } finally {
        write.mockRestore();
      }
    });

    test('omits targets when --target is absent', async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);

      zipPluginTargetsSpy.mockResolvedValue({archives: [archive('p.zip')], targetIgnored: false});

      await execute(['zip', pluginDir]).run;

      expect(zipPluginTargetsSpy).toHaveBeenCalledWith(pluginDir, expect.objectContaining({targets: undefined}));
    });

    test('rejects an unknown --target before zipping', async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);

      await expect(execute(['zip', pluginDir, '--target', 'arm']).run).rejects.toThrow(
        'unknown --target "arm": expected mipsel, mips, aarch64, or all',
      );
      expect(zipPluginTargetsSpy).not.toHaveBeenCalled();
    });

    test('prints a note when the target is ignored', async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

      zipPluginTargetsSpy.mockResolvedValue({archives: [archive('p.zip')], targetIgnored: true});

      try {
        await execute(['zip', pluginDir, '--target', 'mipsel']).run;

        expect(write.mock.calls.map(([chunk]) => String(chunk))[0]).toBe(
          'Note: --target ignored: source-entry-plugin has no backend build script\n',
        );
      } finally {
        write.mockRestore();
      }
    });

    test('prints pack warnings once before the archive lines', async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);
      const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      const warning = 'src/index.ts uses eval or new Function: mndw blocks it in the browser. '
        + 'If the plugin runs this code, it will fail.';

      zipPluginTargetsSpy.mockResolvedValue({
        archives: [archive('p-aarch64.zip', [warning]), archive('p-mips.zip', [warning])],
        targetIgnored: false,
      });

      try {
        await execute(['zip', pluginDir]).run;

        expect(write.mock.calls.map(([chunk]) => String(chunk))).toEqual([
          `Warning: ${warning}\n`,
          'Zipped source-entry-plugin → p-aarch64.zip\n',
          'Zipped source-entry-plugin → p-mips.zip\n',
          INSTALL_HINT,
        ]);
      } finally {
        write.mockRestore();
      }
    });
  });

  test('registers the build-backend command', () => {
    const command = createProgram().commands.find((entry) => entry.name() === 'build-backend');

    expect(command).toBeDefined();
    expect(command?.name()).toBe('build-backend');
    expect(command?.helpInformation()).toContain('[plugin-dir]');
  });

  test('build-backend resolves an optional plugin directory from cwd', async () => {
    const execution = execute(['build-backend', '../plugins/examples/hello-widget']);

    await execution.run;

    expect(buildBackendSpy).toHaveBeenCalledWith({
      pluginDir: resolve(process.cwd(), '../plugins/examples/hello-widget'),
      args: [],
    });
  });

  test('build-backend defaults its plugin directory to cwd', async () => {
    const execution = execute(['build-backend']);

    await execution.run;

    expect(buildBackendSpy).toHaveBeenCalledWith({pluginDir: process.cwd(), args: []});
  });

  test.each([
    {
      name: 'forwards flags without a directory',
      argv: ['--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
      expectedPluginDir: process.cwd(),
      expectedArgs: ['--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
    },
    {
      name: 'forwards flags with a directory',
      argv: ['/tmp/plugin', '--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
      expectedPluginDir: '/tmp/plugin',
      expectedArgs: ['--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
    },
    {
      name: 'forwards flags after -- without a directory',
      argv: ['--', '--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
      expectedPluginDir: process.cwd(),
      expectedArgs: ['--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
    },
    {
      name: 'forwards flags after -- with a directory',
      argv: ['/tmp/plugin', '--', '--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
      expectedPluginDir: '/tmp/plugin',
      expectedArgs: ['--target', 'linux-mipsle', '--out-dir', '/tmp/backend-out'],
    },
  ])('build-backend $name', async ({argv, expectedPluginDir, expectedArgs}) => {
    const execution = execute(['build-backend', ...argv]);

    await execution.run;

    expect(buildBackendSpy).toHaveBeenCalledWith({
      pluginDir: resolve(process.cwd(), expectedPluginDir),
      args: expectedArgs,
    });
  });

  test('documents device URL and UI port options while hiding compatibility flags', () => {
    const command = createProgram().commands.find((entry) => entry.name() === 'dev');
    const options = command?.options ?? [];

    expect(options.map((option) => option.long)).toContain('--addr');
    expect(options.map((option) => option.long)).toContain('--host-device');
    expect(options.map((option) => option.long)).toContain('--ui-port');
    expect(options.map((option) => option.long)).toContain('--prebuilt-host');
    expect(options.find((option) => option.long === '--addr')?.description).toContain('device');
    expect(options.find((option) => option.long === '--host-device')?.hidden).toBe(true);
    expect(options.find((option) => option.long === '--prebuilt-host')?.hidden).toBe(true);
    expect(options.find((option) => option.long === '--ui-port')?.defaultValue).toBe(5173);
    expect(options.find((option) => option.long === '--ssh')?.flags).toBe('--ssh <user@router[:port]>');
    expect(options.find((option) => option.long === '--record')?.flags).toBe('--record <program>');
  });

  test('prints help', async () => {
    const execution = execute(['--help']);

    await expect(execution.run).rejects.toMatchObject({code: 'commander.helpDisplayed', exitCode: 0});
    expect(execution.result.stdout).toContain('Usage: mndw');
    expect(execution.result.stdout).toContain('validate [options] <plugin-dir>');
    expect(execution.result.stderr).toBe('');
  });

  test('reports unknown command cleanly', async () => {
    const execution = execute(['unknown']);

    await expect(execution.run).rejects.toMatchObject({code: 'commander.unknownCommand', exitCode: 1});
    expect(execution.result.stderr).toContain('error: unknown command \'unknown\'');
  });

  test('reports missing validate plugin directory cleanly', async () => {
    const execution = execute(['validate']);

    await expect(execution.run).rejects.toMatchObject({code: 'commander.missingArgument', exitCode: 1});
    expect(execution.result.stderr).toContain('error: missing required argument \'plugin-dir\'');
  });

  test('validates plugin manifest and prints its name and resolved path', async () => {
    const pluginDir = 'plugins/builtin/clock-widget';
    const result = await runCli(['validate', pluginDir]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('clock-widget');
    expect(result.stdout).toContain(resolve(WORKSPACE_ROOT, pluginDir));
  });

  test('validate stops with a sentence when the icon file is missing', async () => {
    const pluginDir = createPluginDirectory(JSON.stringify({
      ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
      icon: 'assets/icon.svg',
    }));

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');

    const result = await runCli(['validate', pluginDir]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Icon "assets/icon.svg" (the "icon" of manifest.json) is missing');
    expect(result.stderr).toContain('remove "icon" from manifest.json');
  });

  test('validate warns when the project builds with an SDK that has no icon field, and still succeeds', async () => {
    const pluginDir = createPluginDirectory(JSON.stringify({
      ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
      icon: 'icon.svg',
    }));

    writeFileSync(
      resolve(pluginDir, 'icon.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24z"/></svg>',
    );
    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    mkdirSync(resolve(pluginDir, 'node_modules/@mndw/sdk'), {recursive: true});
    writeFileSync(
      resolve(pluginDir, 'node_modules/@mndw/sdk/package.json'),
      JSON.stringify({name: '@mndw/sdk', version: '0.8.3'}),
    );

    const result = await runCli(['validate', pluginDir]);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(
      'Warning: manifest.json names an icon, but this project builds with @mndw/sdk 0.8.3',
    );
  });

  test('validate stops with a sentence when the icon file is refused', async () => {
    const pluginDir = createPluginDirectory(JSON.stringify({
      ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
      icon: 'icon.svg',
    }));

    writeFileSync(resolve(pluginDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>');
    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');

    const result = await runCli(['validate', pluginDir]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Icon "icon.svg" (the "icon" of manifest.json) needs a viewBox');
  });

  test.skipIf(skipSlowTests)('prints catalog parity warnings during validation', async () => {
    const pluginDir = createLocalizedPluginDirectory();
    const result = await runCli(['validate', pluginDir]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(
      'Warning: localized-command-plugin locale ru has extra key extra not present in en',
    );
    expect(result.stdout).toContain('Validated localized-command-plugin');
  });

  test.skipIf(skipSlowTests)('prints host service warnings and still succeeds, also with --strict', async () => {
    const pluginDir = createPluginDirectory(JSON.stringify({
      ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
      capabilities: ['exec:*'],
      backend: {
        kind: 'service',
        protocolVersion: 1,
        runtime: 'embedded-lua',
        hostServices: {core: 2, dns: 1},
        command: 'backend/main.lua',
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
      },
    }));

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');

    for (const args of [['validate', pluginDir], ['validate', '--strict', pluginDir]]) {
      const result = await runCli(args);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain(
        'Warning: backend.hostServices asks for "core" version 2; this mndw version knows version 1',
      );
      expect(result.stdout).toContain('Warning: backend.hostServices names "dns"');
      expect(result.stdout).toContain('Warning: capability "exec:*" lets the plugin run any program');
      expect(result.stdout).toContain('Validated source-entry-plugin');
    }
  });

  test.skipIf(skipSlowTests)(
    'warns when native-guest requests a service version outside the Nim SDK table',
    async () => {
      const pluginDir = createPluginDirectory(JSON.stringify({
        ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
        backend: {
          kind: 'service',
          protocolVersion: 1,
          runtime: 'native-guest',
          hostServices: {process: 2},
          command: 'backend/server',
          routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
        },
      }));

      mkdirSync(resolve(pluginDir, 'src'));
      writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');

      const result = await runCli(['validate', pluginDir]);

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(result.stdout).toContain(
        'Warning: backend.hostServices asks for "process" version 2; the Nim SDK service table has version 1',
      );
      expect(result.stdout).toContain('Validated source-entry-plugin');
    },
  );

  test.skipIf(skipSlowTests)(
    'builds source styles in memory and ignores a stale dist CSS file',
    async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);

      mkdirSync(resolve(pluginDir, 'src'));
      mkdirSync(resolve(pluginDir, 'dist'));
      writeFileSync(resolve(pluginDir, 'src/index.ts'), 'import \'./index.css\';\nexport {}');
      writeFileSync(resolve(pluginDir, 'src/index.css'), '.source-entry-plugin { color: red } body { margin: 0 }');
      writeFileSync(resolve(pluginDir, 'dist/index.css'), '.source-entry-plugin { color: black }');

      const result = await runCli(['validate', pluginDir]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('Warning: CSS selector "body" is not scoped under .source-entry-plugin');
      expect(result.stdout).toContain('Validated source-entry-plugin');
      expect(result.stdout).toContain('(styles checked)');
    },
  );

  test.skipIf(skipSlowTests)('warns about a risky removal script and still exits 0', async () => {
    const pluginDir = createPluginDirectory(JSON.stringify({
      ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
      backend: {kind: 'exec', removeCommand: 'backend/remove.sh'},
    }));

    mkdirSync(resolve(pluginDir, 'src'));
    mkdirSync(resolve(pluginDir, 'backend'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(resolve(pluginDir, 'backend/remove.sh'), '#!/bin/sh\nrm -rf "$DIR/"*\n');

    const result = await runCli(['validate', pluginDir]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Warning: backend/remove.sh, line 2: recursive "rm"');
    expect(result.stdout).toContain('Warning: backend/remove.sh: "set -u" is not turned on');
    expect(result.stdout).toContain('Validated source-entry-plugin');
  });

  test.skipIf(skipSlowTests)('warns about blocked scripts and still exits 0', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export const run = (code: string) => eval(code);');

    const result = await runCli(['validate', pluginDir]);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(
      'Warning: src/index.ts uses eval or new Function: mndw blocks it in the browser.',
    );
    expect(result.stdout).toContain('Validated source-entry-plugin');
  });

  test.skipIf(skipSlowTests)(
    'reports a build failure after the catalog warnings and without a stack trace',
    async () => {
      const pluginDir = createLocalizedPluginDirectory();

      writeFileSync(resolve(pluginDir, 'src/index.ts'), 'import \'./missing.js\';\nexport {}');

      const result = await runCli(['validate', pluginDir]);

      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain(
        'Warning: localized-command-plugin locale ru has extra key extra not present in en',
      );
      expect(result.stderr).toContain('Build failed:');
      expect(result.stderr).toContain('src/index.ts');
      expect(result.stderr).toContain('Could not resolve "./missing.js"');
      expect(result.stderr).not.toContain('failureErrorWithLog');
      expect(result.stderr).not.toMatch(/\bat\s+.+\(.+\.ts:\d+:\d+\)/);
    },
  );

  test.skipIf(skipSlowTests)(
    'reports no styles without reading a stale dist CSS file',
    async () => {
      const pluginDir = createPluginDirectory(VALID_MANIFEST);

      mkdirSync(resolve(pluginDir, 'src'));
      mkdirSync(resolve(pluginDir, 'dist'));
      writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
      writeFileSync(resolve(pluginDir, 'dist/index.css'), 'body { margin: 0 }');

      const result = await runCli(['validate', pluginDir]);

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain('CSS selector');
      expect(result.stdout).not.toContain('Warning:');
      expect(result.stdout).toContain('(no styles)');
    },
  );

  test.skipIf(skipSlowTests)('honors package mndw CSS selector allowlist metadata', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'import \'./index.css\';\nexport {}');
    writeFileSync(
      resolve(pluginDir, 'src/index.css'),
      '.source-entry-plugin { color: red } .vendor-chart { color: blue }',
    );
    writeFileSync(
      resolve(pluginDir, 'package.json'),
      JSON.stringify({mndw: {cssSelectorAllowlist: ['.vendor-chart']}}),
    );

    const result = await runCli(['validate', pluginDir]);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('CSS selector');
  });

  test.skipIf(skipSlowTests)('fails validation for a wrong package mndw type', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(
      resolve(pluginDir, 'package.json'),
      JSON.stringify({mndw: {cssSelectorAllowlist: '.vendor-chart'}}),
    );

    const result = await runCli(['validate', pluginDir]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('cssSelectorAllowlist');
    expect(result.stderr).toContain('expected array');
  });

  test.skipIf(skipSlowTests)('fails validation for an unknown package mndw key', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(
      resolve(pluginDir, 'package.json'),
      JSON.stringify({mndw: {cssSelectorAllowlistt: ['.vendor-chart']}}),
    );

    const result = await runCli(['validate', pluginDir]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('unknown key "cssSelectorAllowlistt"');
  });

  test('scaffolds, packs, and validates CSS under the manifest name', async () => {
    const root = mkdtempSync(resolve(tmpdir(), 'mndw-template-css-scope-'));

    temporaryDirectories.push(root);

    const pluginDir = resolve(root, 'scope-smoke');

    const created = await runCli([
      'create',
      'scope-smoke',
      '--framework',
      'vanilla',
      '--out',
      pluginDir,
      '--no-install',
    ]);

    expect(created.status).toBe(0);

    const packed = await runCli(['pack', pluginDir]);

    expect(packed.status).toBe(0);

    const validated = await runCli(['validate', pluginDir]);

    expect(validated.status).toBe(0);
    expect(validated.stdout).toContain('Validated scope-smoke');
    expect(validated.stdout).toContain('(styles checked)');
    expect(validated.stdout).not.toContain('CSS selector');
  }, 60_000);

  test.skipIf(skipSlowTests)('fails catalog parity validation in strict mode', async () => {
    const pluginDir = createLocalizedPluginDirectory();
    const result = await runCli(['validate', pluginDir, '--strict']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('localized-command-plugin locale ru has extra key extra not present in en');
    expect(result.stdout).not.toContain('Validated localized-command-plugin');
  });

  test.skipIf(skipSlowTests)('exits nonzero without a stack trace for expected validation errors', async () => {
    const result = await runCli(['validate', 'missing-plugin']);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(resolve(WORKSPACE_ROOT, 'missing-plugin'));
    expect(result.stderr).not.toMatch(/\bat\s+.+\(.+\.ts:\d+:\d+\)/);
  });

  test.skipIf(skipSlowTests)(
    'reports a file plugin directory as a manifest read error without a stack trace',
    async () => {
      const directory = mkdtempSync(resolve(tmpdir(), 'mndw-cli-file-'));

      temporaryDirectories.push(directory);

      const pluginPath = resolve(directory, 'not-a-plugin-directory');

      writeFileSync(pluginPath, 'not a directory');

      const result = await runCli(['validate', pluginPath]);

      expectExpectedError(result, 'Failed to read manifest', resolve(pluginPath, 'manifest.json'));
    },
  );

  test.skipIf(skipSlowTests)('reports missing source entry for a valid manifest without a stack trace', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);
    const result = await runCli(['validate', pluginDir]);

    expectExpectedError(result, 'Missing source entry', resolve(pluginDir, 'src/index.ts'));
  });

  test.skipIf(skipSlowTests)('reports missing configured production entry without a stack trace', async () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(
      resolve(pluginDir, 'package.json'),
      JSON.stringify({mndw: {productionEntry: 'src/index.prod.ts'}}),
    );

    const result = await runCli(['validate', pluginDir]);

    expectExpectedError(result, 'Missing production entry', resolve(pluginDir, 'src/index.prod.ts'));
  });

  test.skipIf(skipSlowTests)('reports malformed manifest JSON without a stack trace', async () => {
    const pluginDir = createPluginDirectory('{');
    const result = await runCli(['validate', pluginDir]);

    expectExpectedError(result, 'Failed to parse manifest', resolve(pluginDir, 'manifest.json'));
  });

  test.skipIf(skipSlowTests)('reports SDK-invalid manifest with its path and no stack trace', async () => {
    const pluginDir = createPluginDirectory(JSON.stringify({manifestVersion: 1, name: 'broken-plugin'}));
    const result = await runCli(['validate', pluginDir]);

    expectExpectedError(result, 'Invalid manifest for "broken-plugin"', resolve(pluginDir, 'manifest.json'));
  });

  test.skipIf(skipSlowTests)('resolves relative plugin directories from child process working directory', async () => {
    const cwd = mkdtempSync(resolve(tmpdir(), 'mndw-cli-cwd-'));

    temporaryDirectories.push(cwd);

    const pluginDir = resolve(cwd, 'plugin');

    mkdirSync(pluginDir);
    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(
      resolve(pluginDir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        name: 'cwd-plugin',
        version: '0.1.0',
        type: 'page',
        label: 'CWD Plugin',
        route: '/cwd',
        entry: 'index.js',
      }),
    );

    const result = await runCliFrom(cwd, ['validate', 'plugin']);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain(resolve(pluginDir, 'manifest.json'));
  });

  test.skipIf(skipSlowTests)('create --framework vue scaffolds a Vue plugin end to end', async () => {
    const workdir = mkdtempSync(resolve(tmpdir(), 'mndw-cli-create-vue-'));

    temporaryDirectories.push(workdir);

    const result = await runCliFrom(workdir, ['create', 'vue-cmd', '--framework', 'vue', '--no-install']);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain('(vue)');
    expect(existsSync(resolve(workdir, 'vue-cmd', 'src', 'App.vue'))).toBe(true);
  });

  test.skipIf(skipSlowTests)('create --framework angular scaffolds an Angular plugin end to end', async () => {
    const workdir = mkdtempSync(resolve(tmpdir(), 'mndw-cli-create-ng-'));

    temporaryDirectories.push(workdir);

    const result = await runCliFrom(workdir, ['create', 'ng-cmd', '--framework', 'angular', '--no-install']);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain('(angular)');
    expect(existsSync(resolve(workdir, 'ng-cmd', 'src', 'app.component.ts'))).toBe(true);
  });

  test.skipIf(skipSlowTests)('reports Angular component styles as not checked', async () => {
    const workdir = mkdtempSync(resolve(tmpdir(), 'mndw-cli-validate-ng-'));

    temporaryDirectories.push(workdir);

    const created = await runCliFrom(workdir, ['create', 'ng-styles', '--framework', 'angular', '--no-install']);

    expect(created.status, `${created.stderr}\n${created.stdout}`).toBe(0);

    const result = await runCliFrom(workdir, ['validate', 'ng-styles']);

    expect(result.status, `${result.stderr}\n${result.stdout}`).toBe(0);
    expect(result.stdout).toContain('(component styles not checked)');
  });

  test.skipIf(skipSlowTests)('create --backend go forwards the backend option to the Go scaffold', async () => {
    const outDir = mkdtempSync(resolve(CLI_ROOT, '.mndw-cli-go-'));

    temporaryDirectories.push(outDir);

    const result = await runCliFrom(
      WORKSPACE_ROOT,
      [
        'create',
        'go-cmd',
        '--backend',
        'go',
        '--framework',
        'vanilla',
        '--type',
        'page',
        '--out',
        outDir,
      ],
    );

    expect(result.status).toBe(0);
    expect(existsSync(resolve(outDir, 'backend', 'cmd', 'go-cmdd', 'main.go'))).toBe(true);
  });

  test.skipIf(skipSlowTests)('create --help lists all framework options', async () => {
    const result = await runCliFrom(WORKSPACE_ROOT, ['create', '--help']);

    expect(result.stdout).toContain('vanilla|svelte|vue|angular');
    expect(result.stdout).toContain('--no-install');
  });
});

describe('CLI workspace integration', () => {
  test('declares Node types directly', () => {
    const packageJson = JSON.parse(
      readFileSync(resolve(WORKSPACE_ROOT, 'tooling/cli/package.json'), 'utf8'),
    ) as {devDependencies?: Record<string, string>};

    expect(packageJson.devDependencies?.['@types/node']).toBeDefined();
  });

  test.skipIf(skipSlowTests)('invokes mndw through pnpm exec', async () => {
    const output = await runPnpm(['--filter', '@mndw/cli', 'exec', 'mndw', '--help']);

    expect(output).toContain('Usage: mndw');
  });

  test.skipIf(skipSlowTests)('invokes linked mndw through root pnpm exec', async () => {
    const output = await runPnpm(['exec', 'mndw', '--help']);

    expect(output).toContain('Usage: mndw');
  });

  test('type checks without emitting files', async () => {
    await expect(runPnpm(['--filter', '@mndw/cli', 'check'])).resolves.toBeDefined();
  });
});
