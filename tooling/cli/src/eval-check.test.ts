import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {build} from 'esbuild';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {findScriptBlockingWarnings} from './eval-check.js';

const BLOCKS_EVAL = 'uses eval or new Function: mndw blocks it in the browser.';

describe('findScriptBlockingWarnings', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-eval-check-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  function write(rel: string, contents: string): void {
    mkdirSync(dirname(join(dir, rel)), {recursive: true});
    writeFileSync(join(dir, rel), contents);
  }

  function installPackage(name: string, source: string): void {
    write(`node_modules/${name}/package.json`, JSON.stringify({name, main: 'index.js'}));
    write(`node_modules/${name}/index.js`, source);
  }

  async function check(index: string, external: readonly string[] = []): Promise<string[]> {
    write('src/index.js', index);

    const result = await build({
      entryPoints: [join(dir, 'src/index.js')],
      bundle: true,
      write: false,
      metafile: true,
      logLevel: 'silent',
      format: 'esm',
      external: ['https://*', 'http://*', ...external],
    });

    return findScriptBlockingWarnings(result.metafile, dir);
  }

  it('names the file that imports an address on another site', async () => {
    const warnings = await check('import x from "https://cdn.example.com/x.js";\nexport const y = x;\n');

    expect(warnings).toEqual([
      'src/index.js imports https://cdn.example.com/x.js: mndw blocks scripts from other sites. '
      + 'Install the package and bundle it.',
    ]);
  });

  it('names the package that calls eval', async () => {
    installPackage('evil-lib', 'export const run = (code) => eval(code);\n');

    const warnings = await check('import {run} from "evil-lib";\nexport const y = run("1");\n');

    expect(warnings).toEqual([`evil-lib ${BLOCKS_EVAL} If the plugin runs this code, it will fail.`]);
  });

  it('names the package that builds a function from a string', async () => {
    installPackage('@scope/maker', 'export const make = (body) => new Function("d", body);\n');

    const warnings = await check('import {make} from "@scope/maker";\nexport const y = make("return d");\n');

    expect(warnings).toEqual([`@scope/maker ${BLOCKS_EVAL} If the plugin runs this code, it will fail.`]);
  });

  it('names the plugin file for its own eval', async () => {
    const warnings = await check('export const y = eval("1");\n');

    expect(warnings).toEqual([`src/index.js ${BLOCKS_EVAL} If the plugin runs this code, it will fail.`]);
  });

  it('does not warn about a bundled file whose code tree shaking dropped', async () => {
    installPackage('unused-lib', 'export const run = (code) => new Function(code);\n');

    expect(await check('import {run} from "unused-lib";\nexport const y = 1;\n')).toEqual([]);
  });

  it('does not warn about lodash reading the global object with Function("return this")()', async () => {
    installPackage('lodash-es', 'export const root = Function("return this")();\n');

    expect(await check('import {root} from "lodash-es";\nexport const y = root;\n')).toEqual([]);
  });

  it('warns about a bundled d3-dsv module with its package name', async () => {
    installPackage('d3-dsv', 'export const make = (body) => new Function("d", body);\n');

    const warnings = await check('import {make} from "d3-dsv";\nexport const y = make("return d");\n');

    expect(warnings).toEqual([`d3-dsv ${BLOCKS_EVAL} If the plugin runs this code, it will fail.`]);
  });

  it('does not warn about d3 imported as a shared external', async () => {
    installPackage('d3', 'export const make = (body) => new Function("d", body);\n');

    expect(await check('import {make} from "d3";\nexport const y = make("return d");\n', ['d3'])).toEqual([]);
  });

  it('warns about indirect and global eval calls', async () => {
    for (const expression of ['(0, eval)("1")', 'window.eval("1")', 'globalThis.eval("1")']) {
      expect(await check(`export const y = ${expression};\n`), expression).toEqual([
        `src/index.js ${BLOCKS_EVAL} If the plugin runs this code, it will fail.`,
      ]);
    }
  });

  it('does not warn about a method named eval or a mention in a comment', async () => {
    expect(
      await check(
        '// eval("x") and new Function("y") are blocked\n'
          + 'const model = {eval: (code) => code};\nexport const y = model.eval("1");\n',
      ),
    ).toEqual([]);
  });

  it('names the Angular source file for a cached compiled input', async () => {
    const pluginDir = join(dir, 'plugin');
    const cacheDir = join(dir, 'ng-cache');

    write('plugin/src/app.component.ts', 'export const run = (code) => new Function(code);\n');
    write('ng-cache/app.component.js', 'export const run = (code) => new Function(code);\n');

    const result = await build({
      entryPoints: [join(cacheDir, 'app.component.js')],
      bundle: true,
      write: false,
      metafile: true,
      logLevel: 'silent',
      format: 'esm',
    });
    const warnings = findScriptBlockingWarnings(result.metafile, pluginDir, cacheDir);

    expect(warnings).toEqual([`src/app.component.ts ${BLOCKS_EVAL} If the plugin runs this code, it will fail.`]);
  });

  it('prints nothing for a clean plugin', async () => {
    expect(await check('export const y = 1;\n')).toEqual([]);
  });
});
