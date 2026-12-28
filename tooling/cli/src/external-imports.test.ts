import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {type Metafile, build} from 'esbuild';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {checkExternalImports, externalImportProblem} from './external-imports.js';

const SHARED = ['rxjs', 'rxjs/operators', '@angular/common', '@mndw/ui'] as const;
const PATH = 'src/index.ts';
const RXJS_ADVICE =
  'The host provides only rxjs and rxjs/operators of this package: import from there, or do without it.';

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
      '@mndw/ui/styles.css',
      'import-statement',
      'error',
      `${PATH} imports @mndw/ui/styles.css: the host does not provide this entry, so the plugin will not load. Remove the import; the host already loads it.`,
    ],
    [
      'rxjs/ajax',
      'dynamic-import',
      'warning',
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
        + 'so the plugin will not load. The host provides only @angular/common of this package: import from there, or do without it.',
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
