#!/usr/bin/env tsx

import {Command, Option} from 'commander';
import {resolve} from 'node:path';

import {ManifestValidationError} from '@mndw/sdk-internal';

import {type BackendStarter, create} from './create.js';
import {runDev} from './dev.js';
import {CliError} from './errors.js';
import {ZIP_TARGET_CHOICES, parseZipTargets} from './go-target.js';
import {validatePluginCatalogs} from './i18n-validator.js';
import {validateRemoveCommandSource} from './remove-command.js';
import {validatePluginCss} from './css-scope-validator.js';
import {readManifest} from './manifest.js';
import {buildPluginStyles, packPlugin} from './pack.js';
import {iconSdkWarnings, readPluginIcon} from './plugin-icon.js';
import {resolvePluginDir} from './paths.js';
import {runBuildBackendCommand} from './backend-build-run.js';
import {runTestBackend} from './test-backend.js';
import {zipPluginTargets} from './zip.js';
import {addRepositoryCommand} from './repo/command.js';

interface CreateCommandOptions {
  readonly type?: string;
  readonly framework?: string;
  readonly out?: string;
  readonly route?: string;
  readonly label?: string;
  readonly backend?: string;
  readonly install?: boolean;
}

interface DevCommandOptions {
  readonly daemon?: string;
  readonly port?: number;
  readonly addr?: string;
  readonly hostDevice?: string;
  readonly uiPort?: number;
  readonly prebuiltHost?: boolean;
  readonly fresh?: boolean;
  readonly ssh?: string;
  readonly record?: string;
}

interface TestBackendCommandOptions {
  readonly scenario: string;
  readonly daemon?: string;
}

interface ValidateCommandOptions {
  readonly strict?: boolean;
}

/** Printed once after the archives: the person who just built a ZIP wants to know where it goes in the dashboard. */
const ZIP_INSTALL_HINT = 'To install: in mndw, open Settings → Plugins → Add plugin → Install from file.\n';

/** Rewrites an SDK manifest-validation failure into a CLI error naming the offending manifest path. */
function rethrowManifestError(pluginDir: string, error: unknown): never {
  if (error instanceof ManifestValidationError) {
    throw new CliError(
      `Invalid manifest at ${resolve(resolvePluginDir(pluginDir), 'manifest.json')}: ${error.message}`,
    );
  }

  throw error;
}

const sameWords = (a: readonly string[], b: readonly string[]): boolean => {
  return a.length === b.length && a.every((word, index) => word === b[index]);
};

/**
 * Commander reads options anywhere among the operands until it sees `--`, so a command typed without it would lose
 * `--help`, `--daemon` or `--scenario` to the CLI. The command must be exactly what follows the first `--` (less
 * the plugin directory, when that came after it too).
 */
function requireCommandAfterDashes(command: readonly string[], rawArgs: readonly string[]): void {
  if (command.length === 0) {
    return;
  }

  const dashes = rawArgs.indexOf('--');
  const tail = dashes === -1 ? [] : rawArgs.slice(dashes + 1);

  if (!sameWords(command, tail) && !sameWords(command, tail.slice(1))) {
    throw new CliError(
      'mndw test-backend: put the command after --: '
        + 'mndw test-backend <plugin-dir> --scenario <file> -- <command> [args...]',
    );
  }
}

