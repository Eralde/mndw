import {readFileSync, statSync} from 'node:fs';
import {resolve} from 'node:path';

import type {PluginManifestOutput} from '@mndw/sdk-internal';

import {CliError} from './errors.js';
import type {ProductTarget} from './go-target.js';
import {hasShebang} from './line-endings.js';
import {readPluginPackage} from './plugin-package.js';
import {elfTarget, isElfMagic} from './repo/elf.js';

/** The longest `#!` line the device reads. A longer one is refused there, so it is refused here. */
const MAX_SHEBANG_BYTES = 4096;

/** The script `backend.removeCommand` names, or undefined when the manifest declares none. */
export function removeCommandOf(manifest: PluginManifestOutput): string | undefined {
  return manifest.backend?.removeCommand;
}

function shebangProblem(contents: Buffer): string | undefined {
  const head = contents.subarray(0, MAX_SHEBANG_BYTES);
  const lineEnd = head.indexOf(0x0a);

  if (lineEnd < 0 && contents.length > MAX_SHEBANG_BYTES) {
    return 'its first line is longer than 4096 bytes';
  }

  const line = head.subarray(0, lineEnd < 0 ? head.length : lineEnd).toString('latin1')
    .replace(/\r$/, '');
  const fields = line.slice(2).trim()
    .split(/\s+/)
    .filter((field) => field !== '');
  const [interpreter, ...rest] = fields;

  if (interpreter === undefined) {
    return 'its first line has no program after #!';
  }

  if (interpreter === '/usr/bin/env' || interpreter === '/bin/env') {
    return rest.length === 1 && !/[/\\]/.test(rest[0] ?? '')
      ? undefined
      : 'its #! line must be "#!/usr/bin/env name" with one program name';
  }

  if (!interpreter.startsWith('/')) {
    return `its #! line names "${interpreter}", which is not an absolute path such as /bin/sh`;
  }

  return undefined;
}

const SHELL_SHEBANG = /^#!\s*(?:\S*\/env\s+)?(?:\S*\/)?(?:a?sh|bash)(?:\s|$)/;
const SHEBANG_NOUNSET = /\s-[A-Za-z]*u[A-Za-z]*(?:\s|$)/;
const RECURSIVE_RM = /(?:^|[\s;&|(){}`/])rm\s(?:[^;&|)]*\s)?(?:-[A-Za-z]*[rR][A-Za-z]*|--recursive)(?=[\s;&|)]|$)/;
const NOUNSET = /(?:^|[\s;&|({])set\s(?:[^;&|)]*\s)?(?:-[A-Za-z]*u[A-Za-z]*|-[A-Za-z]*o\s+nounset)(?=[\s;&|)]|$)/;

/**
 * Hints for the author of a shell removal script, as warnings and never errors: a recursive `rm`, and no
 * `set -u`. The script runs as root and mndw does not limit what it deletes. Each line is read alone, with a
 * comment and text in quotes on that line dropped; nothing else is parsed. Wrong hits stay: a here-document,
 * text in quotes over several lines and `echo rm -rf x` look like code. A command built in a variable, run
 * through `sh -c '...'` or written after a `\` line break is missed.
 */
export function removeScriptWarnings(rel: string, contents: Buffer): string[] {
  const lines = contents.toString('utf8').split(/\r?\n/);
  const first = lines[0] ?? '';

  if (!SHELL_SHEBANG.test(first)) {
    return [];
  }

  const code = lines.map((line) => line.replace(/"[^"]*"|'[^']*'/g, '_').replace(/(^|\s)#.*/, '$1'));
  const rmLines = code.flatMap((line, index) => RECURSIVE_RM.test(line) ? [index + 1] : []);
  const warnings: string[] = [];

  if (rmLines.length > 0) {
    warnings.push(
      `${rel}, ${rmLines.length === 1 ? 'line' : 'lines'} ${rmLines.join(', ')}: recursive "rm". The script runs as `
        + 'root, so an empty variable here can delete files that are not the plugin\'s. mndw deletes the plugin\'s '
        + 'own files and data itself.',
    );
  }

  if (!SHEBANG_NOUNSET.test(first) && !code.some((line) => NOUNSET.test(line))) {
    warnings.push(
      `${rel}: "set -u" is not turned on. Without it, a variable that was never set is read as empty text. A `
        + 'variable that is set but empty still needs a check of its own.',
    );
  }

  return warnings;
}

/**
 * Why a file cannot be the removal script, or undefined when it can. A script must start with a `#!` line the
 * device can use. A program must be an ELF file; with a target it must also be built for that target, because the
 * archive carries the binary of one target only.
 */
export function removeCommandProblem(contents: Buffer, target?: ProductTarget): string | undefined {
  if (hasShebang(contents)) {
    return shebangProblem(contents);
  }

  if (!isElfMagic(contents)) {
    return 'it is neither a script that starts with #! (for example #!/bin/sh) nor a program built for the device';
  }

  if (target === undefined) {
    return undefined;
  }

  let built: ProductTarget;

  try {
    built = elfTarget(contents);
  } catch (error) {
    return error instanceof CliError ? error.message : 'it is not a program the device can run';
  }

  return built === target ? undefined : `it is a program for ${built}, but this archive is for ${target}`;
}

/** Throws the plain error for a script or program that cannot be the removal script. */
export function assertRemoveCommand(rel: string, contents: Buffer, target?: ProductTarget): void {
  const problem = removeCommandProblem(contents, target);

  if (problem !== undefined) {
    throw new CliError(`backend.removeCommand "${rel}" cannot be run when the plugin is deleted: ${problem}`);
  }
}

/**
 * `mndw validate`: the script is in the source folder, is a regular file and can be run. The executable bit is
 * not required here: `mndw pack` writes every backend file with mode 0755, so a checkout that lost the bit still
 * packs correctly. A plugin whose backend build script produces the file is not checked before the build, and
 * `mndw pack` reports a file the build did not produce. Returns the warnings of `removeScriptWarnings`.
 */
export function validateRemoveCommandSource(pluginDir: string, manifest: PluginManifestOutput): string[] {
  const rel = removeCommandOf(manifest);

  if (rel === undefined) {
    return [];
  }

  const path = resolve(pluginDir, rel);
  const stat = statSync(path, {throwIfNoEntry: false});

  if (stat === undefined) {
    const buildScript = readPluginPackage(pluginDir)?.mndw?.backendBuildScript;

    if (typeof buildScript === 'string' && buildScript.length > 0) {
      return [];
    }

    throw new CliError(`backend.removeCommand "${rel}" is declared, but the file does not exist: ${path}`);
  }

  if (!stat.isFile()) {
    throw new CliError(`backend.removeCommand "${rel}" is not a regular file: ${path}`);
  }

  const contents = readFileSync(path);

  assertRemoveCommand(rel, contents);

  return removeScriptWarnings(rel, contents);
}
