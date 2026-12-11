import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {
  pnpmRequiresBuildApproval,
  pnpmVersionFromUserAgent,
  pnpmWorkspaceRoot,
  workspacePackagePatterns,
} from './pnpm-workspace.js';

describe('pnpm version', () => {
  it.each([['9.15.9', false], ['10.34.10', false], ['11.0.0', true], ['12.23.0', true], ['next', false]] as const)(
    'pnpm %s requires approved builds: %s',
    (version, expected) => {
      expect(pnpmRequiresBuildApproval(version)).toBe(expected);
    },
  );

  it.each(
    [
      ['pnpm/12.23.0 npm/? node/v22.23.5 linux arm64', '12.23.0'],
      ['npm/10.9.0 node/v22.23.5 linux arm64', undefined],
      [undefined, undefined],
    ] as const,
  )('reads the pnpm version from the user agent %s', (userAgent, expected) => {
    expect(pnpmVersionFromUserAgent(userAgent)).toBe(expected);
  });
});

describe('workspacePackagePatterns', () => {
  it.each(
    [
      ['packages:\n  - "plugins/*"\n  # tools\n  - \'tools/*\' # comment\n- apps/**\ncatalog: {}\n', [
        'plugins/*',
        'tools/*',
        'apps/**',
      ]],
      ['packages: ["plugins/*", \'!plugins/old\']\n', ['plugins/*', '!plugins/old']],
      ['packages: ["plugins/{a,p}", "x,y"]\n', ['plugins/{a,p}', 'x,y']],
      ['\uFEFFpackages:\n  - "plugins/*"\n', ['plugins/*']],
      ['"packages":\n  - "plugins/*"\n', ['plugins/*']],
      ['allowBuilds:\n  esbuild: true\n', []],
      ['packages: plugins/*\n', undefined],
      ['packages:\n  ["plugins/*"]\n', undefined],
    ] as const,
  )('reads %j', (yaml, expected) => {
    expect(workspacePackagePatterns(yaml)).toEqual(expected);
  });
});

describe('pnpmWorkspaceRoot', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-pnpm-workspace-'));
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  const writeWorkspace = (yaml: string): void => {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), yaml);
  };

  it('is undefined without a workspace file above the folder', () => {
    expect(pnpmWorkspaceRoot(join(root, 'plugin'))).toBeUndefined();
  });

  it.each(
    [
      ['plugins/new', true],
      ['modules/b', true],
      ['modules/c', false],
      ['plugins/old', false],
      ['apps/a/b', true],
      ['libs', true],
      ['tools/new', false],
    ] as const,
  )('follows the nearest file packages globs for %s', (path, listed) => {
    writeWorkspace(
      'packages:\n  - "plugins/*"\n  - "!plugins/old"\n  - "apps/**"\n  - "./modules/{a,b}/"\n  - "libs/**"\n',
    );

    expect(pnpmWorkspaceRoot(join(root, ...path.split('/')))).toBe(listed ? root : undefined);
  });

  it('is undefined below a workspace file without packages, as pnpm approve-builds writes it', () => {
    writeWorkspace('allowBuilds:\n  esbuild: true\n');

    expect(pnpmWorkspaceRoot(join(root, 'plugin'))).toBeUndefined();
  });

  it('uses the nearest file, not a workspace further up', () => {
    writeWorkspace('packages:\n  - "**"\n');
    mkdirSync(join(root, 'nested'));
    writeFileSync(join(root, 'nested', 'pnpm-workspace.yaml'), 'packages:\n  - "."\n');

    expect(pnpmWorkspaceRoot(join(root, 'nested', 'plugin'))).toBeUndefined();
  });

  it.each(
    [
      ['packages: plugins/*\n', 'plugin'],
      ['packages:\n  - "plugin[s]/*"\n', 'tools/new'],
      ['packages:\n  - "plugins/{a"\n', 'tools/new'],
      ['packages: ["plugins/{a,p}"]\n', 'plugins/p'],
    ] as const,
  )('counts %j as listing %s', (yaml, path) => {
    writeWorkspace(yaml);

    expect(pnpmWorkspaceRoot(join(root, ...path.split('/')))).toBe(root);
  });
});
