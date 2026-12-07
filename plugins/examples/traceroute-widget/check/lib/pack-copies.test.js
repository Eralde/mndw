// @vitest-environment node

import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {unzipSync} from 'fflate';
import {afterEach, describe, expect, it} from 'vitest';

import {packCopies, readPluginDirectory} from './pack-copies.js';

const MANIFEST = {manifestVersion: 1, name: 'host-proto', version: '0.0.1', backend: {kind: 'service'}};
const FILES = {
  'manifest.json': new TextEncoder().encode(JSON.stringify(MANIFEST)),
  'index.js': new TextEncoder().encode('export const createInstance = () => ({unmount: () => {}});'),
  'backend/guest': Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x01, 0x02]),
};

const decode = (bytes) => JSON.parse(new TextDecoder().decode(bytes));

const directories = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {recursive: true});
  }
});

describe('packCopies', () => {
  it('packs n archives under n names, every other file unchanged', () => {
    const copies = packCopies(FILES, 3);

    expect(copies.map((copy) => copy.name)).toEqual(['host-proto-1', 'host-proto-2', 'host-proto-3']);

    for (const {name, archive} of copies) {
      const {'manifest.json': manifest, ...rest} = unzipSync(archive);
      const {'manifest.json': _manifest, ...expected} = FILES;

      expect(decode(manifest)).toEqual({...MANIFEST, name});
      expect(rest).toEqual(expected);
    }
  });

  it('refuses a plugin without a named manifest, and a count below 1', () => {
    const {'manifest.json': _manifest, ...withoutManifest} = FILES;

    expect(() => packCopies(withoutManifest, 1)).toThrow(/manifest\.json/);
    expect(() => packCopies({...FILES, 'manifest.json': new TextEncoder().encode('{}')}, 1)).toThrow(/name/);
    expect(() => packCopies(FILES, 0)).toThrow(/count/);
  });
});

describe('readPluginDirectory', () => {
  it('reads every file under the directory with archive paths', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'pack-copies-'));

    directories.push(directory);
    mkdirSync(path.join(directory, 'backend'));

    for (const [entryPath, contents] of Object.entries(FILES)) {
      writeFileSync(path.join(directory, entryPath), contents);
    }

    expect(readPluginDirectory(directory)).toEqual(Object.fromEntries(
      Object.entries(FILES).map(([entryPath, contents]) => [entryPath, Buffer.from(contents)]),
    ));
  });
});
