import {pluginDependencies, sharedImportMap} from '@mndw/sdk-internal/shared-dependencies';
import type {Plugin} from 'vite';

import type {PluginFramework} from '../framework.js';

/** Rewrites host-provided imports to root-relative URLs so each page loads them from its own origin. */
export function sharedExternals(framework: PluginFramework): Plugin {
  const urls = sharedImportMap();
  const externals = new Set(pluginDependencies(framework));

  return {
    name: 'mndw-dev-shared-externals',
    enforce: 'pre',
    resolveId(source) {
      if (!externals.has(source)) {
        return undefined;
      }

      const target = urls[source];

      if (target === undefined) {
        return undefined;
      }

      return {id: target, external: true};
    },
  };
}
