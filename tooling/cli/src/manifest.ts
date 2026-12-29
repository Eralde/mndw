import {readFileSync, statSync} from 'node:fs';
import {resolve} from 'node:path';

import {EXEC_LAUNCHER_NAMES, type PluginManifestOutput, parseJsonDocument, validateManifest} from '@mndw/sdk-internal';
import {pluginManifestSchema} from '@mndw/sdk-internal/manifest-schema';

import {CliError} from './errors.js';
import hostServiceTable from './host-services.generated.json';
import nimSdkServiceTable from './nim-sdk-services.generated.json';
import {resolvePluginDir} from './paths.js';
import {resolveProductionSourceEntry} from './source-entry.js';

export interface LoadedManifest {
  readonly manifest: PluginManifestOutput;
  readonly path: string;
  readonly warnings: string[];
}

const knownManifestKeys = new Set([
  '$schema',
  ...pluginManifestSchema.options.flatMap((option) => Object.keys(option.shape)),
]);

export function unknownManifestKeys(raw: Record<string, unknown>): string[] {
  return Object.keys(raw)
    .filter((key) => !knownManifestKeys.has(key))
    .map((key) => `unknown manifest key "${key}" is ignored`);
}

/**
 * Warnings about a hosted backend's declarations. They are warnings and never errors: the validators accept
 * a service name or version they do not know, because a later mndwd may serve it, and `exec:` is a
 * declaration the user reads at approval.
 */
export function hostWarnings(manifest: PluginManifestOutput): string[] {
  const warnings: string[] = [];
  const backend = manifest.backend;

  if (backend?.kind === 'service' && backend.hostServices !== undefined) {
    for (const [name, version] of Object.entries(backend.hostServices)) {
      const known = Object.hasOwn(hostServiceTable.services, name)
        ? hostServiceTable.services[name as keyof typeof hostServiceTable.services]
        : undefined;

      if (known === undefined) {
        warnings.push(`backend.hostServices names "${name}", a service this mndw version does not know`);
      } else if (version > known) {
        warnings.push(
          `backend.hostServices asks for "${name}" version ${version}; this mndw version knows version ${known}`,
        );
      }
    }
  }

  if (backend?.kind === 'service' && backend.runtime === 'native-guest') {
    const sdkCoreVersion = nimSdkServiceTable.services.core;
    const requestedCoreVersion = backend.hostServices?.core ?? 1;

    if (requestedCoreVersion < sdkCoreVersion) {
      warnings.push(
        `backend.hostServices core version ${requestedCoreVersion} is below the Nim SDK service table requirement ${sdkCoreVersion}`,
      );
    }

    for (const [name, version] of Object.entries(backend.hostServices ?? {})) {
      const known = Object.hasOwn(nimSdkServiceTable.services, name)
        ? nimSdkServiceTable.services[name as keyof typeof nimSdkServiceTable.services]
        : undefined;

      if (known === undefined) {
        warnings.push(`backend.hostServices names "${name}", a service the Nim SDK service table does not include`);
      } else if (version > known) {
        warnings.push(
          `backend.hostServices asks for "${name}" version ${version}; the Nim SDK service table has version ${known}`,
        );
      }
    }
  }

  const launchers: readonly string[] = EXEC_LAUNCHER_NAMES;

  for (const capability of manifest.capabilities ?? []) {
    if (!capability.startsWith('exec:')) {
      continue;
    }

    for (const name of capability.slice('exec:'.length).split(',')) {
      if (name === '*') {
        warnings.push(`capability "${capability}" lets the plugin run any program`);
      } else if (launchers.includes(name)) {
        warnings.push(`capability "${capability}" lets the plugin run any program through "${name}"`);
      }
    }
  }

  return warnings;
}

export function readManifest(pluginDir: string): LoadedManifest {
  const resolvedPluginDir = resolvePluginDir(pluginDir);
  const path = resolve(resolvedPluginDir, 'manifest.json');
  let contents: string;

  try {
    contents = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string') {
      throw new CliError(`Failed to read manifest at ${path}: ${error.message}`);
    }

    throw error;
  }

  let manifest: PluginManifestOutput;
  let warnings: string[];

  try {
    const raw: unknown = parseJsonDocument(contents, 'manifest.json');

    manifest = validateManifest(raw);
    warnings = [...unknownManifestKeys(raw as Record<string, unknown>), ...hostWarnings(manifest)];
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CliError(`Failed to parse manifest at ${path}: ${error.message}`);
    }

    throw error;
  }

  const sourceEntryPath = resolve(resolvedPluginDir, 'src/index.ts');

  try {
    if (!statSync(sourceEntryPath).isFile()) {
      throw new CliError(`Source entry is not a regular file: ${sourceEntryPath}`);
    }
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    if (error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string') {
      const code = (error as NodeJS.ErrnoException).code;
      const message = code === 'ENOENT'
        ? `Missing source entry at ${sourceEntryPath}`
        : `Failed to inspect source entry at ${sourceEntryPath}: ${error.message}`;

      throw new CliError(message);
    }

    throw error;
  }

  resolveProductionSourceEntry(resolvedPluginDir);

  return {manifest, path, warnings};
}
