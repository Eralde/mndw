import {type SpawnSyncReturns, spawnSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {afterAll, describe, expect, it} from 'vitest';

import {
  type TemplatePlugin,
  checkPlugin,
  checkPlugins,
  checkerLimit,
  findTemplatePlugins,
  formatResults,
  hasFailed,
  parseSvelteCheck,
  parseVueTsc,
} from './check-templates';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const BUILTIN_ROOT = join(REPO_ROOT, 'plugins/builtin');
const temporaryDirectories: string[] = [];

afterAll(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, {recursive: true, force: true});
  }
});

const writeTree = (root: string, files: Record<string, string>): void => {
  for (const [path, contents] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), {recursive: true});
    writeFileSync(join(root, path), contents);
  }
};

// A copy of a real plugin, in a folder of the same depth as `plugins/builtin` so that its `extends` and its
// `node_modules` resolve as they do there; git ignores `.cache`, and a killed run leaves nothing in the plugin folder.
// The source files are copied and `node_modules` is linked: nothing is installed.
const copyPlugin = (name: string, framework: TemplatePlugin['framework']): TemplatePlugin => {
  const copies = join(REPO_ROOT, '.cache/check-templates');

  mkdirSync(copies, {recursive: true});

  const directory = mkdtempSync(join(copies, `${name}-`));
  const original = join(BUILTIN_ROOT, name);

  temporaryDirectories.push(directory);
  cpSync(join(original, 'src'), join(directory, 'src'), {recursive: true});
  cpSync(join(original, 'tsconfig.json'), join(directory, 'tsconfig.json'));
  symlinkSync(join(original, 'node_modules'), join(directory, 'node_modules'));

  return {name, directory, framework};
};

const replaceInFile = (path: string, from: string, to: string): void => {
  const text = readFileSync(path, 'utf8');

  expect(text).toContain(from);
  writeFileSync(path, text.replaceAll(from, to));
};

describe('findTemplatePlugins', () => {
  it('finds a plugin by its template files and leaves out plugins without templates, without manifest or hidden', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-check-templates-'));

    temporaryDirectories.push(root);
    writeTree(
      root,
      {
        'a-svelte/manifest.json': '{}',
        'a-svelte/src/Widget.svelte': '',
        'b-vue/manifest.json': '{}',
        'b-vue/src/components/App.vue': '',
        'c-vanilla/manifest.json': '{}',
        'c-vanilla/src/index.ts': '',
        'e-no-manifest/src/Widget.svelte': '',
        '.f-hidden/manifest.json': '{}',
        '.f-hidden/src/Widget.svelte': '',
      },
    );

    expect(findTemplatePlugins(root).map(({name, framework}) => ({name, framework}))).toEqual([
      {name: 'a-svelte', framework: 'svelte'},
      {name: 'b-vue', framework: 'vue'},
    ]);
  });

  it('refuses a plugin that mixes frameworks', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-check-templates-'));

    temporaryDirectories.push(root);
    writeTree(root, {'mixed/manifest.json': '{}', 'mixed/src/A.svelte': '', 'mixed/src/B.vue': ''});

    expect(() => findTemplatePlugins(root)).toThrow('mixed: mixed framework sources');
  });

  it('finds every built-in plugin that has templates', () => {
    const names = findTemplatePlugins(BUILTIN_ROOT).map((plugin) => plugin.name);

    // Plugins without templates are not in the list; a new one with a template appears without a change here.
    expect(names).toContain('ports-widget');
    expect(names).toContain('temperature-widget');
    expect(names).not.toContain('clock-widget');
  });
});

