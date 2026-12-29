import {existsSync, readFileSync, realpathSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import type {Plugin} from 'vite';

import {cliNodePaths} from './cli-node-paths.js';
import {cliPackageRoot} from './cli-package-root.js';
import {CliError} from './errors.js';
import {checkPluginSvelte, findSvelteDir, loadSvelteToolchain} from './svelte-compiler.js';

const VITE_PLUGIN_SVELTE = '@sveltejs/vite-plugin-svelte';

export type ViteSveltePlugin = (options: {compilerOptions: {warningFilter: (warning: never) => boolean}}) => Plugin[];

function findVitePlugin(fromDir: string): string | undefined {
  for (const modules of cliNodePaths(fromDir)) {
    if (existsSync(join(modules, VITE_PLUGIN_SVELTE, 'package.json'))) {
      return realpathSync(join(modules, VITE_PLUGIN_SVELTE));
    }
  }

  return undefined;
}

/** The Svelte version the Vite plugin in `dir` compiles with: the package it imports `svelte/compiler` from. */
function compilerVersionOf(dir: string): string {
  return loadSvelteToolchain(findSvelteDir(dir, dir)).version;
}

function entryOf(dir: string): string {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    exports?: {'.'?: {import?: {default?: string}}};
  };

  return join(dir, manifest.exports?.['.']?.import?.default ?? 'src/index.js');
}

/**
 * The Vite plugin that compiles a plugin's components in `mndw dev`. It compiles with the Svelte it sits beside and
 * cannot be given another, so the CLI's copy serves when its Svelte is the one the plugin runs on; otherwise the
 * plugin's own copy does, and when none compiles with the plugin's Svelte the command stops and says so.
 */
export async function loadViteSveltePlugin(pluginDir: string): Promise<ViteSveltePlugin> {
  const runtime = checkPluginSvelte(pluginDir);
  const cliCopy = findVitePlugin(cliPackageRoot());
  const ownCopy = findVitePlugin(pluginDir);
  const copies = [cliCopy, ownCopy].filter((dir): dir is string => dir !== undefined);
  const matching = copies.find((dir) => compilerVersionOf(dir) === runtime.version);

  if (matching === undefined && ownCopy !== undefined && ownCopy !== cliCopy) {
    throw new CliError(
      `The plugin runs on Svelte ${runtime.version} (${runtime.dir}) but its own ${VITE_PLUGIN_SVELTE} (${ownCopy}) `
        + `compiles with Svelte ${compilerVersionOf(ownCopy)}: update svelte and ${VITE_PLUGIN_SVELTE} in the `
        + 'plugin\'s devDependencies to versions that go together and install again, so that both use one Svelte.',
    );
  }

  if (matching === undefined) {
    const cliVersion = cliCopy === undefined ? 'none' : compilerVersionOf(cliCopy);

    throw new CliError(
      `The plugin runs on Svelte ${runtime.version} (${runtime.dir}) but the CLI's ${VITE_PLUGIN_SVELTE} compiles `
        + `with Svelte ${cliVersion}: add ${VITE_PLUGIN_SVELTE} to the plugin's devDependencies and install again `
        + 'so that it compiles with the plugin\'s Svelte.',
    );
  }

  const module = await import(pathToFileURL(entryOf(matching)).href) as {svelte: ViteSveltePlugin};

  return module.svelte;
}
