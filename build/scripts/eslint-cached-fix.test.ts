import {spawnSync} from 'node:child_process';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

const SCRIPT = new URL('./eslint-cached-fix.mjs', import.meta.url).pathname;
const CONFIG = 'export default [{rules: {curly: "error", "no-console": "warn", "no-debugger": "error"}}];\n';
const FIXABLE_SOURCE = 'export const f = (a) => {\n  if (a) return 1;\n  return 2;\n};\n';
const FIXED_SOURCE = 'export const f = (a) => {\n  if (a) {return 1;}\n  return 2;\n};\n';

const temporaryDirectories: string[] = [];

const makeProject = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'mndw-eslint-cached-fix-'));

  temporaryDirectories.push(root);
  await writeFile(join(root, 'eslint.config.mjs'), CONFIG, 'utf8');
  await Promise.all(Object.entries(files).map(([name, source]) => writeFile(join(root, name), source, 'utf8')));

  return root;
};

const lint = (root: string, ...extra: string[]): {status: number | null; stdout: string; stderr: string} => {
  const result = spawnSync(
    process.execPath,
    [SCRIPT, '--config', join(root, 'eslint.config.mjs'), '--cache-location', join(root, '.cache/lint'), ...extra, '.'],
    {cwd: root, encoding: 'utf8'},
  );

  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
};

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, {recursive: true, force: true})));
});

describe('eslint-cached-fix', () => {
  it('fixes only what a fixer can change and reports the rest, as `eslint --fix` does', async () => {
    const root = await makeProject({
      'fixable.js': FIXABLE_SOURCE,
      'unfixable.js': 'console.log(1);\n',
    });
    const first = lint(root);

    expect(await readFile(join(root, 'fixable.js'), 'utf8')).toBe(FIXED_SOURCE);
    expect(first.status).toBe(0);
    expect(first.stdout).toContain('unfixable.js');
    expect(first.stdout).toContain('no-console');
    expect(first.stdout).not.toContain('/fixable.js');
    expect(lint(root).stdout).toBe(first.stdout);
  });

  it('fixes a file that the cache holds from a --no-fix run, and exits 1 while an error is left', async () => {
    const root = await makeProject({'fixable.js': FIXABLE_SOURCE, 'error.js': 'debugger;\n'});
    const check = lint(root, '--no-fix');

    expect(await readFile(join(root, 'fixable.js'), 'utf8')).toBe(FIXABLE_SOURCE);
    expect(check.status).toBe(1);
    expect(check.stdout).toContain('curly');

    // The check run cached the result of `fixable.js` with its fixable count; the fix run must still act on it.
    const fixed = lint(root);

    expect(await readFile(join(root, 'fixable.js'), 'utf8')).toBe(FIXED_SOURCE);
    expect(fixed.status).toBe(1);
    expect(fixed.stdout).not.toContain('curly');
    expect(fixed.stdout).toContain('no-debugger');
  });

  it('ends a run that cannot start with one line and exit 2, as the ESLint CLI does', async () => {
    const root = await makeProject({'a.js': 'export const a = 1;\n'});

    await writeFile(join(root, 'eslint.config.mjs'), 'export default [{rules: {"no-such-rule": "error"}}];\n', 'utf8');

    const result = lint(root);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
  });
});
