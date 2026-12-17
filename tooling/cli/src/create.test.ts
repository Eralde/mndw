import {accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import {type ChildProcess} from 'node:child_process';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {PassThrough} from 'node:stream';
import {validateManifest} from '@mndw/sdk-internal';
import {sharedDependencyVersions} from '@mndw/sdk-internal/shared-dependencies';
import {compile} from 'svelte/compiler';
import {mndwSvelteWarningFilter} from '@mndw/sdk/svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {CliError} from './errors.js';
import {
  type CreateOptions,
  buildManifest,
  create,
  createPlugin,
  planCreate,
  readCliMetadata,
  toLabel,
} from './create.js';
import {readManifest} from './manifest.js';
import {packPlugin} from './pack.js';
import {zipPlugin} from './zip.js';
import {validatePluginCatalogs} from './i18n-validator.js';
import {runProcess} from './test-process.js';
import {findUnscopedCssSelectors, validatePluginCss} from './css-scope-validator.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
// The full suites run in .github/workflows/ci-weekly.yml.
const skipSlowTests = process.env.MNDW_SKIP_SLOW_TESTS === '1';
const publishedRange = (directory: string): string => {
  const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, directory, 'package.json'), 'utf8')) as {
    version: string;
  };

  return `^${manifest.version}`;
};

describe('readCliMetadata', () => {
  it('uses this CLI package own ranges for Vite and framework plugins', () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'tooling/cli/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const metadata = readCliMetadata();
    const range = (name: string): string => pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? '';

    expect(metadata.viteRange).toBe(range('vite'));
    expect(metadata.svelteVitePluginRange).toBe(range('@sveltejs/vite-plugin-svelte'));
    expect(metadata.vueVitePluginRange).toBe(range('@vitejs/plugin-vue'));
    expect(metadata.uiRange).toBe(publishedRange('frontend/ui'));
    expect(metadata.uiWrapperRanges).toEqual({
      svelte: publishedRange('frontend/ui-svelte'),
      vue: publishedRange('frontend/ui-vue'),
      angular: publishedRange('frontend/ui-angular'),
    });
  });

  it('throws with the missing package name instead of using a hard-coded range', () => {
    expect(() => readCliMetadata({dependencies: {}, devDependencies: {}})).toThrow('svelte');
  });
});

describe('toLabel', () => {
  it('title-cases a hyphenated plugin name', () => {
    expect(toLabel('my-cool-widget')).toBe('My Cool Widget');
  });

  it('handles a single-word name', () => {
    expect(toLabel('hello')).toBe('Hello');
  });
});

describe('buildManifest', () => {
  let outDir: string;

  const options = (overrides: Partial<CreateOptions> = {}): CreateOptions => ({
    name: 'sample-widget',
    outDir,
    ...overrides,
  });

  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'mndw-create-manifest-'));
  });

  afterEach(() => {
    rmSync(outDir, {recursive: true, force: true});
  });

  it('builds a  widget manifest with a grid-unit size', () => {
    const manifest = buildManifest(options({type: 'widget'}));

    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.type).toBe('widget');
    expect(manifest.entry).toBe('index.js');

    const size = manifest.size as Record<string, number>;

    expect(typeof size.w).toBe('number');
    expect(typeof size.h).toBe('number');
    expect(size.minW).toBeLessThanOrEqual(size.w);
    expect(size.minH).toBeLessThanOrEqual(size.h);
  });

  it('derives the default label from the name', () => {
    const manifest = buildManifest(options({name: 'traffic-monitor', type: 'widget'}));

    expect(manifest.label).toBe('Traffic Monitor');
    expect(manifest.description).toEqual(expect.any(String));
    expect((manifest.description as string).length).toBeGreaterThanOrEqual(1);
    expect((manifest.description as string).length).toBeLessThanOrEqual(160);
  });

  it('defaults a page route to /<name>', () => {
    const manifest = buildManifest(options({name: 'status-page', type: 'page'}));

    expect(manifest.type).toBe('page');
    expect(manifest.route).toBe('/status-page');
    expect(manifest.size).toBeUndefined();
  });

  it('honours an explicit route and label', () => {
    const manifest = buildManifest(
      options({name: 'status-page', type: 'page', route: '/health', label: 'System Health'}),
    );

    expect(manifest.route).toBe('/health');
    expect(manifest.label).toBe('System Health');
  });

  it('adds a exec route for --backend sh', () => {
    const manifest = buildManifest(options({type: 'widget', backend: 'sh'}));
    const backend = manifest.backend as {
      kind: string;
      routes: {id: string; transport: string; method: string; path: string; command: string}[];
    };

    expect(backend.kind).toBe('exec');
    expect(backend.routes).toEqual([{
      id: 'hello',
      transport: 'http',
      method: 'GET',
      path: 'hello',
      command: 'backend/main.sh',
    }]);
  });

  it('adds the fixed service hello contract for --backend go', () => {
    const manifest = buildManifest(options({name: 'foo', type: 'page', backend: 'go'}));

    expect(manifest.backend).toEqual({
      kind: 'service',
      protocolVersion: 1,
      command: 'backend/food',
      routes: [{id: 'hello', transport: 'http', method: 'GET', path: 'hello'}],
    });
  });
});

