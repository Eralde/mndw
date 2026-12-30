import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {type Metafile, build} from 'esbuild';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  SHARED_DEPENDENCIES,
  pluginDependencies,
  sharedImportMap,
  sharedSpecifiers,
} from '@mndw/sdk-internal/shared-dependencies';
import {packageNameOf} from './lock.js';
import {checkExternalImports, externalImportProblem} from './external-imports.js';

const SHARED = ['rxjs', 'rxjs/operators', '@angular/common', '@mndw/ui'] as const;
const PATH = 'src/index.ts';
const HOST_REQUIRE = createRequire(resolve(import.meta.dirname, '../../../frontend/host/package.json'));
const RXJS_ADVICE =
  'The host provides only rxjs and rxjs/operators of this package: import from there, or do without it.';

function packageExportSpecifiers(packageName: string): string[] {
  let directory = dirname(HOST_REQUIRE.resolve(packageName));

  for (;;) {
    const packageJsonPath = join(directory, 'package.json');

    if (existsSync(packageJsonPath)) {
      const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {name?: string; exports?: unknown};

      if (pkg.name === packageName) {
        if (typeof pkg.exports !== 'object' || pkg.exports === null || Array.isArray(pkg.exports)) {
          return [packageName];
        }

        return Object.keys(pkg.exports as Record<string, unknown>)
          .filter((key) => key === '.' || key.startsWith('./'))
          .map((key) => key === '.' ? packageName : `${packageName}/${key.slice(2).replaceAll('*', 'mndw-probe')}`);
      }
    }

    const parent = dirname(directory);

    if (parent === directory) {
      throw new Error(`Could not find package root for ${packageName}`);
    }

    directory = parent;
  }
}

type CoverageFramework = 'vanilla' | 'vue' | 'angular';

function externalExportCandidates(): Map<CoverageFramework, Set<string>> {
  const candidatesByFramework = new Map<CoverageFramework, Set<string>>();

  for (const dependency of SHARED_DEPENDENCIES) {
    const framework: CoverageFramework = dependency.framework === 'base' ? 'vanilla' : dependency.framework;
    const frameworkExternals = pluginDependencies(framework);
    const packageNames = new Set(dependency.specifiers.map(packageNameOf));
    let candidates = candidatesByFramework.get(framework);

    if (candidates === undefined) {
      candidates = new Set();

      candidatesByFramework.set(framework, candidates);
    }

    for (const packageName of packageNames) {
      for (const specifier of packageExportSpecifiers(packageName)) {
        const isExternal = frameworkExternals.some((entry) => {
          return specifier === entry || specifier.startsWith(`${entry}/`);
        });

        if (isExternal) {
          candidates.add(specifier);
        }
      }
    }
  }

  return candidatesByFramework;
}

async function buildExternalImports(framework: CoverageFramework, candidates: Set<string>): Promise<string[]> {
  const result = await build({
    stdin: {
      contents: [...candidates].map((specifier) => `import ${JSON.stringify(specifier)};`).join('\n'),
      resolveDir: resolve(import.meta.dirname, '../../../frontend/host'),
      sourcefile: 'shared-export-probe.ts',
    },
    bundle: true,
    write: false,
    metafile: true,
    logLevel: 'silent',
    format: 'esm',
    platform: 'browser',
    external: pluginDependencies(framework),
  });

  if (result.metafile === undefined) {
    throw new Error('expected an esbuild metafile');
  }

  return Object.values(result.metafile.outputs)
    .flatMap((output) => output.imports)
    .filter((imported) => imported.external)
    .map((imported) => imported.path);
}

function expectExternalImportMappedOrRefused(specifier: string, importMap: Record<string, string>): void {
  if (importMap[specifier] !== undefined) {
    return;
  }

  const problem = externalImportProblem(PATH, specifier, 'import-statement', sharedSpecifiers());

  expect(problem?.severity, specifier).toBe('error');
  expect(problem?.message, specifier).toContain(specifier);
  expect(problem?.message, specifier).toMatch(/(?:Use|import from|Remove the import)/);

  const dynamicProblem = externalImportProblem(PATH, specifier, 'dynamic-import', sharedSpecifiers());

  expect(dynamicProblem?.severity, specifier).toBe('error');
  expect(dynamicProblem?.message, specifier).toContain(specifier);
}

