import {spawn} from 'node:child_process';
import {existsSync, rmSync, writeFileSync} from 'node:fs';
import {availableParallelism, freemem} from 'node:os';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';

import {mndwSvelteWarningFilter} from '@mndw/sdk/svelte';

import {detectFramework} from '../../tooling/cli/src/framework.js';
import {discoverBuiltinPlugins} from '../builtin-plugins.js';
import {isMainModule} from '../lib/is-main-module.mjs';

// Checks the Svelte and Vue templates of the built-in plugins with the real `svelte-check` and `vue-tsc`. A misspelled
// attribute or value of a `mndw-*` element then fails here, not on a device. Production files only: tests and their
// fixtures have type errors of their own that nobody has fixed yet. The plugins are found by their files, so a new
// plugin is checked from the day it has its first template. Limit: Svelte accepts any tag name, so a misspelled tag
// (`<mndw-buton>`) passes in Svelte; Vue reports it.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CLI_ROOT = join(REPO_ROOT, 'tooling/cli');

// Measured on the built-in plugins: a checker peaks at 0.5 to 0.7 GB.
const CHECKER_MEMORY_BYTES = 1024 ** 3;
const MAX_CHECKERS = 3;

// What is not shipped to a device: tests and the helpers and data they use.
const NON_PRODUCTION_GLOBS = [
  '**/node_modules',
  'src/**/*.test.ts',
  'src/**/*.spec.ts',
  'src/**/fixtures/**',
  'src/**/test-support/**',
  'src/**/__tests__/**',
  'src/**/__mocks__/**',
];

// Vue reports an unknown name only with these options; the plugins' own files carry them for the editor.
const VUE_COMPILER_OPTIONS = {
  checkUnknownProps: true,
  checkUnknownEvents: true,
  checkUnknownComponents: true,
  dataAttributes: ['data-*'],
};

export type TemplateFramework = 'svelte' | 'vue';

export interface TemplatePlugin {
  readonly name: string;
  readonly directory: string;
  readonly framework: TemplateFramework;
}

export interface Diagnostic {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

export interface PluginResult {
  readonly plugin: TemplatePlugin;
  readonly diagnostics: readonly Diagnostic[];
  // Set when the checker did not finish: a crash, a missing tsconfig or a missing checker.
  readonly failure?: string;
}

/** Every built-in plugin with a Svelte or Vue file; a plugin that mixes frameworks is an error. */
export const findTemplatePlugins = (pluginsRoot: string): TemplatePlugin[] => {
  return discoverBuiltinPlugins(pluginsRoot).flatMap((name) => {
    const directory = join(pluginsRoot, name);
    let framework;

    try {
      framework = detectFramework(directory);
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }

    return framework === 'svelte' || framework === 'vue' ? [{name, directory, framework}] : [];
  });
};

// Output of svelte-check: `<ms> <JSON>` per problem, lines and columns from 0. The code is in this form only.
interface SvelteProblem {
  readonly type: 'ERROR' | 'WARNING';
  readonly filename: string;
  readonly start: {readonly line: number; readonly character: number};
  readonly message: string;
  readonly code?: string;
}

// Output of vue-tsc without colors: `<file>(<line>,<column>): error TS<code>: <message>`, details on indented lines.
const VUE_LINE = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+: .*)$/;

/** Warnings that the SDK's own Svelte filter rejects (false ones on `<mndw-button>`) are dropped. */
export const parseSvelteCheck = (output: string): Diagnostic[] => {
  return output.split('\n').flatMap((line) => {
    const json = /^\d+ (\{.*\})$/.exec(line)?.[1];
    const problem = json === undefined ? undefined : JSON.parse(json) as SvelteProblem;

    if (problem === undefined || (problem.type === 'WARNING' && !mndwSvelteWarningFilter(problem))) {
      return [];
    }

    return [
      {
        file: problem.filename,
        line: problem.start.line + 1,
        column: problem.start.character + 1,
        severity: problem.type === 'ERROR' ? 'error' : 'warning',
        message: problem.message.split('\n')[0],
      } as const,
    ];
  });
};

export const parseVueTsc = (output: string): Diagnostic[] => {
  return output.split('\n').flatMap((line) => {
    const match = VUE_LINE.exec(line);

    return match === null
      ? []
      : [
        {
          file: match[1],
          line: Number(match[2]),
          column: Number(match[3]),
          severity: match[4] === 'error' ? 'error' : 'warning',
          message: match[5],
        } as const,
      ];
  });
};

// The adapter file that turns the checked `mndw-*` types on. A plugin that imports its adapter has it in its program
// anyway; adding it here makes the check the same for a plugin that does not.
const adapterTypes = (framework: TemplateFramework): string => {
  return join(REPO_ROOT, 'frontend', framework === 'svelte' ? 'ui-svelte' : 'ui-vue', 'src/elements.ts');
};

const checkerCommand = (plugin: TemplatePlugin, tsconfig: string): string[] => {
  return plugin.framework === 'svelte'
    ? [
      join(CLI_ROOT, 'node_modules/svelte-check/bin/svelte-check'),
      '--tsconfig',
      tsconfig,
      '--output',
      'machine-verbose',
    ]
    : [join(CLI_ROOT, 'node_modules/vue-tsc/bin/vue-tsc.js'), '-p', tsconfig, '--noEmit', '--pretty', 'false'];
};

const temporaryFiles = new Set<string>();

// A Ctrl-C ends the process without running `finally`; this removes the temporary files of the checkers it interrupted.
const removeTemporaryFilesOnExit = (): void => {
  process.on(
    'exit',
    () => {
      for (const file of temporaryFiles) {
        rmSync(file, {force: true});
      }
    },
  );

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => process.exit(1));
  }
};

