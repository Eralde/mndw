import {relative} from 'node:path';

import {pluginDependencies, sharedImportMap} from '@mndw/sdk-internal/shared-dependencies';
import type {Plugin} from 'vite';

import {externalImportProblem} from '../external-imports.js';
import type {PluginFramework} from '../framework.js';
import {packageNameOf} from '../lock.js';

/** Rewrites host-provided imports to root-relative URLs so each page loads them from its own origin. */
export function sharedExternals(framework: PluginFramework, pluginDir?: string): Plugin {
  const urls = sharedImportMap();
  const externals = pluginDependencies(framework);
  const exactExternals = new Set(externals);
  const packageNames = new Set(externals.map(packageNameOf));

  return {
    name: 'mndw-dev-shared-externals',
    enforce: 'pre',
    resolveId(source, importer) {
      const target = exactExternals.has(source) ? urls[source] : undefined;

      if (target !== undefined) {
        return {id: target, external: true};
      }

      if (packageNames.has(packageNameOf(source))) {
        const origin = importer === undefined || pluginDir === undefined
          ? importer ?? 'plugin source'
          : relative(pluginDir, importer);
        const problem = externalImportProblem(origin, source, 'import-statement', externals);

        if (problem?.severity === 'error') {
          this.error(problem.message);
        }
      }

      return undefined;
    },
  };
}
