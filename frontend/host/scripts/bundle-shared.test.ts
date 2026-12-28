import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {SHARED_DEPENDENCIES} from '@mndw/sdk-internal/shared-dependencies';
import {buildSync} from 'esbuild';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

const hostRoot = join(import.meta.dirname, '..');
// A message only the compiler holds: a bundle that holds it has inlined the compiler.
const COMPILER_ONLY_TEXT = 'Unexpected closing tag';
// A Node child blocks `eval` and `new Function` the way a script policy without `unsafe-eval` does.
const NO_EVAL_FLAG = '--disallow-code-generation-from-strings';

let outDir: string;
let workDir: string;

function bundleFile(bundle: string): string {
  const entry = SHARED_DEPENDENCIES.find((candidate) => candidate.bundle === bundle);

  expect(entry, bundle).toBeDefined();

  return join(outDir, `${bundle}@${entry?.version}.js`);
}

/** Every module the file imports, statically or through `import()`, as esbuild reads the syntax. */
function importsOf(file: string): string[] {
  const {metafile} = buildSync({
    stdin: {contents: readFileSync(file, 'utf8'), loader: 'js'},
    bundle: false,
    format: 'esm',
    write: false,
    metafile: true,
    logLevel: 'silent',
  });

  return Object.values(metafile.outputs).flatMap((output) => output.imports.map((imported) => imported.path));
}

beforeAll(() => {
  outDir = mkdtempSync(join(tmpdir(), 'mndw-shared-bundles-'));
  workDir = mkdtempSync(join(tmpdir(), 'mndw-shared-load-'));

  execFileSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/bundle-shared.ts', '--out', outDir],
    {
      cwd: hostRoot,
      stdio: 'pipe',
    },
  );

  // The browser resolves bare specifiers through the import map and nothing else; this hook does the same for the
  // child, so a specifier that is missing from the map fails here as it fails there.
  const specifiers: Record<string, string> = {};

  for (const entry of SHARED_DEPENDENCIES) {
    for (const specifier of entry.specifiers) {
      specifiers[specifier] = pathToFileURL(join(outDir, `${entry.bundle}@${entry.version}.js`)).href;
    }
  }

  writeFileSync(
    join(workDir, 'hooks.mjs'),
    `const specifiers = ${JSON.stringify(specifiers)};
export function resolve(specifier, context, next) {
  if (specifier in specifiers) {
    return {url: specifiers[specifier], shortCircuit: true};
  }

  if (/^(?:[.\\/]|file:|node:)/.test(specifier)) {
    return next(specifier, context);
  }

  throw new Error('Not in the import map: ' + specifier);
}
`,
  );
  writeFileSync(
    join(workDir, 'register.mjs'),
    'import {register} from \'node:module\';\nregister(\'./hooks.mjs\', import.meta.url);\n',
  );
}, 120_000);

afterAll(() => {
  rmSync(outDir, {recursive: true, force: true});
  rmSync(workDir, {recursive: true, force: true});
});

describe('shared dependency bundles under a policy without eval', () => {
  it('leaves no Angular partial declaration in the bundles built from Angular library files', () => {
    // angular-core and angular-compiler name `ngDeclare*` as part of their own API; the other two bundle
    // library files that call it.
    for (const bundle of ['angular-common', 'angular-platform-browser']) {
      const entry = SHARED_DEPENDENCIES.find((candidate) => candidate.bundle === bundle);

      expect(entry, bundle).toBeDefined();
      expect(readFileSync(join(outDir, `${bundle}@${entry?.version}.js`), 'utf8'), bundle).not.toContain('ngDeclare');
    }
  });

  it('loads the shared Angular bundles with eval blocked', () => {
    const angular = SHARED_DEPENDENCIES.filter((entry) =>
      entry.framework === 'angular' && entry.bundle !== 'angular-compiler'
    );
    // The compiler loads first, so an unlinked bundle fails on the blocked eval and not on a missing compiler.
    const imports = ['@angular/compiler', ...angular.map((entry) => entry.specifiers[0])]
      .map((specifier) => `await import(${JSON.stringify(specifier)});`)
      .join('\n');

    writeFileSync(
      join(workDir, 'load.mjs'),
      `let blocked = false;
try {
  new Function('return 1');
} catch (error) {
  blocked = error instanceof EvalError;
}
if (!blocked) {
  throw new Error('eval is not blocked in this process');
}
${imports}
`,
    );

    expect(() =>
      execFileSync(
        process.execPath,
        [NO_EVAL_FLAG, '--import', join(workDir, 'register.mjs'), join(workDir, 'load.mjs')],
        {stdio: 'pipe'},
      )
    ).not.toThrow();
  });
});

describe('the Angular compiler stays out of the browser download', () => {
  it('is imported by no shared bundle and is inlined into none', () => {
    // The Angular bundles are linked at build time, so nothing in them needs the compiler. The compiler bundle stays
    // for older packed plugins, and its own file holds the text that tells it apart. `build/angular-plugins-compiler`
    // checks the two builtin plugins.
    expect(readFileSync(bundleFile('angular-compiler'), 'utf8')).toContain(COMPILER_ONLY_TEXT);

    for (const entry of SHARED_DEPENDENCIES.filter((candidate) => candidate.bundle !== 'angular-compiler')) {
      const file = bundleFile(entry.bundle);

      expect(importsOf(file), entry.bundle).not.toContain('@angular/compiler');
      expect(readFileSync(file, 'utf8'), entry.bundle).not.toContain(COMPILER_ONLY_TEXT);
    }
  });

  it('still serves the compiler to a plugin packed with the CLI of 0.7 or 0.8', () => {
    // Such a plugin still has `import '@angular/compiler'`, so it loads only while the import map has the compiler.
    // The import map is the only way the import resolves, so the test fails when the compiler bundle leaves the
    // shared dependencies. The 0.9 policy blocks eval, and the load must work under it.
    writeFileSync(
      join(workDir, 'old-plugin.mjs'),
      'import \'zone.js\';\nimport \'@angular/compiler\';\nimport \'@angular/core\';\n',
    );

    expect(() =>
      execFileSync(
        process.execPath,
        [NO_EVAL_FLAG, '--import', join(workDir, 'register.mjs'), join(workDir, 'old-plugin.mjs')],
        {stdio: 'pipe'},
      )
    ).not.toThrow();
  });
});
