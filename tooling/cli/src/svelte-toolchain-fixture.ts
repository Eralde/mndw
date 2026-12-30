import {cpSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync} from 'node:fs';
import {basename, dirname, isAbsolute, join, relative} from 'node:path';

import {cliPackageRoot} from './cli-package-root.js';
import {findSvelteDir} from './svelte-compiler.js';

/** Makes the copy in `dir` behave as release `version`: see {@link createSvelteStore}. */
function stampSvelte(dir: string, version: string, marker: string): void {
  const manifestPath = join(dir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    version: string;
    exports: Record<string, unknown>;
  };

  manifest.version = version;
  manifest.exports[`./internal/${marker}`] = {default: `./src/internal/${marker}.js`};
  manifest.exports['./compiler'] = {default: './compiler-stamped.cjs'};

  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, 'src/internal', `${marker}.js`), `globalThis.__runtimeStamp = '${marker}';\n`);

  const clientPath = join(dir, 'src/index-client.js');
  const client = readFileSync(clientPath, 'utf8');
  const original = 'export { hydrate, mount, unmount } from \'./internal/client/render.js\';';

  if (!client.includes(original)) {
    throw new Error('the CLI\'s Svelte no longer exports mount where the fixture patches it');
  }

  writeFileSync(
    clientPath,
    client.replace(
      original,
      `import {hydrate, mount as realMount, unmount} from './internal/client/render.js';
export {hydrate, unmount};
export function mount(...args) {
  if (globalThis.__runtimeStamp !== '${marker}') {
    throw new Error('https://svelte.dev/e/invalid_bundler_config');
  }

  return realMount(...args);
}`,
    ),
  );
  writeFileSync(
    join(dir, 'compiler-stamped.cjs'),
    `const real = require('./compiler/index.js');

exports.VERSION = '${version}';
exports.compileModule = real.compileModule;
exports.compile = (source, options) => {
  const result = real.compile(source, options);

  result.js.code = "import 'svelte/internal/${marker}';\\n" + result.js.code;

  return result;
};
`,
  );
}

/** Throws unless the real path of `path` lies inside `folder`: the fixture must never write beyond its own folder. */
function assertInside(path: string, folder: string): void {
  const inside = relative(folder, realpathSync(path));

  if (inside.startsWith('..') || isAbsolute(inside)) {
    throw new Error(`The Svelte fixture would write to ${realpathSync(path)}, outside its own folder ${folder}`);
  }
}

/**
 * A Svelte package that behaves like a release of another version: a copy of a Svelte package (the CLI's own by
 * default) whose runtime refuses to mount until the module `svelte/internal/<marker>` has run, and whose compiler
 * writes that import. This is what a real mismatch looks like: Svelte 5.61 needs `svelte/internal/init-operations` and
 * only its own compiler writes it, so a bundle with another compiler throws `invalid_bundler_config` when the page
 * starts.
 *
 * The source may be a link into a shared package store. The copies hold files, never links, and nothing is written
 * before the copy's real path is checked to lie inside `store`, so a bug in the lookup or a changed rule cannot reach
 * the real package.
 */
export function createSvelteStore(store: string, source: string = findSvelteDir(cliPackageRoot(), cliPackageRoot())): {
  readonly add: (version: string, marker: string) => string;
} {
  const real = realpathSync(source);

  mkdirSync(join(store, 'node_modules'), {recursive: true});

  const storeReal = realpathSync(store);

  assertInside(join(store, 'node_modules'), storeReal);

  // The packages the runtime imports (`esm-env`, `clsx`) sit beside Svelte in a pnpm store.
  for (const entry of readdirSync(dirname(real))) {
    if (entry !== basename(real)) {
      symlinkSync(join(dirname(real), entry), join(store, 'node_modules', entry));
    }
  }

  const withoutModules = (path: string): boolean => !relative(real, path).startsWith('node_modules');

  return {
    add(version, marker): string {
      const dir = join(store, `svelte-${version}`);

      mkdirSync(dir, {recursive: true});
      assertInside(dir, storeReal);
      cpSync(real, dir, {recursive: true, dereference: true, filter: withoutModules});
      assertInside(dir, storeReal);
      stampSvelte(dir, version, marker);

      return dir;
    },
  };
}