describe('checker output', () => {
  it('reads the output of svelte-check and drops the false warnings on mndw-button', () => {
    const problem = (type: string, filename: string, line: number, message: string, code?: string): string =>
      `1798539621110 ${JSON.stringify({type, filename, start: {line, character: 4}, message, code})}`;
    const output = [
      '1798539621104 START "/repo/plugins/p"',
      problem('ERROR', 'src/A.svelte', 11, 'Type "\'gost\'" is not assignable.\nDid you mean "ghost"?'),
      problem('WARNING', 'src/B.svelte', 2, 'Unused CSS'),
      problem(
        'WARNING',
        'src/B.svelte',
        7,
        '`<mndw-button>` with a click handler',
        'a11y_no_static_element_interactions',
      ),
      problem('WARNING', 'src/B.svelte', 9, '`<div>` with a click handler', 'a11y_no_static_element_interactions'),
      '1798539621112 COMPLETED 10 FILES 1 ERRORS 3 WARNINGS 2 FILES_WITH_PROBLEMS',
    ].join('\n');

    expect(parseSvelteCheck(output)).toEqual([
      {file: 'src/A.svelte', line: 12, column: 5, severity: 'error', message: 'Type "\'gost\'" is not assignable.'},
      {file: 'src/B.svelte', line: 3, column: 5, severity: 'warning', message: 'Unused CSS'},
      {
        file: 'src/B.svelte',
        line: 10,
        column: 5,
        severity: 'warning',
        message: '`<div>` with a click handler',
      },
    ]);
  });

  it('reads the output of vue-tsc and skips the detail lines', () => {
    const output = [
      'src/App.vue(325,9): error TS2322: Type \'"gost"\' is not assignable to type \'MndwButtonVariant\'.',
      '  Type \'"gost"\' is not assignable.',
    ].join('\n');

    expect(parseVueTsc(output)).toEqual([
      {
        file: 'src/App.vue',
        line: 325,
        column: 9,
        severity: 'error',
        message: 'TS2322: Type \'"gost"\' is not assignable to type \'MndwButtonVariant\'.',
      },
    ]);
  });

  it.each([
    {freeBytes: 11 * 1024 ** 3, cpus: 4, expected: 3, name: 'runs three checkers on a machine with room'},
    {freeBytes: 2.5 * 1024 ** 3, cpus: 4, expected: 2, name: 'runs fewer when memory is short'},
    {freeBytes: 0.2 * 1024 ** 3, cpus: 4, expected: 1, name: 'runs one when memory is very short'},
    {freeBytes: 11 * 1024 ** 3, cpus: 2, expected: 2, name: 'does not run more checkers than processors'},
  ])('$name', ({freeBytes, cpus, expected}) => {
    expect(checkerLimit(freeBytes, cpus)).toBe(expected);
  });
});

describe('checkPlugin', () => {
  it('fails a plugin with templates and no tsconfig.json', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-check-templates-'));

    temporaryDirectories.push(root);
    writeTree(root, {'p/manifest.json': '{}', 'p/src/A.svelte': ''});

    const result = await checkPlugin({name: 'p', directory: join(root, 'p'), framework: 'svelte'});

    expect(hasFailed([result])).toBe(true);
    expect(result.failure).toContain('no tsconfig.json');
  });

  // terminal-page does not import its adapter and has no dependency on it: the check puts the types in by itself.
  it('fails a wrong attribute value in a Svelte template, with plugin, file and line, and ignores tests', async () => {
    const plugin = copyPlugin('terminal-page', 'svelte');
    const page = join(plugin.directory, 'src/TerminalPage.svelte');

    replaceInFile(page, 'variant="secondary"', 'variant="gost"');
    writeFileSync(join(plugin.directory, 'src/wrong.test.ts'), 'export const wrong: number = \'text\';\n');
    writeFileSync(join(plugin.directory, 'src/test-support/wrong.ts'), 'export const wrong: number = \'text\';\n');
    writeFileSync(join(plugin.directory, 'src/NoScript.svelte'), '<mndw-button variant="gost">x</mndw-button>\n');

    const brokenLines = readFileSync(page, 'utf8').split('\n')
      .flatMap((text, index) => text.includes('variant="gost"') ? [index + 1] : []);
    const result = await checkPlugin(plugin);
    const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    const inPage = errors.filter((error) => error.file.endsWith('/src/TerminalPage.svelte'));
    const report = formatResults([result]);

    expect(result.failure).toBeUndefined();
    expect(errors.filter((error) => error.file.endsWith('/src/NoScript.svelte')).map((error) => error.line)).toEqual([
      1,
    ]);
    expect(errors).toHaveLength(inPage.length + 1);
    expect(inPage.every((error) => error.message.includes('gost'))).toBe(true);
    expect(inPage.map((error) => error.line)).toEqual(brokenLines);
    expect(hasFailed([result])).toBe(true);
    expect(report).toContain(`terminal-page (svelte): errors ${errors.length}`);
    expect(report).toContain(`src/TerminalPage.svelte:${brokenLines[0]}:`);
  }, 120_000);

  it('fails a wrong value, an unknown attribute, event and tag in a Vue template, and ignores tests', async () => {
    const plugin = copyPlugin('temperature-widget', 'vue');
    const app = join(plugin.directory, 'src/App.vue');

    // The check sets the Vue options itself: a plugin that has none in its tsconfig is checked for names as well.
    writeFileSync(
      join(plugin.directory, 'tsconfig.json'),
      readFileSync(join(plugin.directory, 'tsconfig.json'), 'utf8').replace(/"vueCompilerOptions": \{[^}]*\},/, ''),
    );
    replaceInFile(app, 'variant="ghost"', 'variant="gost"');
    replaceInFile(app, '<mndw-segmented size="sm"', '<mndw-segmented sizee="sm"');
    replaceInFile(app, '@change="onRangeChange"', '@chnage="onRangeChange"');
    replaceInFile(app, 'mndw-status-notice', 'mndw-status-notis');
    writeFileSync(join(plugin.directory, 'src/wrong.test.ts'), 'export const wrong: number = \'text\';\n');
    writeFileSync(
      join(plugin.directory, 'src/NoTs.vue'),
      '<script setup>\nconst label = 1;\n</script>\n<template><mndw-button variant="gost">{{ label }}</mndw-button></template>\n',
    );

    const brokenLines = readFileSync(app, 'utf8').split('\n')
      .flatMap((text, index) => /gost|sizee|chnage|<mndw-status-notis/.test(text) ? [index + 1] : []);
    const result = await checkPlugin(plugin);
    const errors = result.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    const inApp = errors.filter((error) => error.file.endsWith('/src/App.vue'));

    expect(result.failure).toBeUndefined();
    expect(errors.filter((error) => error.file.endsWith('/src/NoTs.vue')).map((error) => error.line)).toEqual([4]);
    expect(errors).toHaveLength(inApp.length + 1);
    expect([...new Set(inApp.map((error) => error.line))]).toEqual(brokenLines);
    expect(hasFailed([result])).toBe(true);
    expect(existsSync(join(plugin.directory, `.tsconfig.check-templates.${process.pid}.json`))).toBe(false);
  }, 120_000);
});

