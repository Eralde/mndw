import {existsSync, readFileSync, readdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {expect, it} from 'vitest';
import {SHARED_DEPENDENCIES} from '@mndw/sdk-internal/shared-dependencies';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const readJson = <T>(path: string): T => {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
};

const workspaceCatalogVersion = (specifier: string): string | undefined => {
  const workspace = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const catalog = workspace.match(/^catalog:\s*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1] ?? '';
  const escapedSpecifier = specifier.replace('/', '\\/');

  return catalog.match(new RegExp(`^\\s*['"]?${escapedSpecifier}['"]?\\s*:\\s*['"]?([^'"\\s]+)['"]?\\s*$`, 'm'))?.[1];
};

const workspacePackageJsonPaths = (): string[] => {
  const workspace = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const packages = workspace.match(/^packages:\s*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1] ?? '';
  const patterns = [...packages.matchAll(/^\s+-\s+["']?([^"'\s]+)["']?\s*$/gm)].map((match) => match[1]);

  return patterns.flatMap((pattern) => {
    const wildcardIndex = pattern.indexOf('*');
    const parent = resolve(repoRoot, pattern.slice(0, wildcardIndex).replace(/\/$/, ''));

    return readdirSync(parent, {withFileTypes: true})
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(parent, entry.name, 'package.json'))
      .filter((path) => existsSync(path));
  });
};

it('pins host-shared RCI packages once, in the catalog', () => {
  expect(workspaceCatalogVersion('@rci-tools/core')).toBe('0.7.0');
  expect(workspaceCatalogVersion('@rci-tools/interfaces')).toBe('0.2.3');
});

it('stamps catalog versions into shared dependencies', () => {
  const coreDependency = SHARED_DEPENDENCIES.find((entry) => entry.specifiers.includes('@rci-tools/core'));
  const interfacesDependency = SHARED_DEPENDENCIES.find((entry) => entry.specifiers.includes('@rci-tools/interfaces'));

  expect(coreDependency?.version).toBe(workspaceCatalogVersion('@rci-tools/core'));
  expect(interfacesDependency?.version).toBe(workspaceCatalogVersion('@rci-tools/interfaces'));
});

it('declares the published peer range', () => {
  const sdk = readJson<{peerDependencies?: Record<string, string>}>(join(repoRoot, 'frontend/sdk/package.json'));

  expect(sdk.peerDependencies?.['@rci-tools/core']).toBe('^0.7.0');
  expect(sdk.peerDependencies?.['@rci-tools/interfaces']).toBe('^0.2.0');
});

it('uses no literal host-shared RCI package version outside the catalog', () => {
  const declarations = workspacePackageJsonPaths().flatMap((path) => {
    const manifest = readJson<{
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    }>(path);

    return ['dependencies', 'devDependencies'].flatMap((field) => {
      const dependencies = manifest[field as 'dependencies' | 'devDependencies'];

      return ['@rci-tools/core', '@rci-tools/interfaces'].flatMap((specifier) => {
        const version = dependencies?.[specifier];

        return version === undefined || version === 'catalog:' ? [] : [{path, field, specifier, version}];
      });
    });
  });

  expect(declarations).toEqual([]);
});
