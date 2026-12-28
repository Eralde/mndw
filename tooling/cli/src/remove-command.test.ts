import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {removeCommandProblem, validateRemoveCommandSource} from './remove-command.js';
import {ELF} from './repo/test-helpers.js';

describe('removeCommandProblem', () => {
  it.each([
    ['a shell script', '#!/bin/sh\necho done\n'],
    ['an env script', '#!/usr/bin/env sh\n'],
    ['an Entware script with arguments', '#!/opt/bin/bash -e\n'],
    ['a script with CRLF line ends', '#!/bin/sh\r\nexit 0\r\n'],
  ])('accepts %s', (_name, text) => {
    expect(removeCommandProblem(Buffer.from(text))).toBeUndefined();
  });

  it.each([
    ['a file with no #! line', 'echo done\n', 'neither a script that starts with #!'],
    ['an empty file', '', 'neither a script that starts with #!'],
    ['a #! line with no program', '#!\n', 'no program after #!'],
    ['a relative interpreter', '#!sh\n', 'not an absolute path'],
    ['an env line with two names', '#!/usr/bin/env sh -e\n', 'one program name'],
    ['an env line with a path', '#!/usr/bin/env /bin/sh\n', 'one program name'],
    ['a first line over 4096 bytes', `#!/bin/sh ${'a'.repeat(5000)}`, 'longer than 4096 bytes'],
  ])('refuses %s', (_name, text, reason) => {
    expect(removeCommandProblem(Buffer.from(text))).toContain(reason);
  });

  it('accepts a program for the archive target and refuses one for another target', () => {
    expect(removeCommandProblem(Buffer.from(ELF.mips), 'mips')).toBeUndefined();
    expect(removeCommandProblem(Buffer.from(ELF.mips), 'mipsel')).toBe(
      'it is a program for mips, but this archive is for mipsel',
    );
  });

  it('accepts a program of any known architecture when no target is chosen', () => {
    expect(removeCommandProblem(Buffer.from(ELF.aarch64))).toBeUndefined();
  });
});

describe('validateRemoveCommandSource', () => {
  let dir: string;

  const manifest = (): Parameters<typeof validateRemoveCommandSource>[1] => {
    return {
      manifestVersion: 1,
      name: 'sample',
      version: '1.0.0',
      type: 'widget',
      label: 'Sample',
      entry: 'index.js',
      size: {w: 3, h: 2},
      backend: {kind: 'exec', routes: [], removeCommand: 'backend/remove.sh'},
    } as Parameters<typeof validateRemoveCommandSource>[1];
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-remove-command-'));

    mkdirSync(join(dir, 'backend'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('accepts a script that is not executable in the source folder, because pack sets the mode', () => {
    writeFileSync(join(dir, 'backend', 'remove.sh'), '#!/bin/sh\n');
    chmodSync(join(dir, 'backend', 'remove.sh'), 0o644);

    expect(() => validateRemoveCommandSource(dir, manifest())).not.toThrow();
  });

  it('names a missing file in plain words', () => {
    expect(() => validateRemoveCommandSource(dir, manifest())).toThrow(
      `backend.removeCommand "backend/remove.sh" is declared, but the file does not exist: ${
        join(dir, 'backend', 'remove.sh')
      }`,
    );
  });

  it('refuses a folder', () => {
    mkdirSync(join(dir, 'backend', 'remove.sh'));

    expect(() => validateRemoveCommandSource(dir, manifest())).toThrow('is not a regular file');
  });

  it('refuses a file that cannot be run', () => {
    writeFileSync(join(dir, 'backend', 'remove.sh'), 'echo done\n');

    expect(() => validateRemoveCommandSource(dir, manifest())).toThrow(
      'backend.removeCommand "backend/remove.sh" cannot be run when the plugin is deleted',
    );
  });

  it('leaves a file that the backend build script writes to pack', () => {
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({scripts: {build: 'true'}, mndw: {backendBuildScript: 'build'}}),
    );

    expect(() => validateRemoveCommandSource(dir, manifest())).not.toThrow();
  });
});
