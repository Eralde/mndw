import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {SHARED_DEPENDENCIES} from '@mndw/sdk-internal/shared-dependencies';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

const hostRoot = join(import.meta.dirname, '..');
// A Node child blocks `eval` and `new Function` the way a script policy without `unsafe-eval` does.
const NO_EVAL_FLAG = '--disallow-code-generation-from-strings';

let outDir: string;
let workDir: string;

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

  // The browser resolves bare specifiers through the import map; this hook does the same for the child.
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
  return specifier in specifiers ? {url: specifiers[specifier], shortCircuit: true} : next(specifier, context);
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
    // The JIT compiler loads first, as in the browser, so an unlinked bundle fails on the blocked eval and not
    // on a missing compiler.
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
