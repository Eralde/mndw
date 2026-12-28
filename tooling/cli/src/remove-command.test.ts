import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

import {removeCommandProblem, removeScriptWarnings, validateRemoveCommandSource} from './remove-command.js';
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

const warningsOf = (text: string): string[] => removeScriptWarnings('backend/remove.sh', Buffer.from(text));
const hasNounsetWarning = (text: string): boolean => warningsOf(text).some((warning) => warning.includes('"set -u"'));
const rmLines = (text: string): string | undefined => {
  const warning = warningsOf(text).find((candidate) => candidate.includes('recursive "rm"'));

  return warning?.split(':')[0];
};

describe('removeScriptWarnings, recursive rm', () => {
  it.each([
    ['rm -rf', 'rm -rf "$DIR/"*'],
    ['rm -fr', 'rm -fr /opt/x'],
    ['rm -r', 'rm -r /opt/x'],
    ['rm -R', 'rm -R /opt/x'],
    ['rm --recursive', 'rm --recursive /opt/x'],
    ['an option after the path', 'rm /opt/x -rf'],
    ['an option apart from the others', 'rm -f -r /opt/x'],
    ['a full path to rm', '/bin/rm -rf /opt/x'],
    ['rm after &&', 'cd /opt && rm -rf x'],
    ['rm after ;', 'cd /opt; rm -rf x'],
    ['rm after a pipe', 'ls | rm -rf x'],
    ['rm after then', 'if [ -d x ]; then rm -rf x; fi'],
    ['rm after do', 'for d in a b; do rm -rf $d; done'],
    ['rm after (', '(rm -rf x)'],
    ['rm after {', '{ rm -rf x; }'],
    ['rm through xargs', 'ls | xargs rm -r'],
    ['rm after NAME=value', 'LC_ALL=C rm -rf x'],
    ['rm after a redirection', '>/dev/null rm -r x'],
    ['rm in a command substitution', 'out=$(rm -rf x)'],
    ['a CRLF line end', 'rm -rf x\r'],
  ])('warns about %s', (_name, line) => {
    expect(rmLines(`#!/bin/sh\nset -u\n${line}\n`)).toBe('backend/remove.sh, line 3');
  });

  it.each([
    ['a word that ends in rm', 'farm -r x'],
    ['a recursive option of another command', 'cp -r a b'],
    ['rm without a recursive option', 'rm -f a.r'],
    ['rm -i', 'rm -i x'],
    ['a comment', '# rm -rf x'],
    ['a comment after code', 'rm -f x # rm -r y'],
    ['text in quotes', 'echo "so rm -rf x"; echo \'so rm -r x\''],
  ])('does not warn about %s', (_name, line) => {
    expect(rmLines(`#!/bin/sh\nset -u\n${line}\n`)).toBeUndefined();
  });

  it('names every line of a recursive rm', () => {
    expect(rmLines('#!/bin/sh\nset -u\nrm -r a; rm -r b\n\nrm -rf c\n')).toBe('backend/remove.sh, lines 3, 5');
  });
});

describe('removeScriptWarnings, set -u and shells', () => {
  it.each([
    ['set -u', '#!/bin/sh\nset -u\n'],
    ['set -eu', '#!/bin/sh\nset -eu\n'],
    ['set -euf', '#!/bin/sh\nset -euf\n'],
    ['set -o nounset', '#!/bin/sh\nset -o nounset\n'],
    ['set -eo nounset', '#!/bin/sh\nset -eo nounset\n'],
    ['set -u after other commands', '#!/bin/sh\necho a\nset -u\n'],
    ['-u on the #! line', '#!/bin/sh -u\n'],
    ['-eu on the #! line', '#!/bin/sh -eu\n'],
    ['a CRLF script', '#!/bin/sh\r\nset -eu\r\n'],
  ])('does not warn when the script has %s', (_name, text) => {
    expect(hasNounsetWarning(text)).toBe(false);
  });

  it.each([
    ['no set command', '#!/bin/sh\nrm -f x\n'],
    ['set -e', '#!/bin/sh\nset -e\n'],
    ['set +u', '#!/bin/sh\nset +u\n'],
    ['set -u in a comment', '#!/bin/sh\n# set -u\n'],
    ['set -u in quotes', '#!/bin/sh\necho "so set -u now"\n'],
  ])('warns about %s', (_name, text) => {
    expect(hasNounsetWarning(text)).toBe(true);
  });

  it.each([
    ['sh', '#!/bin/sh\n'],
    ['ash', '#!/bin/ash\n'],
    ['bash through env', '#!/usr/bin/env bash\n'],
    ['an Entware shell', '#!/opt/bin/bash -e\n'],
  ])('reads a %s script', (_name, shebang) => {
    expect(warningsOf(`${shebang}rm -rf x\n`)).toHaveLength(2);
  });

  it.each([
    ['a Lua script', '#!/usr/bin/env lua\nos.execute("rm -rf x")\n'],
    ['a Python script', '#!/usr/bin/python3\nimport shutil\n'],
    ['a program', '\u007fELF rm -rf'],
    ['a file with no #! line', '/bin/sh\nrm -rf x\n'],
  ])('leaves %s alone', (_name, text) => {
    expect(warningsOf(text)).toEqual([]);
  });

  it('words each rule once, with the file and the shorter texts', () => {
    expect(warningsOf('#!/bin/sh\nrm -rf a\nrm -rf b\n')).toEqual([
      'backend/remove.sh, lines 2, 3: recursive "rm". The script runs as root, so an empty variable here can delete '
      + 'files that are not the plugin\'s. mndw deletes the plugin\'s own files and data itself.',
      'backend/remove.sh: "set -u" is not turned on. Without it, a variable that was never set is read as empty '
      + 'text. A variable that is set but empty still needs a check of its own.',
    ]);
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

  it('returns the warnings of the script and does not throw for them', () => {
    writeFileSync(join(dir, 'backend', 'remove.sh'), '#!/bin/sh\nrm -rf "$DIR/"*\n');

    expect(validateRemoveCommandSource(dir, manifest())).toEqual(
      removeScriptWarnings('backend/remove.sh', Buffer.from('#!/bin/sh\nrm -rf "$DIR/"*\n')),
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
