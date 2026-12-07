import {spawnSync} from 'node:child_process';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {describe, expect, it} from 'vitest';

// `mndw pack` stages every `.lua` file beside a Lua backend's script, so a module the script requires reaches the
// archive without being declared anywhere.
// Vitest runs in the package directory (under happy-dom `import.meta.url` is not a file URL); `mndw` needs `tsx` on
// PATH, which `pnpm test` provides.
const PLUGIN_DIR = path.resolve('.');
const MNDW = path.resolve('node_modules/.bin/mndw');
// A real pack takes about 3 s, which is close to the default 5 s on a loaded machine.
const PACK_TIMEOUT_MS = 30_000;

describe('the packed plugin', () => {
  it('carries the command and every other Lua file of backend/', () => {
    const out = mkdtempSync(path.join(tmpdir(), 'lua-archive-'));

    try {
      const packed = spawnSync(MNDW, ['pack', PLUGIN_DIR, '--out-dir', out], {encoding: 'utf8'});

      expect({status: packed.status, output: packed.stdout + packed.stderr}).toMatchObject({status: 0});

      const shipped = readdirSync(path.join(out, 'backend')).filter((name) => name.endsWith('.lua'));
      const luaFiles = readdirSync(path.join(PLUGIN_DIR, 'backend'))
        .filter((name) => name.endsWith('.lua'))
        .sort();

      expect(luaFiles.length).toBeGreaterThan(1);
      expect(shipped.sort()).toEqual(luaFiles);
    } finally {
      rmSync(out, {recursive: true, force: true});
    }
  }, PACK_TIMEOUT_MS);
});
