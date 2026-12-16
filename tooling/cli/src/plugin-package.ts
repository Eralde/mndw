import {readFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';

import {type ZodIssue, z} from 'zod';

import {CliError} from './errors.js';

export type BackendLanguage = 'go' | 'nim' | 'c' | 'cpp';

export interface PluginPackage {
  readonly name?: string;
  readonly scripts?: Record<string, string>;
  readonly mndw?: {
    readonly productionEntry?: string;
    readonly backendBuildScript?: string;
    readonly backendAssets?: readonly string[];
    readonly backend?: {
      readonly language?: BackendLanguage;
      readonly binaryName?: string;
      readonly entryPackage?: string;
    };
    readonly cssSelectorAllowlist?: readonly string[];
  };
}

const backendLanguageSchema = z.enum(['go', 'nim', 'c', 'cpp']);
const nonEmptyString = z.string().min(1);
const optionalNonEmptyString = nonEmptyString.optional();
const nonEmptyStringList = z.array(nonEmptyString).min(1);

const backendSchema = z.strictObject({
  language: backendLanguageSchema.optional(),
  binaryName: nonEmptyString.optional(),
  entryPackage: nonEmptyString.optional(),
});

/** Runtime authority for the `mndw` block of a plugin's `package.json`; a typo is an error, not a comment. */
export const pluginPackageMndwSchema = z.strictObject({
  productionEntry: optionalNonEmptyString,
  backendBuildScript: z.string().optional(),
  backendAssets: nonEmptyStringList.optional(),
  backend: backendSchema.optional(),
  cssSelectorAllowlist: z.array(z.string()).optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isSafeRelativePath(value: string): boolean {
  if (value.length === 0 || isAbsolute(value) || value.startsWith('/') || value.startsWith('\\')) {
    return false;
  }

  return !value.split(/[\\/]/u).some((segment) => segment === '' || segment === '.' || segment === '..');
}

function describeIssue(issue: ZodIssue): string {
  if (issue.code === 'unrecognized_keys') {
    return `unknown key ${issue.keys.map((key) => `"${key}"`).join(', ')}`;
  }

  const path = issue.path.join('.');

  return path === '' ? issue.message : `${path}: ${issue.message}`;
}

function validateMndwMetadata(packagePath: string, value: unknown): void {
  const result = pluginPackageMndwSchema.safeParse(value);

  if (!result.success) {
    throw new CliError(
      `Plugin package mndw at ${packagePath} is invalid: ${result.error.issues.map(describeIssue).join('; ')}`,
    );
  }

  const backendAssets = result.data.backendAssets;

  if (backendAssets === undefined) {
    return;
  }

  const seen = new Set<string>();

  for (const asset of backendAssets) {
    if (!isSafeRelativePath(asset)) {
      throw new CliError(`Plugin package mndw.backendAssets at ${packagePath} must contain safe relative paths`);
    }

    if (seen.has(asset)) {
      throw new CliError(`Plugin package mndw.backendAssets at ${packagePath} contains duplicate path: ${asset}`);
    }

    seen.add(asset);
  }
}

/** Reads optional plugin package metadata with one consistent CLI error contract. */
export function readPluginPackage(pluginDir: string): PluginPackage | null {
  const packagePath = join(pluginDir, 'package.json');
  let contents: string;

  try {
    contents = readFileSync(packagePath, 'utf8');
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }

    if (error instanceof Error) {
      throw new CliError(`Failed to read plugin package at ${packagePath}: ${error.message}`);
    }

    throw error;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(contents);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new CliError(`Failed to parse plugin package at ${packagePath}: ${error.message}`);
    }

    throw error;
  }

  if (!isRecord(parsed) || Array.isArray(parsed)) {
    throw new CliError(`Plugin package at ${packagePath} must contain a JSON object`);
  }

  if (parsed.mndw !== undefined) {
    validateMndwMetadata(packagePath, parsed.mndw);
  }

  return parsed as PluginPackage;
}