export function createProgram(): Command {
  const program = new Command();

  program.name('mndw');

  program
    .command('create <name>')
    .option('--type <type>', 'plugin type: widget|page', 'widget')
    .option('--framework <framework>', 'UI framework: vanilla|svelte|vue|angular')
    .option('--out <dir>', 'output directory (default: ./<name>)')
    .option('--route <route>', 'page route (page type only; default /<name>)')
    .option('--label <label>', 'human-readable label (default derived from name)')
    .option('--backend <runtime>', 'include a backend starter ("sh", "go", "cpp", "c", "lua" or "nim")')
    .option('--no-install', 'skip dependency installation')
    .action(async (name: string, options: CreateCommandOptions) => {
      const outDir = resolve(process.cwd(), options.out ?? name);
      const result = await create({
        name,
        outDir,
        type: options.type as 'widget' | 'page' | undefined,
        framework: options.framework as 'vanilla' | 'svelte' | 'vue' | 'angular' | undefined,
        route: options.route,
        label: options.label,
        backend: options.backend as BackendStarter | undefined,
        noInstall: options.install === false,
      });

      process.stdout.write(
        `Created ${result.plan.type} plugin ${result.plan.name} (${result.plan.framework}) → ${result.outDir}\n`,
      );
    });

  program
    .command('dev <plugin-dir>')
    .description('run a local daemon + host that load the plugin from source with HMR')
    .option('--daemon <binary>', 'path to a prebuilt mndwd binary (required outside a source checkout)')
    .option('--port <port>', 'local daemon port (default 9090)', (value) => Number.parseInt(value, 10))
    .option('--addr <device>', 'Keenetic device IP, host[:port], or http(s) URL')
    .addOption(new Option('--host-device <url>', 'compatibility alias for --addr').hideHelp())
    .option('--ui-port <port>', 'local UI dev-server port', (value) => Number.parseInt(value, 10), 5173)
    .addOption(new Option('--prebuilt-host', 'use the packaged dev host').hideHelp())
    .option('--ssh <user@router[:port]>', 'run the backend\'s system programs on the router (needs key-based SSH)')
    .option('--record <program>', 'with --ssh, save each run of <program> as a scenario in test/scenarios/')
    .option('--fresh', 'delete the data kept from earlier runs of this plugin first')
    .action(async (pluginDir: string, options: DevCommandOptions) => {
      if (options.addr !== undefined && options.hostDevice !== undefined && options.addr !== options.hostDevice) {
        throw new CliError('--addr and --host-device cannot be used with different values');
      }

      await runDev(
        pluginDir,
        {
          daemonBinary: options.daemon,
          port: options.port,
          addr: options.addr ?? options.hostDevice,
          uiPort: options.uiPort,
          prebuiltHost: options.prebuiltHost,
          fresh: options.fresh,
          ssh: options.ssh,
          record: options.record,
        },
      );
    });

  program
    .command('test-backend <plugin-dir> [command...]')
    .description(
      'run a hosted backend under the test host (scripted programs, fake clock); put a command after -- to run it against the host socket',
    )
    .requiredOption('--scenario <file>', 'scenario file for the test host')
    .option('--daemon <binary>', 'path to a prebuilt mndwd binary (default: MNDW_DAEMON_BINARY, then the shipped one)')
    .action(async (pluginDir: string, command: string[], options: TestBackendCommandOptions, cmd: Command) => {
      requireCommandAfterDashes(command, (cmd.parent as {rawArgs?: string[]} | null)?.rawArgs ?? []);

      process.exitCode = await runTestBackend(
        pluginDir,
        {
          scenario: options.scenario,
          daemonBinary: options.daemon,
          command,
        },
      );
    });

  program
    .command('validate <plugin-dir>')
    .option('--strict', 'treat catalog key-parity warnings as errors')
    .action(async (pluginDir: string, options: ValidateCommandOptions) => {
      let result;

      try {
        result = readManifest(pluginDir);
      } catch (error) {
        rethrowManifestError(pluginDir, error);
      }

      const removeWarnings = validateRemoveCommandSource(resolvePluginDir(pluginDir), result.manifest);

      const catalogWarnings = validatePluginCatalogs(
        resolvePluginDir(pluginDir),
        result.manifest,
        {
          strict: options.strict === true,
        },
      );

      // A missing or refused icon is an error here, as it is in `pack`: the device would refuse the archive.
      readPluginIcon(resolvePluginDir(pluginDir), result.manifest);

      const iconWarnings = iconSdkWarnings(resolvePluginDir(pluginDir), result.manifest);

      for (const warning of [...result.warnings, ...removeWarnings, ...catalogWarnings, ...iconWarnings]) {
        process.stdout.write(`Warning: ${warning}\n`);
      }

      const styles = await buildPluginStyles(pluginDir);

      for (const warning of validatePluginCss(resolvePluginDir(pluginDir), result.manifest.name, styles.css)) {
        process.stdout.write(`Warning: ${warning}\n`);
      }

      for (
        const warning of [
          ...styles.compilerWarnings,
          ...styles.importWarnings,
          ...styles.workerWarnings,
          ...styles.scriptWarnings,
        ]
      ) {
        process.stdout.write(`Warning: ${warning}\n`);
      }

      const styleStatus = styles.framework === 'angular'
        ? 'component styles not checked'
        : styles.css === undefined
        ? 'no styles'
        : 'styles checked';

      process.stdout.write(`Validated ${result.manifest.name}: ${result.path} (${styleStatus})\n`);
    });

  program
    .command('pack <plugin-dir>')
    .option('--out-dir <dir>', 'output directory (default: <plugin-dir>/dist)')
    .option('--dev', 'pack the development entry instead of the configured production entry')
    .option('--skip-backend-build', 'skip package backend build hook for an already-built dev artifact')
    .action(async (pluginDir: string, options: {outDir?: string; dev?: boolean; skipBackendBuild?: boolean}) => {
      let result;

      try {
        result = await packPlugin(
          pluginDir,
          {
            outDir: options.outDir,
            development: options.dev,
            skipBackendBuild: options.skipBackendBuild,
          },
        );
      } catch (error) {
        rethrowManifestError(pluginDir, error);
      }

      for (const warning of result.warnings) {
        process.stdout.write(`Warning: ${warning}\n`);
      }

      process.stdout.write(`Packed ${result.manifest.name} (${result.framework}) → ${result.outDir}\n`);
    });

  program
    .command('zip <plugin-dir>')
    .option('--out-dir <dir>', 'pack output directory (default: <plugin-dir>/dist)')
    .option('--output <file>', 'archive destination (default: <plugin-dir>/<plugin-name>.zip)')
    .option(
      '--target <target>',
      `backend build target: ${ZIP_TARGET_CHOICES.join('|')} (required for a Go backend)`,
    )
    .action(async (pluginDir: string, options: {outDir?: string; output?: string; target?: string}) => {
      const targets = options.target === undefined ? undefined : parseZipTargets(options.target);
      let result;

      try {
        result = await zipPluginTargets(pluginDir, {outDir: options.outDir, output: options.output, targets});
      } catch (error) {
        rethrowManifestError(pluginDir, error);
      }

      if (result.targetIgnored) {
        const name = result.archives[0]?.pack.manifest.name ?? pluginDir;

        process.stdout.write(`Note: --target ignored: ${name} has no backend build script\n`);
      }

      const warnings = [
        ...new Set(result.archives.flatMap((archive) => archive.pack.warnings ?? [])),
      ];

      for (const warning of warnings) {
        process.stdout.write(`Warning: ${warning}\n`);
      }

      for (const archive of result.archives) {
        process.stdout.write(`Zipped ${archive.pack.manifest.name} → ${archive.outputPath}\n`);
      }

      process.stdout.write(ZIP_INSTALL_HINT);
    });

  program
    .command('build-backend [plugin-dir]')
    .description(
      'build a plugin\'s Go, Nim, C or C++ backend (defaults to current directory; name from manifest.json, binary/entry/language from package.json mndw.backend)',
    )
    .allowUnknownOption()
    .allowExcessArguments()
    .action((_pluginDir: string | undefined, _options: unknown, command: Command) => {
      const firstArg = command.args[0];
      const hasPluginDir = firstArg !== undefined && !firstArg.startsWith('-');

      runBuildBackendCommand({
        pluginDir: resolve(process.cwd(), hasPluginDir ? firstArg : '.'),
        args: hasPluginDir ? command.args.slice(1) : command.args,
      });
    });

  addRepositoryCommand(program);

  return program;
}

export async function run(argv: string[] = process.argv): Promise<void> {
  try {
    await createProgram().parseAsync(argv);
  } catch (error) {
    if (error instanceof CliError || error instanceof ManifestValidationError) {
      process.stderr.write(`${error.message}\n`);

      process.exitCode = 1;

      return;
    }

    throw error;
  }
}

if (import.meta.main) {
  void run();
}
