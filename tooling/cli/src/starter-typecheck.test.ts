import {mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, relative, resolve, sep} from 'node:path';
import {describe, expect, it} from 'vitest';

import {type CreateOptions, createPlugin, planCreate} from './create.js';
import {type PluginFramework} from './framework.js';
import {runProcess} from './test-process.js';

// Generates each starter into a temp directory and type-checks it the way its author's editor would, markup included:
// `svelte-check` for Svelte, `vue-tsc` for Vue, `ngc` for Angular (inline templates) and `tsc` for the rest. A wrong
// `translator.t(...)` argument or a misspelled `ctx.` field in a template fails the test. The type-check test takes
// about 20 s for the 8 starters on a 2-worker run.
const CLI_ROOT = resolve(import.meta.dirname, '..');
const TEMPLATES_DIR = join(CLI_ROOT, 'templates');
// The full suites run in .github/workflows/ci-weekly.yml.
const skipSlowTests = process.env.MNDW_SKIP_SLOW_TESTS === '1';

type Starter = Required<Pick<CreateOptions, 'framework' | 'type'>> & Pick<CreateOptions, 'backend'>;

const FRAMEWORKS = ['vanilla', 'svelte', 'vue', 'angular'] as const;

// Every starter file is rendered by at least one of these: each framework with and without a backend (the backend-only
// and no-backend blocks differ in imports and code). Every backend kind gets its framework's frontend unchanged (the
// last test below), so the kinds need no type-check of their own. The widget and page types differ only in the
// manifest and in runtime `ctx.kind` branches.
const STARTERS: readonly Starter[] = [
  ...FRAMEWORKS.flatMap((framework) => [
    {framework, type: 'widget', backend: undefined} as const,
    {framework, type: 'widget', backend: 'sh'} as const,
  ]),
];

const label = ({framework, type, backend}: Starter): string => `${framework} ${type} ${backend ?? 'no backend'}`;

const tsconfig = (): string =>
  JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      skipLibCheck: true,
      isolatedModules: true,
      noEmit: true,
    },
    include: ['src/**/*.ts', 'src/**/*.vue'],
  });

const prepare = (starter: Starter, directory: string): void => {
  createPlugin({name: 'type-check', outDir: directory, ...starter});

  // The Svelte and Angular starters ship their own tsconfig; the others get one like the Svelte starter's.
  if (starter.framework !== 'svelte' && starter.framework !== 'angular') {
    writeFileSync(join(directory, 'tsconfig.json'), tsconfig());
  }
};

// Each checker sees the whole component, markup included: ngc checks the inline Angular templates against the
// component class, svelte-check the Svelte markup and vue-tsc the Vue template. The other starters are plain TS.
const checker = ({framework}: Starter): {command: string; args: string[]} => {
  switch (framework) {
    case 'angular':
      return {command: 'ngc', args: ['-p', 'tsconfig.json', '--noEmit']};
    case 'svelte':
      return {command: 'svelte-check', args: ['--tsconfig', 'tsconfig.json', '--fail-on-warnings']};
    case 'vue':
      return {command: 'vue-tsc', args: ['-p', 'tsconfig.json', '--noEmit']};
    default:
      return {command: 'tsc', args: ['-p', 'tsconfig.json', '--noEmit']};
  }
};

const templateSources = (directory: string): string[] => {
  const walk = (dir: string): string[] =>
    readdirSync(dir, {withFileTypes: true}).flatMap((entry) =>
      entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
    );

  return walk(directory).map((path) =>
    relative(directory, path).split(sep)
      .join('/')
  );
};

describe('starter templates', () => {
  it.skipIf(skipSlowTests)('type-check as generated', async () => {
    const root = mkdtempSync(join(CLI_ROOT, '.generated-typecheck-'));
    const failures: string[] = [];

    try {
      for (const [index, starter] of STARTERS.entries()) {
        const directory = join(root, String(index));

        prepare(starter, directory);

        const {command, args} = checker(starter);
        const result = await runProcess(join(CLI_ROOT, 'node_modules', '.bin', command), args, {cwd: directory});

        if (result.status !== 0) {
          failures.push(`${label(starter)}\n${result.stdout}${result.stderr}`);
        }
      }

      expect(failures).toEqual([]);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  }, 180_000);

  it('renders every file of each frontend template in at least one checked starter', () => {
    for (const framework of FRAMEWORKS) {
      const rendered = new Set(
        STARTERS
          .filter((starter) => starter.framework === framework)
          .flatMap((starter) => planCreate({name: 'type-check', outDir: 'unused', ...starter}).files)
          .map((file) => file.path),
      );
      const sources = templateSources(join(TEMPLATES_DIR, framework, 'src'));

      for (const source of sources) {
        expect(rendered, `${framework}/src/${source}`).toContain(`src/${source}`);
      }
    }
  });

  it.each(['go', 'cpp', 'c', 'lua', 'nim'] as const)(
    'gives the %s backend the same frontend as the checked one',
    (backend) => {
      const frontend = (framework: PluginFramework, options: Pick<CreateOptions, 'backend'>): Array<[string, string]> =>
        planCreate({name: 'type-check', outDir: 'unused', framework, type: 'widget', ...options}).files
          .filter((file) => file.path.startsWith('src/') || file.path.startsWith('i18n/'))
          .map((file): [string, string] => [file.path, file.contents])
          .sort(([a], [b]) => a.localeCompare(b));

      for (const framework of FRAMEWORKS) {
        expect(frontend(framework, {backend}), framework).toEqual(frontend(framework, {backend: 'sh'}));
      }
    },
  );
});
