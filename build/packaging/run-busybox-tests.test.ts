import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';

const repoRoot = realpathSync(resolve(import.meta.dirname, '../..'));
const runner = join(repoRoot, 'build/packaging/ci/run-busybox-tests.sh');
const inventoryScript = join(repoRoot, 'build/go-each-module.sh');
const ignoredDirectories = new Set(['.nocommit', '.git', 'node_modules', '.cache', 'dist']);
const fixtures: string[] = [];

const goModulesUnder = (root: string, relativeRoots: readonly string[]): string[] => {
  const modules: string[] = [];

  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      if (entry.isDirectory()) {
        if (!ignoredDirectories.has(entry.name)) {
          visit(join(directory, entry.name));
        }
      } else if (entry.name === 'go.mod') {
        modules.push(directory);
      }
    }
  };

  for (const relativeRoot of relativeRoots) {
    const directory = join(root, relativeRoot);

    if (existsSync(directory)) {
      visit(directory);
    }
  }

  return modules.sort();
};

interface DryListResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const runDryList = (script: string, cwd: string): DryListResult => {
  const result = spawnSync('/bin/sh', [script, '--list'], {cwd, encoding: 'utf8'});

  return {status: result.status, stdout: String(result.stdout), stderr: String(result.stderr)};
};

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    rmSync(root, {recursive: true, force: true});
  }
});

describe('run-busybox-tests.sh', () => {
  it('lists every plugin backend module and keeps the compile-only mws-page case', () => {
    const result = runDryList(runner, repoRoot);

    expect(result.status, result.stderr).toBe(0);

    const lines = result.stdout.trim().split('\n');
    const mwsPageBackend = join(repoRoot, 'plugins/builtin/mws-page/backend');

    for (const moduleDir of goModulesUnder(repoRoot, ['plugins/builtin', 'plugins/examples'])) {
      const command = moduleDir === mwsPageBackend
        ? `==> go test in ${moduleDir} (GOWORK=off): go test ./... -run ^$`
        : `==> go test in ${moduleDir} (GOWORK=off): go test ./...`;

      expect(lines).toContain(command);
    }

    expect(lines).toContain(`==> go test in ${mwsPageBackend} (GOWORK=off): go test ./... -run ^$`);
    expect(lines).toContain(
      `==> go test in ${join(repoRoot, 'daemon/mndwd')} (GOWORK=${
        join(repoRoot, 'go.work')
      }): go test ./cmd/mndwd/... ./internal/backend/... ./internal/httpx/...`,
    );
  });

  it('includes a new plugin backend module without editing the runner', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'mndw-busybox-list-')));
    const ciDir = join(root, 'build/packaging/ci');
    const script = join(ciDir, 'run-busybox-tests.sh');

    fixtures.push(root);
    mkdirSync(ciDir, {recursive: true});
    copyFileSync(runner, script);
    copyFileSync(inventoryScript, join(root, 'build/go-each-module.sh'));

    for (
      const [moduleDir, moduleName] of [
        ['plugins/builtin/new-page/backend', 'new-page'],
        ['plugins/examples/new-widget/backend', 'new-widget'],
      ]
    ) {
      mkdirSync(join(root, moduleDir), {recursive: true});
      writeFileSync(join(root, moduleDir, 'go.mod'), `module ${moduleName}\n`);
    }

    mkdirSync(join(root, 'packages/standalone'), {recursive: true});
    writeFileSync(join(root, 'packages/standalone/go.mod'), 'module standalone\n');

    const result = runDryList(script, root);

    expect(result.status, result.stderr).toBe(0);

    const lines = result.stdout.trim().split('\n');

    expect(lines).toContain(
      `==> go test in ${join(root, 'plugins/builtin/new-page/backend')} (GOWORK=off): go test ./...`,
    );
    expect(lines).toContain(
      `==> go test in ${join(root, 'plugins/examples/new-widget/backend')} (GOWORK=off): go test ./...`,
    );
    expect(result.stdout).not.toContain(join(root, 'packages/standalone'));
  });
});