describe('externalImportProblem', () => {
  it.each([
    ['rxjs/operators', 'import-statement', undefined, undefined],
    [
      'rxjs/internal/Observable',
      'import-statement',
      'error',
      `${PATH} imports rxjs/internal/Observable: the host does not provide this entry, so the plugin will not load. ${RXJS_ADVICE}`,
    ],
    [
      '@angular/common/http',
      'import-statement',
      'error',
      `${PATH} imports @angular/common/http: the host does not provide this entry, so the plugin will not load. `
      + 'Use ctx.device.rci to talk to the device, or ctx.backend for everything else.',
    ],
    [
      '@mndw/ui/styles.css',
      'import-statement',
      'error',
      `${PATH} imports @mndw/ui/styles.css: the host does not provide this entry, so the plugin will not load. Remove the import; the host already loads it.`,
    ],
    [
      'rxjs/ajax',
      'dynamic-import',
      'error',
      `${PATH} dynamically imports rxjs/ajax: the host does not provide this entry, so the import fails when it runs. ${RXJS_ADVICE}`,
    ],
    [
      'rxjs',
      'require-call',
      'warning',
      `${PATH} requires rxjs: browsers have no require(), so this code fails if it runs. Use an import statement instead.`,
    ],
    [
      'd3/x.png',
      'url-token',
      'warning',
      `${PATH} references d3/x.png: CSS imports are URLs and do not use the host's import map, so the browser skips this stylesheet. Use a relative CSS import so mndw bundles it, or remove the import.`,
    ],
    ['https://cdn.example.com/x.js', 'import-statement', undefined, undefined],
  ])('diagnoses %s (%s)', (specifier, kind, severity, message) => {
    const problem = externalImportProblem(PATH, specifier, kind, SHARED);

    expect(problem?.severity ?? undefined).toBe(severity);
    expect(problem?.message ?? undefined).toBe(message);
  });
});

describe('shared package import map coverage', () => {
  it('maps or refuses every exported subpath that esbuild externalizes', async () => {
    const importMap = sharedImportMap();
    const externalized: string[] = [];

    for (const [framework, candidates] of externalExportCandidates()) {
      const imports = await buildExternalImports(framework, candidates);

      expect([...imports].sort(), framework).toEqual([...candidates].sort());
      externalized.push(...imports);

      for (const specifier of imports) {
        expectExternalImportMappedOrRefused(specifier, importMap);
      }
    }

    expect(externalized).toContain('@angular/common/http');
    expect(externalized).toContain('vue/server-renderer');
  });
});

describe('checkExternalImports', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-external-imports-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  function write(rel: string, contents: string): void {
    mkdirSync(dirname(join(dir, rel)), {recursive: true});
    writeFileSync(join(dir, rel), contents);
  }

  async function bundle(entry: string, external: readonly string[] = []): Promise<Metafile> {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      metafile: true,
      logLevel: 'silent',
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      external: [...external],
    });

    if (result.metafile === undefined) {
      throw new Error('expected a metafile');
    }

    return result.metafile;
  }

  it('names the Angular source file for a cached compiled input', async () => {
    const cache = join(dir, 'ng-cache');
    const plugin = join(dir, 'plugin');

    write('plugin/src/app.component.ts', 'import "@angular/common/http";\n');
    write('ng-cache/app.component.js', 'import "@angular/common/http";\n');

    const metafile = await bundle(join(cache, 'app.component.js'), ['@angular/common']);
    const options = {pluginDir: plugin, sharedSpecifiers: ['@angular/common'], angularCacheDir: cache};

    expect(() => checkExternalImports(metafile, options)).toThrow(
      'Plugin will not load:\n  src/app.component.ts imports @angular/common/http: the host does not provide this entry, '
        + 'so the plugin will not load. Use ctx.device.rci to talk to the device, or ctx.backend for everything else.',
    );
  });

  it('ignores an unused library file with an external import', async () => {
    write('src/index.ts', 'import {used} from "unused-lib";\nexport const value = used;\n');
    write(
      'node_modules/unused-lib/package.json',
      JSON.stringify({name: 'unused-lib', type: 'module', sideEffects: false, main: 'index.js'}),
    );
    write(
      'node_modules/unused-lib/index.js',
      'export {used} from "./used.js";\nexport {unused} from "./unused.js";\n',
    );
    write('node_modules/unused-lib/used.js', 'export const used = 1;\n');
    write('node_modules/unused-lib/unused.js', 'import "rxjs/ajax";\nexport const unused = 2;\n');

    const metafile = await bundle(join(dir, 'src/index.ts'), ['rxjs']);

    expect(checkExternalImports(metafile, {pluginDir: dir, sharedSpecifiers: ['rxjs']})).toEqual([]);
  });
});
