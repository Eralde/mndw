import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, describe, expect, it} from 'vitest';

import {isMainModule} from './is-main-module.mjs';

interface ScriptFixture {
  readonly root: string;
  readonly realDirectory: string;
  readonly script: string;
  readonly otherScript: string;
  readonly moduleUrl: string;
}

const temporaryDirectories: string[] = [];

const makeScript = (): ScriptFixture => {
  const root = mkdtempSync(join(tmpdir(), 'mndw main module #проверка-'));
  const realDirectory = join(root, 'real');

  temporaryDirectories.push(root);
  mkdirSync(realDirectory);

  const script = join(realDirectory, 'script.mjs');
  const otherScript = join(realDirectory, 'other.mjs');

  writeFileSync(script, '', 'utf8');
  writeFileSync(otherScript, '', 'utf8');

  return {root, realDirectory, script, otherScript, moduleUrl: pathToFileURL(script).href};
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('isMainModule', () => {
  it('matches absolute and relative paths, including a space, Cyrillic letters, and #', () => {
    const {script, moduleUrl} = makeScript();

    expect(script).toContain(' #проверка-');
    expect(isMainModule(moduleUrl, script)).toBe(true);
    expect(isMainModule(moduleUrl, relative(process.cwd(), script))).toBe(true);
  });

  it('resolves a symlinked directory on either side of the comparison', () => {
    const {root, realDirectory, script, moduleUrl} = makeScript();
    const linkedDirectory = join(root, 'linked');

    symlinkSync(realDirectory, linkedDirectory, 'dir');

    const linkedScript = join(linkedDirectory, 'script.mjs');

    expect(isMainModule(moduleUrl, linkedScript)).toBe(true);
    expect(isMainModule(pathToFileURL(linkedScript).href, script)).toBe(true);
  });

  it('returns false for a different existing file, a missing argv1, or a path that does not exist', () => {
    const {root, otherScript, moduleUrl} = makeScript();

    expect(isMainModule(moduleUrl, otherScript)).toBe(false);
    expect(isMainModule(moduleUrl, undefined)).toBe(false);
    expect(isMainModule(moduleUrl, join(root, 'missing.mjs'))).toBe(false);
  });
});
