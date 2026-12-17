import {mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, relative, resolve, sep} from 'node:path';
import {parse as parseSvelte} from 'svelte/compiler';
import {parse as parseVue} from 'vue/compiler-sfc';
import {describe, expect, it} from 'vitest';

import {type CreateOptions, createPlugin, planCreate} from './create.js';
import {runProcess} from './test-process.js';

const CLI_ROOT = resolve(import.meta.dirname, '..');
const TEMPLATES_DIR = join(CLI_ROOT, 'templates');
// The full suites run in .github/workflows/ci-weekly.yml.
const skipSlowTests = process.env.MNDW_SKIP_SLOW_TESTS === '1';

type Starter = Required<Pick<CreateOptions, 'framework' | 'type'>> & Pick<CreateOptions, 'backend'>;

// Every starter file is rendered by at least one of these: each framework with and without a backend (the backend-only
// and no-backend blocks differ in imports and code), and the Go backend, whose frontend the other language backends
// share. The widget and page types differ only in the manifest and in runtime `ctx.kind` branches.
const STARTERS: readonly Starter[] = [
  ...(['vanilla', 'svelte', 'vue', 'angular'] as const).flatMap((framework) => [
    {framework, type: 'widget', backend: undefined} as const,
    {framework, type: 'widget', backend: 'sh'} as const,
  ]),
  {framework: 'vanilla', type: 'page', backend: 'go'},
];

const label = ({framework, type, backend}: Starter): string => `${framework} ${type} ${backend ?? 'no backend'}`;

// Neither `svelte-check` nor `vue-tsc` is a CLI dependency, so only the script block of each Svelte and Vue component
// is type-checked, as a plain module. The markup is not type-checked; create.test.ts compiles the Svelte markup, which
// catches syntax errors only.
const SVELTE_SHIM = `declare module '*.svelte' {
  import type {Component} from 'svelte';
  import type {PluginContext} from '@mndw/sdk';

  const component: Component<{ctx: PluginContext}>;

  export default component;
}
`;

const scriptBlock = (framework: 'svelte' | 'vue', source: string): string => {
  if (framework === 'svelte') {
    // The estree `Program` type is not resolvable from here, but a modern AST node always carries its offsets.
    const content = parseSvelte(source, {modern: true}).instance?.content as unknown as
      | {start: number; end: number}
      | undefined;

    return content === undefined ? '' : source.slice(content.start, content.end);
  }

  return parseVue(source).descriptor.scriptSetup?.content ?? '';
};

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
    include: ['src/**/*.ts'],
  });

const prepare = (starter: Starter, directory: string): void => {
  createPlugin({name: 'type-check', outDir: directory, ...starter});

  if (starter.framework === 'svelte') {
    writeFileSync(join(directory, 'src', 'shim.d.ts'), SVELTE_SHIM);
    writeFileSync(
      join(directory, 'src', 'App.script.ts'),
      scriptBlock('svelte', readFileSync(join(directory, 'src', 'App.svelte'), 'utf8')),
    );
  } else if (starter.framework === 'vue') {
    writeFileSync(
      join(directory, 'src', 'App.script.ts'),
      scriptBlock('vue', readFileSync(join(directory, 'src', 'App.vue'), 'utf8')),
    );
  }

  // The Svelte and Angular starters ship their own tsconfig; the others get one like the Svelte starter's.
  if (starter.framework !== 'svelte' && starter.framework !== 'angular') {
    writeFileSync(join(directory, 'tsconfig.json'), tsconfig());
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

        // ngc also checks the inline Angular templates against the component class.
        const compiler = starter.framework === 'angular' ? 'ngc' : 'tsc';
        const result = await runProcess(join(CLI_ROOT, 'node_modules', '.bin', compiler), [
          '-p',
          'tsconfig.json',
          '--noEmit',
        ], {
          cwd: directory,
        });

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
    for (const framework of ['vanilla', 'svelte', 'vue', 'angular', 'go'] as const) {
      const rendered = new Set(
        STARTERS
          .filter((starter) =>
            framework === 'go' ? starter.backend === 'go' : starter.framework === framework && starter.backend !== 'go'
          )
          .flatMap((starter) => planCreate({name: 'type-check', outDir: 'unused', ...starter}).files)
          .map((file) => file.path),
      );
      const sources = templateSources(join(TEMPLATES_DIR, framework, 'src'));

      for (const source of sources) {
        expect(rendered, `${framework}/src/${source}`).toContain(`src/${source}`);
      }
    }
  });

  it.each(['cpp', 'c', 'lua', 'nim'] as const)('gives the %s backend the Go starter frontend', (backend) => {
    const frontend = (options: Pick<CreateOptions, 'backend'>): Array<[string, string]> =>
      planCreate({name: 'type-check', outDir: 'unused', framework: 'vanilla', type: 'page', ...options}).files
        .filter((file) => file.path.startsWith('src/'))
        .map((file): [string, string] => [file.path, file.contents])
        .sort(([a], [b]) => a.localeCompare(b));

    expect(frontend({backend})).toEqual(frontend({backend: 'go'}));
  });
});
