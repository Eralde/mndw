import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';

import {type ProductTarget} from './go-target.js';

/** The only Zig release this CLI builds with, for Nim, C and C++ backends alike. */
export const ZIG_VERSION = '0.17.1';

const ZIG_INSTALL_SOURCE = 'ziglang.org archive or Homebrew';

export interface BuildSpawnOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly encoding?: 'utf8';
  readonly stdio?: 'inherit' | 'pipe';
}

export interface BuildSpawnResult {
  readonly error?: Error;
  readonly status: number | null;
  readonly signal?: NodeJS.Signals | null;
  readonly stdout?: string | Buffer | null;
  readonly stderr?: string | Buffer | null;
}

export type BuildSpawn = (command: string, args: string[], options: BuildSpawnOptions) => BuildSpawnResult;

export type ZigToolchainResult =
  | {readonly available: true; readonly zig: string}
  | {readonly available: false; readonly reason: string};

export interface ZigTarget {
  readonly triple: string;
  readonly cpu?: string;
}

/** Zig target per product target; `scripts/zig-cc-wrapper.sh` carries the same table for the Nim build. */
export const ZIG_TARGETS: Record<ProductTarget, ZigTarget> = {
  aarch64: {triple: 'aarch64-linux-musl'},
  mips: {triple: 'mips-linux.4.9-musleabi', cpu: 'mips32r2'},
  mipsel: {triple: 'mipsel-linux.4.9-musleabi', cpu: 'mips32r2'},
};

export const defaultBuildSpawn: BuildSpawn = (command, args, options) => {
  const result = spawnSync(
    command,
    args,
    {
      cwd: options.cwd,
      env: options.env,
      encoding: options.encoding,
      stdio: options.stdio ?? 'inherit',
    },
  );

  return {
    error: result.error,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
};

function outputText(value: string | Buffer | null | undefined): string {
  return value === undefined || value === null ? '' : value.toString();
}

/** Runs a toolchain's version command; `reason` is set when the tool cannot run at all. */
export function runToolVersion(
  tool: string,
  command: string,
  args: string[],
  wanted: {readonly version: string; readonly installSource: string},
  options: {readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly spawn: BuildSpawn},
): {readonly output: string; readonly reason?: string} {
  const result = options.spawn(
    command,
    args,
    {
      cwd: options.cwd,
      env: options.env,
      encoding: 'utf8',
      stdio: 'pipe',
    },
  );
  const output = `${outputText(result.stdout)}\n${outputText(result.stderr)}`.trim();

  if (result.error !== undefined || result.status !== 0 || (result.signal !== undefined && result.signal !== null)) {
    return {
      output,
      reason:
        `${tool} ${wanted.version} is required; install ${tool} ${wanted.version} (${wanted.installSource}) and retry`,
    };
  }

  return {output};
}

/** The Zig command to run: `$ZIG` when set, else `zig` from PATH. */
export function zigCommand(): string {
  return process.env.ZIG ?? 'zig';
}

/** Checks that the Zig on hand is exactly the version this CLI release supports. */
export function checkZigToolchain(
  options: {readonly spawn?: BuildSpawn; readonly cwd?: string; readonly zigCommand?: string} = {},
): ZigToolchainResult {
  const zig = runToolVersion(
    'Zig',
    options.zigCommand ?? zigCommand(),
    ['version'],
    {version: ZIG_VERSION, installSource: ZIG_INSTALL_SOURCE},
    {cwd: resolve(options.cwd ?? process.cwd()), env: process.env, spawn: options.spawn ?? defaultBuildSpawn},
  );

  if (zig.reason !== undefined) {
    return {available: false, reason: zig.reason};
  }

  const found = zig.output.trim();

  if (found !== ZIG_VERSION) {
    const foundText = found.length === 0 ? 'an unrecognized version' : `version ${found}`;

    return {
      available: false,
      reason: `Zig ${ZIG_VERSION} is required (found ${foundText}); install Zig ${ZIG_VERSION} `
        + `(${ZIG_INSTALL_SOURCE}) and retry`,
    };
  }

  return {available: true, zig: found};
}

/**
 * The build environment for one Zig run. Zig's global cache holds its musl and libc++ builds per target, so it
 * survives the build: the caller's ZIG_GLOBAL_CACHE_DIR passes through untouched, and without one Zig uses its own
 * default. Only the local cache is per build.
 */
export function zigBuildEnvironment(localCacheDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ZIG_LOCAL_CACHE_DIR: localCacheDir,
  };
}
