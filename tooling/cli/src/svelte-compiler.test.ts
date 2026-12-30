// @vitest-environment happy-dom

import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import type {PluginContext, PluginInstance} from '@mndw/sdk';

import {cliPackageRoot} from './cli-package-root.js';
import {buildPluginStyles, packPlugin} from './pack.js';
import {OLDEST_SUPPORTED_SVELTE, loadSvelteToolchain, svelteScopePath} from './svelte-compiler.js';
import {createSvelteStore} from './svelte-toolchain-fixture.js';

interface Bundle {
  flushSync(): void;
  createInstance(host: HTMLElement, context: PluginContext): PluginInstance;
}

const root = mkdtempSync(join(tmpdir(), 'mndw-svelte-compiler-'));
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

/** A plugin whose only component is a button; `svelte` is the Svelte folder linked into its `node_modules`. */
function createPlugin(svelte: string | undefined, extraFiles: Readonly<Record<string, string>> = {}): string {
  const dir = join(root, `plugin-${++counter}`);

  mkdirSync(join(dir, 'src'), {recursive: true});
  writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'probe', version: '0.1.0'}));
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      name: 'probe',
      version: '0.1.0',
      type: 'widget',
      label: 'Probe',
      entry: 'index.js',
      size: {w: 2, h: 2},
    }),
  );
  writeFileSync(
    join(dir, 'src/App.svelte'),
    '<script>\nlet count = $state(1);\n</script>\n<button onclick={() => count++}>count {count}</button>\n<style>button{color:red}</style>\n',
  );
  writeFileSync(
    join(dir, 'src/index.ts'),
    `import {mount, unmount} from 'svelte';
import App from './App.svelte';

export {flushSync} from 'svelte';

export function createInstance(el: HTMLElement) {
  const app = mount(App, {target: el});

  return {unmount: () => void unmount(app)};
}
`,
  );

  if (svelte !== undefined) {
    mkdirSync(join(dir, 'node_modules'));
    symlinkSync(svelte, join(dir, 'node_modules/svelte'));
  }

  for (const [path, contents] of Object.entries(extraFiles)) {
    mkdirSync(join(dir, path, '..'), {recursive: true});
    writeFileSync(join(dir, path), contents);
  }

  return dir;
}

/** Packs the plugin and starts its page from the packed file, the way the host does. */
async function packAndStart(dir: string): Promise<{host: HTMLElement; bundle: string; flush: () => void}> {
  const result = await packPlugin(dir, {outDir: join(dir, 'dist')});
  const bundle = readFileSync(result.entryPath, 'utf8');
  const host = document.createElement('div');

  delete (globalThis as {__runtimeStamp?: string}).__runtimeStamp;

  const module = await import(
    `data:text/javascript;base64,${Buffer.from(`${bundle}\n//${++counter}`).toString('base64')}`
  ) as Bundle;

  module.createInstance(host, {} as PluginContext);

  return {host, bundle, flush: () => module.flushSync()};
}

describe('compiling a plugin with the Svelte it runs on', () => {
  it.each([
    ['newer than the CLI', () => newer],
    ['older than the CLI', () => older],
  ])('starts the page of a plugin on a Svelte %s', async (_name, svelte) => {
    const {host} = await packAndStart(createPlugin(svelte()));

    expect(host.querySelector('button')?.textContent).toBe('count 1');
  });

  it('starts the page of a plugin that has no Svelte of its own, on the CLI\'s runtime and compiler', async () => {
    const {host, bundle} = await packAndStart(createPlugin(undefined));

    expect(host.querySelector('button')?.textContent).toBe('count 1');
    expect(bundle).not.toContain('init-operations');
  });

  it.each([
    ['ts', 'export const counter: {value: number} = $state({value: 41});\n'],
    ['js', 'export const counter = $state({value: 41});\n'],
  ])('compiles a `.svelte.%s` rune module with the same compiler as the components', async (extension, module) => {
    const files = {
      [`src/counter.svelte.${extension}`]: module,
      'src/App.svelte':
        `<script>\nimport {counter} from './counter.svelte.${extension}';\n</script>\n<button>count {counter.value + 1}</button>\n`,
    };
    const {host} = await packAndStart(createPlugin(newer, files));

    expect(host.querySelector('button')?.textContent).toBe('count 42');
  });

  it('starts a page that holds a library component whose package has a Svelte of its own', async () => {
    const files = {
      'src/App.svelte': '<script>\nimport Kit from \'lib-kit/Kit.svelte\';\n</script>\n<Kit />\n',
      'node_modules/lib-kit/package.json': JSON.stringify({name: 'lib-kit', version: '1.0.0'}),
      'node_modules/lib-kit/Kit.svelte':
        '<script>\nlet clicks = $state(0);\n</script>\n<button onclick={() => clicks++}>clicks {clicks}</button>\n',
    };
    const dir = createPlugin(newer, files);

    mkdirSync(join(dir, 'node_modules/lib-kit/node_modules'));
    symlinkSync(older, join(dir, 'node_modules/lib-kit/node_modules/svelte'));

    const {host, bundle, flush} = await packAndStart(dir);
    const button = host.querySelector('button');

    button?.click();
    flush();

    expect(button?.textContent).toBe('clicks 1');
    expect(bundle).not.toContain('legacy-init');
  });

  it('reports what the Svelte compiler warns about, with the file and line, and keeps the filter for mndw elements', async () => {
    const files = {
      'src/App.svelte': '<div onclick={() => {}}>plain</div>\n<mndw-button onclick={() => {}}>mndw</mndw-button>\n',
    };
    const dir = createPlugin(undefined, files);
    const result = await packPlugin(dir, {outDir: join(dir, 'dist')});

    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.every((warning) => warning.startsWith('src/App.svelte:1:'))).toBe(true);
    expect((await buildPluginStyles(dir)).compilerWarnings).toEqual(result.warnings);
  });
});

