import {createRequire} from 'node:module';
import {join} from 'node:path';
import type * as VueCompiler from 'vue/compiler-sfc';

import {cliPackageRoot} from './cli-package-root.js';

/**
 * The CLI's own Vue compiler. A plugin never ships Vue (the host's copy serves it), so the Vue in the plugin's folder
 * does not belong to anything in the bundle; the plugins of `unplugin-vue` and `@vitejs/plugin-vue` would still take
 * it, from the folder the command runs in or the Vite root, and write code for another Vue than the host's.
 */
export function cliVueCompiler(): typeof VueCompiler {
  return createRequire(join(cliPackageRoot(), 'package.json'))('vue/compiler-sfc') as typeof VueCompiler;
}
