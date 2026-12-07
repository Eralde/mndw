import {readFileSync, readdirSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

// The plugin build detects the framework from the plugin's own `src/` and so cannot build a `src/index.ts` that only
// imports the Go example's sources. The Lua variant therefore carries copies of the tile, and this test keeps them
// the same.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const VARIANT = path.resolve(HERE, '..');
const ORIGINAL = path.resolve(VARIANT, '../traceroute-widget');

const filesUnder = (root: string, directory = ''): string[] =>
  readdirSync(path.join(root, directory), {withFileTypes: true})
    .flatMap((entry) => {
      const relative = path.join(directory, entry.name);

      return entry.isDirectory() ? filesUnder(root, relative) : [relative];
    })
    .sort();

describe('the tile copied from the Go example', () => {
  for (const directory of ['src', 'i18n']) {
    it(`${directory}/ has the same files with the same bytes`, () => {
      const original = filesUnder(path.join(ORIGINAL, directory));
      const copy = filesUnder(path.join(VARIANT, directory));

      expect(copy).toEqual(original);
      expect(original.length).toBeGreaterThan(0);

      for (const file of original) {
        const expected = readFileSync(path.join(ORIGINAL, directory, file));
        const actual = readFileSync(path.join(VARIANT, directory, file));

        expect(actual.equals(expected), `${directory}/${file} differs from the Go example's`).toBe(true);
      }
    });
  }
});
