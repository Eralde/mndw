import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, afterEach, describe, expect, it, vi} from 'vitest';

import {startPluginDevServer} from './dev-server/start.js';
import {packPlugin} from './pack.js';

const root = mkdtempSync(join(tmpdir(), 'mndw-vue-compiler-'));
const FIXTURES = new URL('../fixtures/', import.meta.url).pathname;

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  rmSync(root, {recursive: true, force: true});
});

/**
 * The plugin from the dev fixture, with a Vue of another version in its own `node_modules` whose compiler fails when it
 * is used. (A compiler that fails when it is loaded is skipped by both Vue plugins, and the CLI's takes over.)
 */
function createPlugin(name: string): string {
  const dir = join(root, name);

  const withoutModules = (source: string): boolean => !source.includes('node_modules');

  cpSync(join(FIXTURES, 'dev-plugin-vue'), dir, {recursive: true, filter: withoutModules});
  mkdirSync(join(dir, 'node_modules/vue'), {recursive: true});
  writeFileSync(join(dir, 'node_modules/vue/package.json'), JSON.stringify({name: 'vue', version: '3.9.9'}));
  writeFileSync(
    join(dir, 'node_modules/vue/compiler-sfc.js'),
    'exports.parse = () => {\n  throw new Error(\'the compiler of the plugin\\\'s own Vue was used\');\n};\n',
  );

  return dir;
}

describe('compiling a Vue plugin', () => {
  it('packs with the CLI\'s Vue compiler even when the folder the command runs in holds another Vue', async () => {
    const dir = createPlugin('pack');

    vi.spyOn(process, 'cwd').mockReturnValue(dir);

    const result = await packPlugin(dir, {outDir: join(dir, 'dist')});

    expect(result.entryPath).toContain('dist');
  });

  it('gives a scoped style the same id whatever the folder of the plugin is', async () => {
    const [first, second] = ['scope-a', 'elsewhere/deeper/scope-b'].map(createPlugin);
    const packed = [];

    for (const dir of [first, second]) {
      writeFileSync(join(dir, 'src/App.vue'), '<template><b>hi</b></template>\n<style scoped>b{color:red}</style>\n');
      await packPlugin(dir, {outDir: join(dir, 'dist')});

      packed.push(['index.js', 'index.css'].map((file) => readFileSync(join(dir, 'dist', file), 'utf8')));
    }

    expect(packed[0]?.[1]).toContain('data-v-');
    expect(packed[0]).toEqual(packed[1]);
  });

  it(
    'serves a component in mndw dev compiled with the CLI\'s Vue compiler although the plugin has another Vue',
    async () => {
      const dir = createPlugin('dev');
      const handle = await startPluginDevServer({
        pluginDir: dir,
        hostBundleDir: dir,
        port: 36011,
        daemonUrl: 'http://127.0.0.1:9090',
        framework: 'vue',
      });

      try {
        const response = await fetch(new URL('/src/App.vue', handle.url));

        expect(response.status).toBe(200);
      } finally {
        await handle.close();
      }
    },
    15000,
  );
});
