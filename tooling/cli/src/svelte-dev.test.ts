import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {svelte as cliViteSvelte} from '@sveltejs/vite-plugin-svelte';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

import {cliPackageRoot} from './cli-package-root.js';
import {loadViteSveltePlugin} from './svelte-dev.js';
import {createSvelteStore} from './svelte-toolchain-fixture.js';

// Inside the repository: the test runner refuses to import the plugin's own Vite plugin from outside it.
const cache = join(cliPackageRoot(), '../../.cache');

mkdirSync(cache, {recursive: true});

const root = mkdtempSync(join(cache, 'svelte-dev-'));
let newer = '';
let older = '';
let counter = 0;

beforeAll(() => {
  const store = createSvelteStore(join(root, 'store'));

  newer = store.add('5.99.0', 'init-operations');
  older = store.add('5.40.0', 'legacy-init');
});

afterAll(() => {
  rmSync(root, {recursive: true, force: true});
});

/** `vitePlugin` adds a Vite plugin to the plugin's `node_modules`; `viteSvelte` is the Svelte folder it compiles with. */
function createPlugin(
  options: {readonly svelte?: string; readonly vitePlugin?: boolean; readonly viteSvelte?: string},
): string {
  const dir = join(root, `plugin-${++counter}`);

  mkdirSync(join(dir, 'node_modules/@sveltejs'), {recursive: true});
  writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'probe', version: '0.1.0'}));

  if (options.svelte !== undefined) {
    symlinkSync(options.svelte, join(dir, 'node_modules/svelte'));
  }

  if (options.vitePlugin === true) {
    const own = join(dir, 'node_modules/@sveltejs/vite-plugin-svelte');

    mkdirSync(join(own, 'src'), {recursive: true});
    writeFileSync(
      join(own, 'package.json'),
      JSON.stringify({name: '@sveltejs/vite-plugin-svelte', version: '9.9.9',
        exports: {'.': {import: {default: './src/index.js'}}}}),
    );

    if (options.viteSvelte !== undefined) {
      mkdirSync(join(own, 'node_modules'));
      symlinkSync(options.viteSvelte, join(own, 'node_modules/svelte'));
    }

    writeFileSync(join(own, 'src/index.js'), 'export const svelte = () => [{name: \'plugin-own-vite-svelte\'}];\n');
  }

  return dir;
}

describe('the Vite plugin that compiles a plugin in mndw dev', () => {
  it('is the CLI\'s when the plugin runs on the Svelte the CLI brings', async () => {
    expect(await loadViteSveltePlugin(createPlugin({}))).toBe(cliViteSvelte);
  });

  it('is the CLI\'s, not the plugin\'s own, when both compile with the Svelte the plugin runs on', async () => {
    expect(await loadViteSveltePlugin(createPlugin({vitePlugin: true}))).toBe(cliViteSvelte);
  });

  it('is the plugin\'s own when the plugin runs on another Svelte and brings the plugin that compiles with it', async () => {
    const load = await loadViteSveltePlugin(createPlugin({svelte: newer, vitePlugin: true}));

    expect(load({compilerOptions: {warningFilter: () => true}})).toEqual([{name: 'plugin-own-vite-svelte'}]);
  });

  it('stops with both versions and the fix when no plugin compiles with the Svelte the plugin runs on', async () => {
    await expect(loadViteSveltePlugin(createPlugin({svelte: newer}))).rejects.toThrow(
      /^The plugin runs on Svelte 5\.99\.0 \(.*\) but the CLI's @sveltejs\/vite-plugin-svelte compiles with Svelte 5\.\d+\.\d+: add @sveltejs\/vite-plugin-svelte to the plugin's devDependencies and install again so that it compiles with the plugin's Svelte\.$/,
    );
  });

  it('stops with the Svelte of the plugin\'s own Vite plugin and the fix when that copy compiles with another Svelte', async () => {
    const dir = createPlugin({svelte: newer, vitePlugin: true, viteSvelte: older});

    await expect(loadViteSveltePlugin(dir)).rejects.toThrow(
      /^The plugin runs on Svelte 5\.99\.0 \(.*\) but its own @sveltejs\/vite-plugin-svelte \(.*vite-plugin-svelte\) compiles with Svelte 5\.40\.0: update svelte and @sveltejs\/vite-plugin-svelte in the plugin's devDependencies to versions that go together and install again, so that both use one Svelte\.$/,
    );
  });
});