describe('planCreate', () => {
  let outDir: string;

  const options = (overrides: Partial<CreateOptions> = {}): CreateOptions => ({
    name: 'sample-widget',
    outDir,
    ...overrides,
  });

  const fileContents = (plan: ReturnType<typeof planCreate>, path: string): string => {
    const file = plan.files.find((entry) => entry.path === path);

    if (file === undefined) {
      throw new Error(`expected generated file ${path}, got: ${plan.files.map((f) => f.path).join(', ')}`);
    }

    return file.contents;
  };

  beforeEach(() => {
    outDir = mkdtempSync(join(tmpdir(), 'mndw-create-plan-'));
  });

  afterEach(() => {
    rmSync(outDir, {recursive: true, force: true});
  });

  it('renders a vanilla widget importing @mndw/sdk with host tokens and no placeholders left', () => {
    const plan = planCreate(options({name: 'my-widget', framework: 'vanilla', type: 'widget'}));

    const index = fileContents(plan, 'src/index.ts');
    const css = fileContents(plan, 'src/index.css');

    expect(index).toContain('@mndw/sdk');
    expect(index).toContain('mndw-my-widget');
    expect(index).not.toContain('l10n-probe');
    expect(index).not.toContain('__MNDW_');
    expect(css).toContain('var(--mndw-');
    expect(css).not.toContain('__MNDW_');
  });

  it('builds the vanilla template with DOM APIs instead of innerHTML', () => {
    const plan = planCreate(options({name: 'my-widget', framework: 'vanilla', type: 'widget'}));
    const index = fileContents(plan, 'src/index.ts');

    expect(index).toContain('document.createElement');
    expect(index).toContain('textContent');
    expect(index).toContain('.append(');
    expect(index).not.toContain('innerHTML');
  });

  it('emits manifest.json and package.json for every plugin', () => {
    const plan = planCreate(options({name: 'my-widget', framework: 'vanilla', type: 'widget'}));

    const manifest = JSON.parse(fileContents(plan, 'manifest.json')) as {name: string; manifestVersion: number};
    const pkg = JSON.parse(fileContents(plan, 'package.json')) as {
      devDependencies: Record<string, string>;
    };

    expect(manifest.name).toBe('my-widget');
    expect(manifest.manifestVersion).toBe(1);
    expect(pkg.devDependencies['@mndw/sdk']).toBeDefined();
  });

  it('renders a svelte plugin with an App.svelte component', () => {
    const plan = planCreate(options({name: 'sv', framework: 'svelte', type: 'widget'}));

    const app = fileContents(plan, 'src/App.svelte');

    expect(app).toContain('@mndw/sdk');
    expect(app).toContain('var(--mndw-');
    expect(app).not.toContain('__MNDW_');
    expect(fileContents(plan, 'src/index.ts')).toContain('App.svelte');
  });

  it.each(
    [
      {
        template: 'vanilla',
        framework: 'vanilla',
        backend: undefined,
        type: 'widget',
        source: 'src/index.ts',
        styles: 'src/index.css',
      },
      {
        template: 'Svelte',
        framework: 'svelte',
        backend: undefined,
        type: 'widget',
        source: 'src/App.svelte',
        styles: 'src/App.svelte',
      },
      {
        template: 'Vue',
        framework: 'vue',
        backend: undefined,
        type: 'widget',
        source: 'src/App.vue',
        styles: 'src/App.vue',
      },
      {
        template: 'Angular',
        framework: 'angular',
        backend: undefined,
        type: 'widget',
        source: 'src/app.component.ts',
        styles: undefined,
      },
      {
        template: 'Go',
        framework: 'vanilla',
        backend: 'go',
        type: 'page',
        source: 'src/index.ts',
        styles: 'src/index.css',
      },
    ] as const,
  )('scopes the $template template under its manifest name', ({framework, backend, type, source, styles}) => {
    const plan = planCreate(options({name: 'scope-check', framework, backend, type}));
    const manifest = JSON.parse(fileContents(plan, 'manifest.json')) as {name: string};
    const markup = fileContents(plan, source);
    const scoped = markup.includes(`class="${manifest.name}"`)
      || markup.includes(`className = '${manifest.name}'`);

    expect(scoped).toBe(true);

    if (styles !== undefined) {
      const styleText = fileContents(plan, styles);
      const css = styles.endsWith('.css')
        ? styleText
        : styleText.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';

      expect(findUnscopedCssSelectors(css, manifest.name)).toEqual([]);
    }
  });

  it('generates a Svelte template without state_referenced_locally warnings', () => {
    const plan = planCreate(options({name: 'sv', framework: 'svelte', type: 'widget'}));
    const result = compile(fileContents(plan, 'src/App.svelte'), {
      filename: 'src/App.svelte',
      generate: 'client',
      dev: true,
      warningFilter: mndwSvelteWarningFilter,
    });

    expect(result.warnings.map((warning) => warning.code)).not.toContain('state_referenced_locally');
  });

  it('renders a vue plugin with an App.vue component and env shim', () => {
    const plan = planCreate(options({name: 'vw', framework: 'vue', type: 'widget', backend: 'sh'}));

    expect(fileContents(plan, 'src/App.vue')).toContain('translator.t(\'status.backend-response\')');
    expect(fileContents(plan, 'src/App.vue')).not.toContain('__MNDW_LABEL__');
    expect(fileContents(plan, 'src/index.ts')).toContain('App.vue');
    expect(fileContents(plan, 'src/env.d.ts')).toContain('declare module \'*.vue\'');
  });

  it('renders an angular plugin with app.component.ts and angular compiler options', () => {
    const plan = planCreate(options({name: 'ng', framework: 'angular', type: 'widget', backend: 'sh'}));
    const app = fileContents(plan, 'src/app.component.ts');

    expect(app).toContain('translator.t(\'action.call-backend\')');
    expect(app).toContain('translator.t(\'status.backend-response\')');
    expect(app).toContain('padding:var(--mndw-space-4)');
    expect(app).not.toContain('padding:16px');
    expect(fileContents(plan, 'src/index.ts')).toContain('createAngularPluginInstance');
    expect(fileContents(plan, 'src/index.ts')).toContain('export async function createInstance');
    expect(fileContents(plan, 'src/index.ts')).toContain('provideTranslator');
    expect(fileContents(plan, 'src/index.ts')).not.toContain('createApplication');
    expect(app).toContain('from \'@mndw/sdk/angular\'');
    expect(app).toContain('<mndw-button');
    expect(app).toContain('this.ctx.backend.call<{message: string}>(\'hello\', {as: \'json\'})');
    expect(app).not.toContain('mndw-table');
    expect(app).not.toContain('data-theme');
    expect(JSON.parse(fileContents(plan, 'tsconfig.json'))).toHaveProperty('angularCompilerOptions');
  });

  it.each(
    [
      {name: 'vanilla', framework: 'vanilla', backend: 'sh', path: 'src/index.ts'},
      {name: 'Svelte', framework: 'svelte', backend: 'sh', path: 'src/App.svelte'},
      {name: 'Vue', framework: 'vue', backend: 'sh', path: 'src/App.vue'},
      {name: 'Angular', framework: 'angular', backend: 'sh', path: 'src/app.component.ts'},
      {name: 'Go backend', framework: 'vanilla', backend: 'go', path: 'src/index.ts'},
    ] as const,
  )('generates a minimal $name scaffold with backend action and shared button', ({framework, backend, path}) => {
    const plan = planCreate(options({name: 'minimal-plugin', framework, backend, type: 'widget'}));
    const source = fileContents(plan, path);

    expect(source).toContain('plugin.title');
    expect(source).toMatch(/backend\.call<\{message: string\}>\('hello',\s*\{\s*as: 'json',?\s*\}\)/);
    expect(source).toContain('mndw-button');
    expect(source).not.toContain('mndw-table');
    expect(source).not.toContain('data-theme');
    expect(source).not.toContain('Object.assign(');
  });

  it.each(['vanilla', 'svelte', 'vue', 'angular'] as const)(
    'leaves the %s starter without backend UI unless --backend is given',
    (framework) => {
      const sourcePath = framework === 'vanilla'
        ? 'src/index.ts'
        : framework === 'svelte'
        ? 'src/App.svelte'
        : framework === 'vue'
        ? 'src/App.vue'
        : 'src/app.component.ts';
      const withoutBackend = planCreate(options({name: 'plain', framework, type: 'widget'}));
      const withBackend = planCreate(options({name: 'plain', framework, type: 'widget', backend: 'sh'}));

      expect(fileContents(withoutBackend, sourcePath)).not.toContain('backend.call');
      expect(fileContents(withoutBackend, sourcePath)).not.toContain('mndw-button');
      expect(fileContents(withoutBackend, 'src/l10n.test.ts')).not.toContain('createTestBackend');
      expect(fileContents(withBackend, sourcePath)).toContain('backend.call');
      expect(fileContents(withBackend, sourcePath)).toContain('mndw-button');
      expect(fileContents(withBackend, 'src/l10n.test.ts')).toContain('createTestBackend');
    },
  );

  it.each(['vanilla', 'svelte', 'vue', 'angular'] as const)(
    'names a generated %s plugin package mndw-plugin-<name> with the author scripts',
    (framework) => {
      const plan = planCreate(options({name: 'my-widget', framework, type: 'widget'}));
      const pkg = JSON.parse(fileContents(plan, 'package.json')) as {
        name: string;
        scripts: Record<string, string>;
      };

      expect(pkg.name).toBe('mndw-plugin-my-widget');
      expect(pkg.scripts).toEqual({
        dev: 'mndw dev .',
        validate: 'mndw validate .',
        zip: 'mndw zip .',
        test: 'vitest run',
      });

      if (framework === 'vanilla') {
        expect(pkg).not.toHaveProperty('dependencies');
      }
    },
  );

  it('leaves no template markers in a generated plugin', () => {
    for (const framework of ['vanilla', 'svelte', 'vue', 'angular'] as const) {
      for (const backend of [undefined, 'sh'] as const) {
        const plan = planCreate(options({name: 'plain', framework, type: 'widget', backend}));

        for (const file of plan.files) {
          expect(file.contents, `${framework} ${backend ?? 'no backend'} ${file.path}`).not.toContain('__MNDW_');
        }
      }
    }
  });

  it.each(['vanilla', 'svelte', 'vue', 'angular'] as const)(
    'imports the %s test helpers once in both variants',
    (framework) => {
      for (const backend of [undefined, 'sh'] as const) {
        const plan = planCreate(options({name: 'imports', framework, type: 'widget', backend}));
        const test = fileContents(plan, 'src/l10n.test.ts');

        expect(test.match(/from '@mndw\/sdk\/testing'/g)).toHaveLength(1);
      }
    },
  );

  it('renders the Angular device name as an input signal', () => {
    const plan = planCreate(options({name: 'ng', framework: 'angular', type: 'widget', backend: 'sh'}));
    const app = fileContents(plan, 'src/app.component.ts');

    expect(app).toContain(
      'import {CUSTOM_ELEMENTS_SCHEMA, Component, InjectionToken, inject, input, signal} from \'@angular/core\';',
    );
    expect(app.match(/from '@angular\/core'/g)).toHaveLength(1);
    expect(app).toContain('public readonly deviceName = input(\'\');');
    expect(app).toContain('<p>Device: {{ deviceName() }}</p>');
    expect(app).not.toMatch(/\bInput\b/);
  });

  it.skipIf(skipSlowTests)('runs generated framework locale tests without compiler warnings', async () => {
    const root = mkdtempSync(join(REPO_ROOT, 'tooling', 'cli', '.generated-warning-'));
    const vitest = join(REPO_ROOT, 'tooling', 'cli', 'node_modules', '.bin', 'vitest');

    try {
      for (const framework of ['svelte', 'vue', 'angular'] as const) {
        const generatedDir = join(root, framework);

        createPlugin({name: `warning-${framework}`, outDir: generatedDir, framework, type: 'widget'});

        const result = await runProcess(vitest, ['run', 'src/l10n.test.ts'], {cwd: generatedDir});
        const output = `${result.stdout}\n${result.stderr}`;

        expect(result.status, output).toBe(0);
        expect(output).not.toContain('state_referenced_locally');
        expect(output).not.toContain('NG0303');

        if (framework === 'svelte') {
          expect(output).not.toMatch(/a11y_(click_events_have_key_events|no_static_element_interactions)/);
        }
      }
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  }, 60_000);

  it('places the Angular UI packages under dependencies and Angular tooling under devDependencies', () => {
    const plan = planCreate(options({name: 'ng', framework: 'angular', type: 'widget'}));
    const pkg = JSON.parse(fileContents(plan, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    for (
      const dep of [
        '@mndw/sdk',
        '@angular/core',
        '@angular/common',
        '@angular/platform-browser',
        '@angular/compiler',
        'zone.js',
        'typescript',
      ]
    ) {
      expect(pkg.devDependencies[dep]).toBeDefined();
    }

    expect(pkg.devDependencies['@angular/compiler-cli']).toBeUndefined();
    expect(pkg.dependencies).toEqual({
      '@mndw/ui': publishedRange('frontend/ui'),
      '@mndw/ui-angular': publishedRange('frontend/ui-angular'),
    });
  });

  it('places Vue UI packages under dependencies and framework tooling under devDependencies', () => {
    const plan = planCreate(options({name: 'vw', framework: 'vue', type: 'widget'}));
    const pkg = JSON.parse(fileContents(plan, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    expect(pkg.devDependencies['@mndw/sdk']).toBeDefined();
    expect(pkg.devDependencies.vue).toBeDefined();
    expect(pkg.devDependencies['@mndw/cli']).toBeDefined();
    expect(pkg.dependencies).toEqual({
      '@mndw/ui': publishedRange('frontend/ui'),
      '@mndw/ui-vue': publishedRange('frontend/ui-vue'),
    });
  });

  it('generates live i18n regression tests and test dependencies from CLI metadata', () => {
    for (const framework of ['vanilla', 'svelte', 'vue', 'angular'] as const) {
      const plan = planCreate(options({name: `${framework}-plugin`, framework, type: 'widget'}));
      const pkg = JSON.parse(fileContents(plan, 'package.json')) as {
        scripts?: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      const test = fileContents(plan, 'src/l10n.test.ts');

      expect(test).toContain('createTestI18n');
      expect(test).toContain('setLocale');
      expect(pkg.scripts?.test).toBe('vitest run');
      expect(pkg.devDependencies.vitest).toBe('^3.2.7');
      expect(pkg.devDependencies['happy-dom']).toBe('^20.11.1');
      expect(pkg.devDependencies).not.toHaveProperty('intl-messageformat');
    }
  });

  it.each(['svelte', 'vue', 'angular', 'vanilla'] as const)(
    'generates matching English and Russian catalogs for %s',
    (framework) => {
      const plan = planCreate(options({name: `${framework}-plugin`, framework, type: 'widget'}));
      const files = new Map(plan.files.map((file) => [file.path, file]));
      const rawManifest = JSON.parse(files.get('manifest.json')?.contents ?? '{}') as {
        i18n?: {defaultLocale: string; locales: Record<string, string>};
      };

      expect(rawManifest.i18n).toEqual({
        defaultLocale: 'en',
        locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
      });

      const i18n = rawManifest.i18n;

      if (i18n === undefined) {
        return;
      }

      const manifest = validateManifest(rawManifest);
      const pluginDir = join(outDir, framework);
      const catalogs = new Map<string, Record<string, unknown>>();

      for (const [locale, catalogPath] of Object.entries(i18n.locales)) {
        const file = files.get(catalogPath);

        expect(file, `${framework} plan is missing ${catalogPath}`).toBeDefined();

        if (file === undefined) {
          continue;
        }

        const destination = join(pluginDir, catalogPath);

        mkdirSync(dirname(destination), {recursive: true});
        writeFileSync(destination, file.contents);
        catalogs.set(locale, JSON.parse(file.contents) as Record<string, unknown>);
      }

      const source = plan.files
        .filter((file) =>
          file.path.startsWith('src/') && /\.(?:ts|tsx|js|vue|svelte)$/.test(file.path)
          && !file.path.includes('.test.')
        )
        .map((file) => file.contents)
        .join('\n');
      const keys = [...source.matchAll(/\bt\(\s*'([^']+)'/g)].map((match) => match[1] ?? '');

      expect(keys.length).toBeGreaterThan(0);

      for (const [locale, catalog] of catalogs) {
        // The starter keeps mndw's two manifest keys and names the rest by meaning, without a wrapper group.
        expect(catalog, `${framework} ${locale}`).toMatchObject({
          manifest: {label: expect.any(String), description: expect.any(String)},
        });
        expect(catalog, `${framework} ${locale}`).not.toHaveProperty('l10n');

        for (const key of keys) {
          const message = key.split('.').reduce<unknown>((value, segment) => {
            if (typeof value !== 'object' || value === null || Array.isArray(value)) {
              return undefined;
            }

            return (value as Record<string, unknown>)[segment];
          }, catalog);

          expect(message, `${framework} ${locale} is missing ${key}`).toBeTypeOf('string');
        }
      }

      expect(validatePluginCatalogs(pluginDir, manifest, {strict: false})).toEqual([]);
    },
  );

  it('requires ctx.i18n in every generated framework entry', () => {
    for (const framework of ['vanilla', 'svelte', 'vue', 'angular'] as const) {
      const plan = planCreate(options({name: `${framework}-plugin`, framework, type: 'widget'}));
      const source = plan.files
        .filter((file) =>
          file.path.startsWith('src/') && !file.path.endsWith('.css') && !file.path.endsWith('.test.ts')
        )
        .map((file) => file.contents)
        .join('\n');

      expect(source).toContain('ctx.i18n');
      expect(source).not.toContain('FALLBACK_I18N');
      expect(source).not.toContain('providedI18n ??');
    }
  });

  it('adds an executable backend command for --backend sh', () => {
    const plan = planCreate(options({type: 'widget', backend: 'sh'}));

    const script = plan.files.find((entry) => entry.path === 'backend/main.sh');

    expect(script).toBeDefined();
    expect(script?.executable).toBe(true);
    expect(script?.contents).not.toContain('__MNDW_');
    expect(script?.contents.startsWith('#!/bin/sh')).toBe(true);
  });

  it('omits a backend directory when no backend is requested', () => {
    const plan = planCreate(options({type: 'widget'}));

    expect(plan.files.some((entry) => entry.path.startsWith('backend/'))).toBe(false);
  });

  it.each(
    [
      {
        backend: 'go',
        binaryName: 'food',
        checkBackend: undefined,
        command: 'backend/food',
        entryPackage: './cmd/food',
        language: undefined,
        marker: 'GET /hello',
        runtime: undefined,
        source: 'backend/internal/httpapi/server.go',
        files: [
          '.gitignore',
          'backend/cmd/food/main.go',
          'backend/go.mod',
          'backend/integration_test.go',
          'backend/internal/httpapi/server.go',
          'backend/internal/httpapi/server_test.go',
          'i18n/en.json',
          'i18n/ru.json',
          'manifest.json',
          'package.json',
          'src/index.css',
          'src/index.test.ts',
          'src/index.ts',
          'src/l10n.test.ts',
          'src/test-helpers.ts',
        ],
      },
      {
        backend: 'cpp',
        binaryName: 'foo',
        checkBackend:
          'mndw build-backend && mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js',
        command: 'backend/foo',
        entryPackage: 'src',
        language: 'cpp',
        marker: 'mndw::json::Object',
        runtime: 'native-guest',
        source: 'backend/src/main.cpp',
        files: [
          '.gitignore',
          'backend/src/main.cpp',
          'check/hello.js',
          'check/scenario.json',
          'compile_flags.txt',
          'i18n/en.json',
          'i18n/ru.json',
          'manifest.json',
          'package.json',
          'src/index.css',
          'src/index.test.ts',
          'src/index.ts',
          'src/l10n.test.ts',
          'src/test-helpers.ts',
        ],
      },
      {
        backend: 'c',
        binaryName: 'foo',
        checkBackend:
          'mndw build-backend && mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js',
        command: 'backend/foo',
        entryPackage: 'src',
        language: 'c',
        marker: 'mndw_core_http_respond',
        runtime: 'native-guest',
        source: 'backend/src/main.c',
        files: [
          '.gitignore',
          'backend/src/main.c',
          'check/hello.js',
          'check/scenario.json',
          'compile_flags.txt',
          'i18n/en.json',
          'i18n/ru.json',
          'manifest.json',
          'package.json',
          'src/index.css',
          'src/index.test.ts',
          'src/index.ts',
          'src/l10n.test.ts',
          'src/test-helpers.ts',
        ],
      },
      {
        backend: 'lua',
        binaryName: undefined,
        checkBackend: 'mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js',
        command: 'backend/main.lua',
        entryPackage: undefined,
        language: undefined,
        marker: 'mndw.http',
        runtime: 'embedded-lua',
        source: 'backend/main.lua',
        files: [
          '.gitignore',
          'backend/main.lua',
          'check/hello.js',
          'check/scenario.json',
          'i18n/en.json',
          'i18n/ru.json',
          'manifest.json',
          'package.json',
          'src/index.css',
          'src/index.test.ts',
          'src/index.ts',
          'src/l10n.test.ts',
          'src/test-helpers.ts',
        ],
      },
      {
        backend: 'nim',
        binaryName: 'foo',
        checkBackend:
          'mndw build-backend && mndw test-backend . --scenario check/scenario.json -- node --test check/hello.js',
        command: 'backend/foo',
        entryPackage: 'main.nim',
        language: 'nim',
        marker: 'newBackend',
        runtime: 'native-guest',
        source: 'backend/main.nim',
        files: [
          '.gitignore',
          'backend/main.nim',
          'check/hello.js',
          'check/scenario.json',
          'i18n/en.json',
          'i18n/ru.json',
          'manifest.json',
          'package.json',
          'src/index.css',
          'src/index.test.ts',
          'src/index.ts',
          'src/l10n.test.ts',
          'src/test-helpers.ts',
        ],
      },
    ] as const,
  )('renders a complete $backend page scaffold with aligned backend consumers', ({
    backend: backendName,
    binaryName,
    checkBackend,
    command,
    entryPackage,
    language,
    marker,
    runtime,
    source,
    files,
  }) => {
    const plan = planCreate({
      name: 'foo',
      backend: backendName,
      framework: 'vanilla',
      type: 'page',
      outDir: join(tmpdir(), 'mndw-create-template-fixture'),
    });
    const file = (path: string): string => fileContents(plan, path);
    const rawManifest = JSON.parse(file('manifest.json')) as Record<string, unknown>;
    const validated = validateManifest(rawManifest);

    expect(validated.backend).toMatchObject({
      kind: 'service',
      protocolVersion: 1,
      ...(runtime === undefined ? {} : {runtime}),
      ...(backendName === 'lua' || backendName === 'nim' ? {hostServices: {}} : {}),
      command,
      routes: [{id: 'hello', transport: 'http', method: 'GET', path: 'hello', access: 'session'}],
    });
    expect(rawManifest.backend).not.toHaveProperty('hostApi');
    expect(rawManifest.i18n).toEqual({
      defaultLocale: 'en',
      locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
    });
    expect(file('src/index.ts')).toContain('ctx.backend.call<{message: string}>(\'hello\', {as: \'json\'})');
    expect(file(source)).toContain(marker);
    expect(file('i18n/en.json')).toContain('Backend response');
    expect(JSON.parse(file('i18n/en.json'))).not.toHaveProperty('l10n');
    expect(file('i18n/ru.json')).toContain('Ответ сервера');

    const pkg = JSON.parse(file('package.json')) as {
      name?: string;
      mndw?: {backend?: {binaryName?: string; entryPackage?: string; language?: string}};
      scripts?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

    expect(pkg.name).toBe('mndw-plugin-foo');
    expect(pkg.scripts?.dev).toBe('mndw dev .');
    expect(pkg.scripts?.validate).toBe('mndw validate .');
    expect(pkg.scripts?.zip).toBeDefined();
    expect(pkg.scripts?.test).toBeDefined();

    if (backendName === 'lua') {
      expect(pkg.mndw).toBeUndefined();
    } else {
      expect(pkg.mndw?.backend).toEqual({
        binaryName,
        entryPackage,
        ...(language === undefined ? {} : {language}),
      });
    }

    expect(pkg.scripts?.['build-backend']).toBe(backendName === 'lua' ? undefined : 'mndw build-backend');
    expect(pkg.scripts?.['check-backend']).toBe(checkBackend);
    expect(pkg.devDependencies?.['@mndw/cli']).toBe(publishedRange('tooling/cli'));
    expect(pkg.devDependencies?.['@mndw/sdk']).toBe(publishedRange('frontend/sdk'));

    if (backendName !== 'go') {
      expect(pkg.devDependencies).not.toHaveProperty('@rci-tools/core');
      expect(pkg.devDependencies).not.toHaveProperty('rxjs');
    }

    expect(plan.files.map((entry) => entry.path).sort()).toEqual(files);

    for (const entry of plan.files) {
      expect(entry.contents).not.toContain('__MNDW_');
      expect(entry.contents).not.toContain('mndw.local/');
    }
  });

  it.each(
    [
      {backend: 'cpp'},
      {backend: 'c'},
    ] as const,
  )('keeps $backend yyjson defines aligned with the C backend builder', ({backend}) => {
    const plan = planCreate({
      name: 'foo',
      backend,
      framework: 'vanilla',
      type: 'page',
      outDir: join(tmpdir(), 'mndw-create-template-fixture'),
    });
    const contents = plan.files.find((entry) => entry.path === 'compile_flags.txt')?.contents;
    const builder = readFileSync(resolve(REPO_ROOT, 'tooling/cli/src/c-backend-build.ts'), 'utf8');
    const definesBlock = builder.match(/const YYJSON_DEFINES = \[([\s\S]*?)\] as const;/)?.[1];

    expect(contents).toBeDefined();
    expect(definesBlock).toBeDefined();

    const expectedDefines = [...(definesBlock ?? '').matchAll(/'([^']+)'/g)].map((match) => match[1]);
    const templateDefines = (contents ?? '').split('\n').filter((line) => line.startsWith('-DYYJSON_'));

    expect(templateDefines).toEqual(expectedDefines);
  });

  it('uses workspace dependencies inside the repo and version ranges outside it', () => {
    const insidePlan = planCreate({
      name: 'inside-plugin',
      outDir: join(REPO_ROOT, 'packages', 'cli', 'inside-plugin-scaffold'),
      framework: 'svelte',
      type: 'widget',
    });
    const insidePkg = JSON.parse(fileContents(insidePlan, 'package.json')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    expect(insidePkg.devDependencies['@mndw/sdk']).toBe('workspace:*');
    expect(insidePkg.dependencies).toEqual({'@mndw/ui': 'workspace:*', '@mndw/ui-svelte': 'workspace:*'});
    expect(insidePkg.devDependencies.svelte).toBeDefined();
    expect(insidePkg.devDependencies['@mndw/cli']).toBe('workspace:*');

    const outsidePlan = planCreate({name: 'outside-plugin', outDir, framework: 'vanilla', type: 'widget'});
    const outsidePkg = JSON.parse(fileContents(outsidePlan, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    expect(outsidePkg.devDependencies['@mndw/sdk']).toMatch(/^\^/);
    expect(outsidePkg.devDependencies.svelte).toBeUndefined();
    expect(outsidePkg.dependencies ?? {}).toEqual({});
  });

  it('adds rxjs and @rci-tools/core as type-only devDependencies outside the repo', () => {
    const outsidePlan = planCreate({name: 'outside-plugin', outDir, framework: 'vanilla', type: 'widget'});
    const outsidePkg = JSON.parse(fileContents(outsidePlan, 'package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const versions = sharedDependencyVersions();

    expect(outsidePkg.devDependencies.rxjs).toBe(`^${versions.rxjs}`);
    expect(outsidePkg.devDependencies['@rci-tools/core']).toBe(`^${versions['@rci-tools/core']}`);
    expect(outsidePkg.dependencies ?? {}).toEqual({});
  });
});

function installAngularUiCompilerFixtures(pluginDir: string): void {
  const packageRoot = join(pluginDir, 'node_modules', '@mndw');
  const uiRoot = join(packageRoot, 'ui');
  const angularRoot = join(packageRoot, 'ui-angular');

  mkdirSync(uiRoot, {recursive: true});
  mkdirSync(angularRoot, {recursive: true});
  writeFileSync(join(uiRoot, 'package.json'), JSON.stringify({name: '@mndw/ui', types: './index.ts'}));
  writeFileSync(
    join(uiRoot, 'index.ts'),
    `export interface Column<Row> { id: string; label: string; accessor: (row: Row) => unknown; }
export declare function defineMndwUi(): void;
export declare function column<Row>(): (definition: Column<Row>) => Column<Row>;
`,
  );
  writeFileSync(join(angularRoot, 'package.json'), JSON.stringify({name: '@mndw/ui-angular', types: './index.ts'}));
  writeFileSync(
    join(angularRoot, 'index.ts'),
    `import {Directive, Input} from '@angular/core';
import type {Column} from '@mndw/ui';

@Directive({selector: 'mndw-table', standalone: true})
export class MndwTableDirective {
  @Input() public columns: Column<unknown>[] = [];
}

@Directive({selector: '[mndwCell]', standalone: true})
export class MndwCellDirective<Row = unknown> {
  @Input('mndwCell') public id = '';
  public static ngTemplateContextGuard<Row>(
    _directive: MndwCellDirective<Row>,
    _context: unknown,
  ): _context is {$implicit: Row} {
    return true;
  }
}
`,
  );
}

function createStreams(): {input: PassThrough; output: PassThrough} {
  return {input: new PassThrough(), output: new PassThrough()};
}

describe('createPlugin', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-create-write-'));
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  it('rejects an invalid plugin name before writing anything', () => {
    const outDir = join(root, 'bad');

    expect(() => createPlugin({name: 'Bad Name', outDir, type: 'widget'})).toThrow(CliError);
    expect(existsSync(outDir)).toBe(false);
  });

  it('rejects a reserved page route before writing anything', () => {
    const outDir = join(root, 'reserved');

    expect(() => createPlugin({name: 'settings-clone', outDir, type: 'page', route: '/settings'})).toThrow(CliError);
    expect(existsSync(outDir)).toBe(false);
  });

  it('creates Go pages outside the repository with published package ranges', async () => {
    const outside = join(root, 'outside-go');
    const io = createStreams();

    const result = await create({
      name: 'foo',
      outDir: outside,
      backend: 'go',
      framework: 'vanilla',
      type: 'page',
      noInstall: true,
    }, {
      cwd: root,
      env: {},
      stdin: io.input,
      stdout: io.output,
      spawn: vi.fn(),
    });

    const outsidePackage = JSON.parse(readFileSync(join(outside, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    const cliPackage = JSON.parse(readFileSync(resolve(REPO_ROOT, 'tooling/cli/package.json'), 'utf8')) as {
      version: string;
    };
    const sdkPackage = JSON.parse(readFileSync(resolve(REPO_ROOT, 'frontend/sdk/package.json'), 'utf8')) as {
      version: string;
    };
    const cliMetadata = readCliMetadata();

    expect(result.plan.framework).toBe('vanilla');
    expect(outsidePackage.devDependencies['@mndw/cli']).toBe(`^${cliPackage.version}`);
    expect(outsidePackage.devDependencies['@mndw/sdk']).toBe(`^${sdkPackage.version}`);
    expect(outsidePackage.devDependencies.tsx).toBe(cliMetadata.tsxRange);
    expect(outsidePackage.devDependencies.vitest).toBe(cliMetadata.vitestRange);
    expect(outsidePackage.devDependencies['happy-dom']).toBe(cliMetadata.happyDomRange);
    expect(JSON.stringify(outsidePackage)).not.toContain('workspace:');
  });

  it.each(['go', 'cpp', 'c', 'lua', 'nim'] as const)(
    'rejects %s backends with incompatible frameworks or plugin types before writing',
    (backend) => {
      const outside = join(root, `outside-${backend}-widget`);
      const widget = join(root, `widget-${backend}`);

      expect(() => createPlugin({name: 'foo', outDir: outside, backend, framework: 'svelte', type: 'page'}))
        .toThrow(`--backend ${backend} requires --framework vanilla and --type page`);
      expect(() =>
        createPlugin({
          name: 'foo',
          outDir: widget,
          backend,
          framework: 'vanilla',
          type: 'widget',
        })
      ).toThrow(`--backend ${backend} requires --framework vanilla and --type page`);
      expect(existsSync(outside)).toBe(false);
      expect(existsSync(widget)).toBe(false);
    },
  );

  it('refuses a non-empty destination and leaves pre-existing files untouched', () => {
    const occupied = join(root, 'occupied');

    mkdirSync(occupied, {recursive: true});
    writeFileSync(join(occupied, 'keep.txt'), 'keep');

    expect(() => createPlugin({name: 'widget', outDir: occupied, type: 'widget'})).toThrow(/not empty/);
    expect(readFileSync(join(occupied, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(occupied, 'manifest.json'))).toBe(false);
  });

  it('writes an executable backend command and a plain manifest', () => {
    const outDir = join(root, 'be');

    createPlugin({name: 'be-widget', outDir, type: 'widget', backend: 'sh'});

    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(outDir, 'backend', 'main.sh'))).toBe(true);
    // Executable bit set — accessSync throws if the file is not executable.
    expect(() => accessSync(join(outDir, 'backend', 'main.sh'), constants.X_OK)).not.toThrow();
  });

  it('writes the Go template gitignore as .gitignore', () => {
    const outDir = join(REPO_ROOT, 'tooling/cli/.go-gitignore-scaffold');

    try {
      createPlugin({name: 'go-page', outDir, backend: 'go', framework: 'vanilla', type: 'page'});

      expect(existsSync(join(outDir, '.gitignore'))).toBe(true);
      expect(existsSync(join(outDir, 'gitignore'))).toBe(false);
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  const combos: {framework: 'vanilla' | 'svelte' | 'vue' | 'angular'; type: 'widget' | 'page'}[] = [
    {framework: 'vanilla', type: 'widget'},
    {framework: 'vanilla', type: 'page'},
    {framework: 'svelte', type: 'widget'},
    {framework: 'svelte', type: 'page'},
    {framework: 'vue', type: 'widget'},
    {framework: 'vue', type: 'page'},
    {framework: 'angular', type: 'widget'},
    {framework: 'angular', type: 'page'},
  ];

  for (const combo of combos) {
    it.skipIf(skipSlowTests)(
      `generates a ${combo.framework} ${combo.type} that validates, packs, and zips`,
      async () => {
        const outDir = join(root, `${combo.framework}-${combo.type}`);
        const name = `gen-${combo.framework}-${combo.type}`;

        createPlugin({name, outDir, framework: combo.framework, type: combo.type});

        if (combo.framework === 'angular') {
          installAngularUiCompilerFixtures(outDir);
        }

        // validate
        expect(readManifest(outDir).manifest.name).toBe(name);

        // pack
        const packed = await packPlugin(outDir);

        expect(packed.framework).toBe(combo.framework);
        // Angular inlines component styles into the script bundle, so its pack has no CSS file to check.
        expect(existsSync(join(outDir, 'dist', 'index.css'))).toBe(combo.framework !== 'angular');

        if (combo.framework !== 'angular') {
          expect(validatePluginCss(outDir, name, readFileSync(join(outDir, 'dist', 'index.css'), 'utf8')))
            .toEqual([]);
        }

        expect(existsSync(join(outDir, 'dist', 'index.js'))).toBe(true);

        // zip
        const zipped = await zipPlugin(outDir);

        expect(existsSync(zipped.outputPath)).toBe(true);
      },
      // An Angular plugin's scaffold, AOT build and zip took up to 22 s on a loaded CI runner, close to the 30 s default.
      60_000,
    );
  }
});

describe('create package installation', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-create-command-'));
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  it('installs outside the repository with the invoking package manager', async () => {
    const outDir = join(root, 'new-plugin');
    const io = createStreams();
    const child = new EventEmitter() as ChildProcess;
    const spawn = vi.fn(() => child);
    const result = create({
      name: 'new-plugin',
      outDir,
    }, {
      cwd: root,
      env: {npm_config_user_agent: 'pnpm/10.0.0 npm/? node/v22.0.0'},
      stdin: io.input,
      stdout: io.output,
      spawn,
    });

    queueMicrotask(() => child.emit('close', 0, null));
    await expect(result).resolves.toMatchObject({plan: {framework: 'svelte'}});
    expect(spawn).toHaveBeenCalledWith('pnpm', ['install'], {cwd: outDir, stdio: 'inherit'});
  });

  it('does not spawn an installer with --no-install', async () => {
    const outDir = join(root, 'no-install');
    const io = createStreams();
    const spawn = vi.fn();

    await create({name: 'no-install', outDir, noInstall: true}, {
      cwd: root,
      env: {},
      stdin: io.input,
      stdout: io.output,
      spawn,
    });

    expect(spawn).not.toHaveBeenCalled();
    expect(existsSync(join(outDir, 'src', 'App.svelte'))).toBe(true);
  });

  it('keeps the scaffold when dependency installation fails', async () => {
    const outDir = join(root, 'install-fails');
    const io = createStreams();
    const child = new EventEmitter() as ChildProcess;
    const spawn = vi.fn(() => child);
    const result = create({name: 'install-fails', outDir}, {
      cwd: root,
      env: {npm_config_user_agent: 'pnpm/10.0.0'},
      stdin: io.input,
      stdout: io.output,
      spawn,
    });

    queueMicrotask(() => child.emit('close', 1, null));
    await expect(result).rejects.toThrow(/pnpm install/);
    expect(existsSync(join(outDir, 'manifest.json'))).toBe(true);
  });
});

const PNPM_APPROVAL_YAML = [
  '# Written by mndw create: approves the install scripts of the build tools @mndw/cli uses.',
  'packages:',
  '  - "."',
  'allowBuilds:',
  '  "@parcel/watcher": true',
  '  "esbuild": true',
  'onlyBuiltDependencies:',
  '  - "@parcel/watcher"',
  '  - "esbuild"',
  '',
].join('\n');

/** Runs `create --no-install` from `cwd` and returns the plugin's pnpm-workspace.yaml, if any, and the output. */
const createForApprovals = async (
  cwd: string,
  outDir: string,
  env: NodeJS.ProcessEnv,
  pnpmVersion?: () => string | undefined,
): Promise<{workspaceYaml: string | undefined; written: string}> => {
  const io = createStreams();
  let written = '';

  io.output.setEncoding('utf8');
  io.output.on('data', (chunk: string) => {
    written += chunk;
  });
  await create({name: 'approvals', outDir, noInstall: true}, {
    cwd,
    env,
    stdin: io.input,
    stdout: io.output,
    spawn: vi.fn(),
    pnpmVersion,
  });

  const file = join(outDir, 'pnpm-workspace.yaml');

  return {workspaceYaml: existsSync(file) ? readFileSync(file, 'utf8') : undefined, written};
};

describe('create pnpm build approvals', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-create-pnpm-'));
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  it.each(
    [
      ['pnpm/12.23.0 npm/? node/v22.0.0', true],
      ['pnpm/11.0.0 npm/? node/v22.0.0', true],
      ['pnpm/10.34.10 npm/? node/v22.0.0', false],
      ['pnpm/9.15.9 npm/? node/v22.0.0', false],
      ['npm/10.9.0 node/v22.0.0', false],
      ['yarn/4.9.0 npm/? node/v22.0.0', false],
    ] as const,
  )('with %s writes the build approvals: %s', async (userAgent, expected) => {
    const result = await createForApprovals(root, join(root, 'approvals'), {npm_config_user_agent: userAgent});
    const file = join(root, 'approvals', 'pnpm-workspace.yaml');

    expect(result.workspaceYaml).toBe(expected ? PNPM_APPROVAL_YAML : undefined);
    expect(result.written).toBe(
      expected ? `Wrote ${file}: it lets pnpm run the install scripts of @parcel/watcher and esbuild.\n` : '',
    );
  });

  it('asks the pnpm on PATH for its version when a pnpm lockfile chose pnpm', async () => {
    writeFileSync(join(root, 'pnpm-lock.yaml'), '');

    const result = await createForApprovals(root, join(root, 'approvals'), {}, () => '12.23.0');

    expect(result.workspaceYaml).toBe(PNPM_APPROVAL_YAML);
  });

  it('leaves a plugin inside an existing pnpm workspace to the root file and names the command for it', async () => {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "plugins/*"\n');

    const result = await createForApprovals(root, join(root, 'plugins', 'approvals'), {
      npm_config_user_agent: 'pnpm/12.23.0',
    });

    expect(result.workspaceYaml).toBeUndefined();
    expect(result.written).toBe(
      `This plugin installs as part of the pnpm workspace at ${root}; if pnpm stops with ERR_PNPM_IGNORED_BUILDS, `
        + 'run "pnpm approve-builds @parcel/watcher esbuild" there.\n',
    );
  });
});

describe('create defaults and workspace behavior', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-create-command-'));
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  it('uses Svelte without a prompt when stdin or stdout is not a TTY', async () => {
    const outDir = join(root, 'non-interactive');
    const io = createStreams();
    const result = await create({name: 'non-interactive', outDir, noInstall: true}, {
      cwd: root,
      env: {},
      stdin: io.input,
      stdout: io.output,
      spawn: vi.fn(),
    });

    expect(result.plan.framework).toBe('svelte');
    expect(existsSync(join(outDir, 'src', 'App.svelte'))).toBe(true);
  });

  it('writes publishable UI dependency ranges for outside-workspace scaffolds', async () => {
    const io = createStreams();

    for (const framework of ['svelte', 'vue', 'angular'] as const) {
      const outDir = join(root, `${framework}-outside`);

      await create({name: `${framework}-outside`, framework, outDir, noInstall: true}, {
        cwd: REPO_ROOT,
        env: {},
        stdin: io.input,
        stdout: io.output,
        spawn: vi.fn(),
        pnpmVersion: () => undefined,
      });

      const pkg = JSON.parse(readFileSync(join(outDir, 'package.json'), 'utf8')) as {
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      const serialized = JSON.stringify(pkg);

      expect(serialized).not.toContain('workspace:');
      expect(pkg.dependencies).toMatchObject({
        '@mndw/ui': publishedRange('frontend/ui'),
        [`@mndw/ui-${framework}`]: publishedRange(`frontend/ui-${framework}`),
      });
    }
  });

  it('does not install inside the repository and prints the workspace instruction', async () => {
    const outDir = mkdtempSync(join(REPO_ROOT, 'tooling/cli/.create-in-repo-'));
    const io = createStreams();

    io.output.setEncoding('utf8');

    let written = '';

    io.output.on('data', (chunk: string) => {
      written += chunk;
    });

    const spawn = vi.fn();

    try {
      await create({name: 'in-repo', outDir}, {
        cwd: REPO_ROOT,
        env: {},
        stdin: io.input,
        stdout: io.output,
        spawn,
      });

      expect(spawn).not.toHaveBeenCalled();
      expect(written).toContain('Run pnpm install from the repository root.');
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });
});
