import fs from 'node:fs';
import path from 'node:path';
import type {SharedDependency} from '@mndw/sdk-internal/shared-dependencies';
import {type BuildOptions, build} from 'esbuild';

/**
 * Build settings that decide how esbuild resolves a package (platform, format and their conditions).
 * The shared bundles and the version check both use these, so the check sees the file the bundle gets.
 */
export const SHARED_BUILD_CONTEXT = {
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
} as const satisfies BuildOptions;

/** `@scope/name/sub/path` -> `@scope/name`; `name/sub` -> `name`. */
export function packageNameOf(specifier: string): string {
  const parts = specifier.split('/');

  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/**
 * Resolves each specifier the way esbuild resolves an import from `resolveDir` in the shared bundle
 * build. Subpath exports and conditions are esbuild's own, not a re-implementation.
 */
async function resolveFiles(specifiers: readonly string[], resolveDir: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const failures: string[] = [];

  await build({
    ...SHARED_BUILD_CONTEXT,
    write: false,
    logLevel: 'silent',
    stdin: {contents: '', resolveDir, loader: 'js'},
    plugins: [{
      name: 'resolve-shared-specifiers',
      setup(pluginBuild) {
        pluginBuild.onStart(async () => {
          for (const specifier of specifiers) {
            const result = await pluginBuild.resolve(specifier, {kind: 'import-statement', resolveDir});

            if (result.errors.length > 0) {
              failures.push(`${specifier}: ${result.errors.map((error) => error.text).join('; ')}`);
            } else if (result.path === '' || result.external || result.namespace !== 'file') {
              // A disabled, external or virtual module has no package.json to read a version from.
              failures.push(`${specifier}: resolves to no file on disk`);
            } else {
              files.set(specifier, result.path);
            }
          }
        });
      },
    }],
  });

  if (failures.length > 0) {
    throw new Error(`Shared dependency specifiers do not resolve from ${resolveDir}:\n  ${failures.join('\n  ')}`);
  }

  return files;
}

/** Version of the package that owns `file`: the nearest `package.json` above it named `packageName`. */
function resolvedPackageVersion(file: string, packageName: string): string {
  let directory = path.dirname(file);

  for (;;) {
    const manifestPath = path.join(directory, 'package.json');

    if (fs.existsSync(manifestPath)) {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {name?: unknown; version?: unknown};

      // Nested package.json files (module-type markers) carry another name or none; keep walking up.
      if (manifest.name === packageName) {
        if (typeof manifest.version !== 'string') {
          throw new Error(`${manifestPath} has no version`);
        }

        return manifest.version;
      }
    }

    const parent = path.dirname(directory);

    if (parent === directory) {
      throw new Error(`No package.json named ${packageName} above ${file}`);
    }

    directory = parent;
  }
}

type VersionedEntry = Pick<SharedDependency, 'bundle' | 'version' | 'specifiers' | 'entryPoint'>;

/** Every module specifier an entry makes esbuild load: its public specifiers plus its entry point. */
const checkedSpecifiers = (entry: VersionedEntry): string[] => {
  return [...new Set([...entry.specifiers, ...(entry.entryPoint === undefined ? [] : [entry.entryPoint])])];
};

/**
 * Fails when a declared shared-dependency version differs from the version of the package esbuild
 * actually bundles from `resolveDir`. Checks every specifier of every entry, so subpath exports and
 * entries that co-bundle several specifiers are covered; the stamp is exact, not a range.
 */
export async function verifySharedVersions(entries: readonly VersionedEntry[], resolveDir: string): Promise<void> {
  const files = await resolveFiles([...new Set(entries.flatMap(checkedSpecifiers))], resolveDir);
  const mismatches: string[] = [];

  for (const entry of entries) {
    for (const specifier of checkedSpecifiers(entry)) {
      const packageName = packageNameOf(specifier);
      const file = files.get(specifier);

      if (file === undefined) {
        throw new Error(`Shared dependency specifier ${specifier} was not resolved`);
      }

      const resolved = resolvedPackageVersion(file, packageName);

      if (resolved !== entry.version) {
        mismatches.push(
          `${packageName} (${specifier}, bundle ${entry.bundle}): declared ${entry.version}, resolved ${resolved}`,
        );
      }
    }
  }

  if (mismatches.length > 0) {
    throw new Error(
      `Shared dependency versions do not match the resolved packages:\n  ${mismatches.join('\n  ')}\n`
        + 'Update the version in frontend/sdk-internal/src/shared-dependencies.ts, then run pnpm generate-contracts.',
    );
  }
}