describe('checkPlugins and the command', () => {
  const twoPluginsWithoutTsconfig = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-check-templates-'));

    temporaryDirectories.push(root);
    writeTree(root, {'p1/manifest.json': '{}', 'p1/src/A.svelte': '', 'p2/manifest.json': '{}', 'p2/src/A.svelte': ''});

    return root;
  };
  const runCommand = (args: string[]): SpawnSyncReturns<string> =>
    spawnSync(
      process.execPath,
      ['--import', 'tsx', join(import.meta.dirname, 'check-templates.ts'), ...args],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      },
    );

  it('checks every plugin of the queue, also with one checker at a time', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-check-templates-'));

    temporaryDirectories.push(root);

    const plugins = ['a', 'b', 'c'].map((name) => {
      writeTree(root, {[`${name}/src/A.svelte`]: ''});

      return {name, directory: join(root, name), framework: 'svelte'} as const;
    });
    const results = await checkPlugins(plugins, 1);

    expect(results.map((result) => result.plugin.name)).toEqual(['a', 'b', 'c']);
    expect(results.every((result) => result.failure !== undefined)).toBe(true);
  });

  it('ends with exit code 1 and names the plugin when a plugin cannot be checked', () => {
    const result = runCommand(['--root', twoPluginsWithoutTsconfig()]);

    expect(result.status).toBe(1);
    expect(result.stdout).toContain('p1 (svelte): errors 0');
    expect(result.stdout).toContain('no tsconfig.json');
  }, 120_000);

  // The plugins have no tsconfig.json, so no checker runs: the output only shows which plugins were taken.
  it.each([
    {args: ['--root', '<root>', 'p1'], taken: ['p1'], name: 'checks the named plugin only'},
    {args: ['p2', '--root', '<root>'], taken: ['p2'], name: 'checks the plugin named before the options'},
    {args: ['p1', '--root', '<root>', 'p2'], taken: ['p1', 'p2'], name: 'checks every name that is given'},
  ])('$name', ({args, taken}) => {
    const root = twoPluginsWithoutTsconfig();
    const result = runCommand(args.map((arg) => arg === '<root>' ? root : arg));

    expect(result.status).toBe(1);
    expect(['p1', 'p2'].filter((name) => result.stdout.includes(`${name} (svelte)`))).toEqual(taken);
  }, 120_000);

  it.each([
    {args: ['--root', '<root>', 'nope'], name: 'a wrong name'},
    {args: ['p1', '--root', '<root>', 'nope'], name: 'a wrong name after a right one'},
    {args: ['nope'], name: 'a wrong name as the only argument, with no --root'},
    {args: ['nope', 'ports-widget'], name: 'a wrong first name, with no --root'},
    {args: ['--root', '<root>', '--nope'], name: 'an unknown option'},
  ])('ends with an error for $name', ({args}) => {
    const root = twoPluginsWithoutTsconfig();
    const result = runCommand(args.map((arg) => arg === '<root>' ? root : arg));

    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toBe('');
  }, 120_000);
});