const run = (
  command: string[],
  cwd: string,
): Promise<{status: number | null; signal: NodeJS.Signals | null; output: string}> => {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, command, {cwd, stdio: ['ignore', 'pipe', 'pipe']});
    const chunks: Buffer[] = [];

    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', (error) => resolvePromise({status: null, signal: null, output: String(error)}));
    child.on(
      'close',
      (status, signal) => resolvePromise({status, signal, output: Buffer.concat(chunks).toString('utf8')}),
    );
  });
};

/** Checks one plugin. The plugin's own `tsconfig.json` is the base; a temporary file next to it drops non-production files. */
export const checkPlugin = async (plugin: TemplatePlugin): Promise<PluginResult> => {
  const adapter = adapterTypes(plugin.framework);
  const failWith = (failure: string): PluginResult => ({plugin, diagnostics: [], failure});

  if (!existsSync(join(plugin.directory, 'tsconfig.json'))) {
    return failWith(`${plugin.name} has templates but no tsconfig.json`);
  }

  if (!existsSync(adapter)) {
    return failWith(`${plugin.name}: the element types ${adapter} are missing`);
  }

  // Next to the plugin, so that `@types` and the plugin's own `node_modules` resolve as they do for its editor.
  const tsconfig = join(plugin.directory, `.tsconfig.check-templates.${process.pid}.json`);

  temporaryFiles.add(tsconfig);
  writeFileSync(
    tsconfig,
    JSON.stringify({
      extends: './tsconfig.json',
      // A template without `lang="ts"` is plain JavaScript to the checkers and is skipped unless it is checked as such.
      compilerOptions: {allowJs: true, checkJs: true},
      vueCompilerOptions: plugin.framework === 'vue' ? VUE_COMPILER_OPTIONS : undefined,
      include: ['src/**/*.ts', plugin.framework === 'svelte' ? 'src/**/*.svelte' : 'src/**/*.vue', adapter],
      exclude: NON_PRODUCTION_GLOBS,
    }),
  );

  try {
    const {status, signal, output} = await run(checkerCommand(plugin, tsconfig), plugin.directory);
    const parse = plugin.framework === 'svelte' ? parseSvelteCheck : parseVueTsc;
    const diagnostics = parse(output).map((diagnostic) => ({
      ...diagnostic,
      file: relative(REPO_ROOT, resolve(plugin.directory, diagnostic.file)).split(sep)
        .join('/'),
    }));

    // A checker that failed without one error line did not check: show what it said. A signal is the system killing it.
    if (status !== 0 && !diagnostics.some((diagnostic) => diagnostic.severity === 'error')) {
      return {
        plugin,
        diagnostics,
        failure: `${plugin.name}: the checker stopped with status ${status} and signal ${signal}\n${output.trim()}`,
      };
    }

    return {plugin, diagnostics};
  } finally {
    rmSync(tsconfig, {force: true});
    temporaryFiles.delete(tsconfig);
  }
};

/** At most three checkers at once, fewer when free memory does not hold a gigabyte for each. */
export const checkerLimit = (freeBytes: number, cpus: number): number => {
  return Math.max(1, Math.min(MAX_CHECKERS, cpus, Math.floor(freeBytes / CHECKER_MEMORY_BYTES)));
};

export const checkPlugins = async (plugins: readonly TemplatePlugin[], limit: number): Promise<PluginResult[]> => {
  const results: PluginResult[] = [];
  let next = 0;

  const worker = async (): Promise<void> => {
    while (next < plugins.length) {
      const index = next++;

      results[index] = await checkPlugin(plugins[index]);
    }
  };

  await Promise.all(Array.from({length: Math.min(limit, plugins.length)}, () => worker()));

  return results;
};

export const formatResults = (results: readonly PluginResult[]): string => {
  return results.flatMap(({plugin, diagnostics, failure}) => [
    `${plugin.name} (${plugin.framework}): errors ${diagnostics.filter((item) => item.severity === 'error').length}, `
    + `warnings ${diagnostics.filter((item) => item.severity === 'warning').length}`,
    ...diagnostics.map(({file, line, column, severity, message}) =>
      `  ${file}:${line}:${column} ${severity}: ${message}`
    ),
    ...failure === undefined ? [] : [`  ${failure}`],
  ]).join('\n');
};

export const hasFailed = (results: readonly PluginResult[]): boolean => {
  return results.some(({diagnostics, failure}) =>
    failure !== undefined || diagnostics.some((diagnostic) => diagnostic.severity === 'error')
  );
};

// Arguments: plugin names to check (default: all), `--root <dir>` for another folder of plugins.
const main = async (args: readonly string[]): Promise<void> => {
  const {values, positionals: only} = parseArgs({args: [...args], options: {root: {type: 'string'}},
    allowPositionals: true});
  const pluginsRoot = values.root === undefined ? join(REPO_ROOT, 'plugins/builtin') : resolve(values.root);
  const found = findTemplatePlugins(pluginsRoot);
  const unknown = only.filter((name) => !found.some((plugin) => plugin.name === name));

  if (unknown.length > 0) {
    throw new Error(`No built-in plugin with templates is named ${unknown.join(', ')}`);
  }

  if (found.length === 0) {
    throw new Error(`No plugin with Svelte or Vue templates found in ${pluginsRoot}`);
  }

  const plugins = only.length === 0 ? found : found.filter((plugin) => only.includes(plugin.name));
  const results = await checkPlugins(plugins, checkerLimit(freemem(), availableParallelism()));

  console.log(formatResults(results));

  if (hasFailed(results)) {
    process.exitCode = 1;
  }
};

if (isMainModule(import.meta.url, process.argv[1])) {
  removeTemporaryFilesOnExit();
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));

    process.exitCode = 1;
  });
}