/** The packed script and styles of a plugin; `name` is its manifest name. */
async function packFiles(dir: string, name = 'probe'): Promise<{js: string; css: string}> {
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

  writeFileSync(manifestPath, JSON.stringify({...manifest, name}));

  const result = await packPlugin(dir, {outDir: join(dir, 'dist')});

  return {js: readFileSync(result.entryPath, 'utf8'), css: readFileSync(join(dir, 'dist/index.css'), 'utf8')};
}

const classesOf = (css: string): string[] => [...new Set(css.match(/svelte-[a-z0-9]+/g))].sort();

describe('class names of scoped styles', () => {
  const kit = {
    'src/App.svelte':
      '<script>\nimport Kit from \'lib-kit/Kit.svelte\';\n</script>\n<Kit /><b>app</b>\n<style>b{color:red}</style>\n',
    'node_modules/lib-kit/package.json': JSON.stringify({name: 'lib-kit', version: '1.0.0'}),
    'node_modules/lib-kit/Kit.svelte': '<i>kit</i>\n<style>i{color:blue}</style>\n',
  };

  it('gives two plugins with the same component path different classes', async () => {
    const first = await packFiles(createPlugin(undefined), 'first');
    const second = await packFiles(createPlugin(undefined), 'second');

    expect(classesOf(first.css)).toHaveLength(1);
    expect(classesOf(first.css)).not.toEqual(classesOf(second.css));
  });

  it('packs one plugin to the same bytes from another folder', async () => {
    const dir = createPlugin(undefined, kit);
    const moved = join(root, 'deeper/still', `copy-${++counter}`);

    cpSync(dir, moved, {recursive: true});

    expect(await packFiles(moved)).toEqual(await packFiles(dir));
  });

  it('names a library component by the plugin and its package, in a pnpm and in an npm install alike', async () => {
    const npm = await packFiles(createPlugin(undefined, kit));
    const store = 'node_modules/.pnpm/lib-kit@1.0.0/node_modules/lib-kit';
    const {'node_modules/lib-kit/package.json': manifest, 'node_modules/lib-kit/Kit.svelte': component, ...app} = kit;
    const stored = {[`${store}/package.json`]: manifest, [`${store}/Kit.svelte`]: component};
    const pnpm = createPlugin(undefined, {...app, ...stored});

    symlinkSync(join(pnpm, store), join(pnpm, 'node_modules/lib-kit'));

    expect(await packFiles(pnpm)).toEqual(npm);
    expect(classesOf((await packFiles(createPlugin(undefined, kit), 'other')).css)).not.toEqual(classesOf(npm.css));
  });

  it('reads a path the same with Windows and with Unix separators', () => {
    expect(svelteScopePath('C:\\work\\p\\src\\App.svelte', 'C:\\work\\p')).toBe('src/App.svelte');
    expect(svelteScopePath('/work/p/node_modules/.pnpm/x@1/node_modules/@a/kit/lib/B.svelte', '/work/p')).toBe(
      '@a/kit/lib/B.svelte',
    );
    expect(svelteScopePath('C:\\work\\p\\node_modules\\@a\\kit\\lib\\B.svelte', 'C:\\work\\p')).toBe(
      '@a/kit/lib/B.svelte',
    );
  });
});

describe('the range of Svelte versions mndw compiles', () => {
  it('stops with both versions and the fix when the plugin\'s Svelte is outside the supported range', async () => {
    const tooOld = join(root, 'svelte-4');

    mkdirSync(tooOld);
    writeFileSync(join(tooOld, 'package.json'), JSON.stringify({name: 'svelte', version: '4.2.19'}));

    await expect(packPlugin(createPlugin(tooOld), {outDir: join(root, 'out-4')})).rejects.toThrow(
      /^Svelte 4\.2\.19 \(.*\) is outside the range this mndw CLI compiles \(>=5\.29\.0 <6; the CLI brings 5\.\d+\.\d+\): set "svelte" in the plugin's package\.json to \^5\.\d+\.\d+ and install again\.$/,
    );
  });

  it.each(['5.28.0', '5.28.99', '6.0.0', '6.0.0-next.1'])('refuses Svelte %s', (version) => {
    const dir = join(root, `svelte-${version}`);

    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({name: 'svelte', version}));

    expect(() => loadSvelteToolchain(dir)).toThrow(`Svelte ${version} (${dir}) is outside the range`);
  });

  it.each(['5.29.0', '5.99.0'])('accepts Svelte %s', (version) => {
    const dir = createSvelteStore(join(root, `store-${version}`)).add(version, 'init-operations');

    expect(loadSvelteToolchain(dir).version).toBe(version);
  });

  it('accepts as the oldest Svelte the one the Svelte UI package accepts', () => {
    const peer = (JSON.parse(readFileSync(join(cliPackageRoot(), '../../frontend/ui-svelte/package.json'), 'utf8')) as {
      peerDependencies: {svelte: string};
    }).peerDependencies.svelte;

    expect(peer).toBe(`>=${OLDEST_SUPPORTED_SVELTE}`);
  });
});
