import {readdirSync} from 'node:fs';
import {join, relative, resolve, sep} from 'node:path';
import {type BackendLanguage} from './plugin-package.js';

/** Folders ignored by source watchers, relative to each watched root. */
const IGNORED_WATCH_FOLDERS = [
  'node_modules',
  'dist',
  '.git',
  '.dev-data',
  '.cache',
  '.gocache',
  'go-build',
] as const;
const ignoredWatchFolders: ReadonlySet<string> = new Set(IGNORED_WATCH_FOLDERS);

/** Backend files written by Go builds rather than edited as source. */
const IGNORED_BACKEND_WATCH_FILES = ['go.sum'] as const;

const NATIVE_BACKEND_SOURCE_EXTENSIONS = [
  '.nim',
  '.nims',
  '.cfg',
  '.c',
  '.cpp',
  '.h',
  '.hh',
  '.hxx',
  '.hpp',
  '.inl',
  '.ipp',
] as const;

export function isNativeBackendLanguage(language: BackendLanguage | undefined): language is 'nim' | 'c' | 'cpp' {
  return language === 'nim' || language === 'c' || language === 'cpp';
}

export interface BackendWatchPolicyOptions {
  readonly backendDir: string;
  /** Resolved manifest command paths. Route enumeration stays with each caller. */
  readonly commands: readonly string[];
  readonly runtime?: string;
  readonly language?: BackendLanguage;
  /** Binary name produced by the package build hook, when it declares one. */
  readonly backendBinaryName?: string;
}

export interface BackendWatchPolicy {
  readonly paths: string[];
  ownsPath(path: string): boolean;
  accepts(path: string): boolean;
}

function toSlashes(path: string): string {
  return path.replaceAll('\\', '/').replace(/\/+$/, '');
}

function isAtOrBelow(path: string, target: string): boolean {
  return path === target || path.startsWith(`${target}${sep}`);
}

/**
 * Whether `path` lies in an ignored folder below one of the watched roots. Only the part below the root is checked,
 * so a plugin kept under a folder such as `~/.cache` is still watched.
 */
export function isInIgnoredFolder(roots: readonly string[], path: string): boolean {
  const target = toSlashes(path);

  return roots.some((root) => {
    const base = toSlashes(root);

    if (!target.startsWith(`${base}/`)) {
      return false;
    }

    const segments = target.slice(base.length + 1).split('/');

    return segments.some((segment) => ignoredWatchFolders.has(segment));
  });
}

/** Builds the common backend path set and file acceptance rule used by both dev servers. */
export function createBackendWatchPolicy(options: BackendWatchPolicyOptions): BackendWatchPolicy {
  const backendDir = resolve(options.backendDir);
  const commands = new Set(options.commands.map((command) => resolve(command)));
  const generatedOutputs = new Set<string>(
    IGNORED_BACKEND_WATCH_FILES.map((fileName) => resolve(backendDir, fileName)),
  );

  try {
    for (const entry of readdirSync(join(backendDir, 'cmd'), {withFileTypes: true})) {
      if (entry.isDirectory()) {
        generatedOutputs.add(resolve(backendDir, entry.name));
      }
    }
  } catch {
    // Shell-only and non-Go plugins may not have a Go command directory.
  }

  const nativeBackend = isNativeBackendLanguage(options.language);

  if (options.backendBinaryName !== undefined) {
    generatedOutputs.add(resolve(backendDir, options.backendBinaryName));
  }

  if (nativeBackend) {
    for (const command of commands) {
      if (!command.endsWith('.lua')) {
        generatedOutputs.add(command);
      }
    }
  }

  const isGeneratedOutput = (path: string): boolean => {
    return [...generatedOutputs].some((output) => isAtOrBelow(path, output));
  };

  return {
    paths: [backendDir],
    ownsPath: (changedPath) => {
      const path = resolve(changedPath);

      return isAtOrBelow(path, backendDir);
    },
    accepts: (changedPath) => {
      const path = resolve(changedPath);

      if (!isAtOrBelow(path, backendDir)) {
        return false;
      }

      if (isInIgnoredFolder([backendDir], path)) {
        return false;
      }

      if (isGeneratedOutput(path)) {
        return false;
      }

      if (options.runtime === 'embedded-lua') {
        return path.endsWith('.lua');
      }

      if (nativeBackend) {
        return NATIVE_BACKEND_SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension));
      }

      const inBackend = relative(backendDir, path);

      return path.endsWith('.go') || path === resolve(backendDir, 'go.mod') || commands.has(path)
        || inBackend.includes(sep);
    },
  };
}
