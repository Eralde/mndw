import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, describe, expect, it} from 'vitest';

import {createSvelteStore} from './svelte-toolchain-fixture.js';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, {recursive: true, force: true});
  }
});

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), 'mndw-svelte-fixture-'));

  roots.push(root);

  return root;
}

/** A package that holds just what the fixture stamps, in a folder of its own: the stand-in for a shared store. */
function createShared(): {readonly real: string; readonly snapshot: () => string} {
  const real = join(folder(), 'svelte');

  mkdirSync(join(real, 'src/internal'), {recursive: true});
  writeFileSync(join(real, 'package.json'), JSON.stringify({name: 'svelte', version: '5.1.0', exports: {}}));
  writeFileSync(
    join(real, 'src/index-client.js'),
    'export { hydrate, mount, unmount } from \'./internal/client/render.js\';\n',
  );

  const snapshot = (): string => {
    const files = [...readdirSync(real, {recursive: true, encoding: 'utf8'})].sort();

    return JSON.stringify(
      files.map((file) => [file, file.includes('.') ? readFileSync(join(real, file), 'utf8') : '']),
    );
  };

  return {real, snapshot};
}

describe('the stamped Svelte fixture', () => {
  it('copies a package it reaches through a link, and leaves the package alone', () => {
    const shared = createShared();
    const before = shared.snapshot();
    const link = join(folder(), 'link');

    symlinkSync(shared.real, link);

    const dir = createSvelteStore(join(folder(), 'store'), link).add('5.99.0', 'marker');

    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toContain('5.99.0');
    expect(shared.snapshot()).toBe(before);
  });

  it('writes nothing when its target is a link out of its own folder', () => {
    const shared = createShared();
    const before = shared.snapshot();
    const store = join(folder(), 'store');
    const fixture = createSvelteStore(store, shared.real);

    symlinkSync(shared.real, join(store, 'svelte-5.99.0'));

    expect(() => fixture.add('5.99.0', 'marker')).toThrow(/outside its own folder/);
    expect(shared.snapshot()).toBe(before);
  });
});
