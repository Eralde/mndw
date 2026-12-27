import fs from 'node:fs';
import path from 'node:path';
import {type AngularCompiler, type AngularCompilerOutput, createAngularCompiler} from './index.ts';
import {angularLinkerEsbuildPlugin, linkAngularSource, needsAngularLinking} from './linker.ts';
import type {EnvironmentModuleNode, HotUpdateOptions, Plugin} from 'vite';

type TransformResult = {code: string; map: null} | null;

const GLOBAL_STYLES_PREFIX = 'virtual:mndw-angular-global-styles:';

export interface AngularSandboxPluginDeps {
  createCompiler?: (pluginDir: string) => AngularCompiler;
  readFileSync?: (filePath: string) => string;
}

export function isAngularPlugin(pluginDir: string): boolean {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(pluginDir, 'tsconfig.json'), 'utf8')) as unknown;

    return config !== null && typeof config === 'object' && 'angularCompilerOptions' in config;
  } catch {
    return false;
  }
}

const defaultDeps: Required<AngularSandboxPluginDeps> = {
  createCompiler: createAngularCompiler,
  readFileSync: (filePath) => fs.readFileSync(filePath, 'utf8'),
};

/**
 * A Vite adapter for the shared incremental Angular compiler. Vite continues to use source
 * paths as module ids, while this plugin supplies Angular-emitted JavaScript for those ids.
 */
export function angularSandboxPlugin(
  pluginDir: string,
  deps: AngularSandboxPluginDeps = {},
): Plugin {
  const resolvedPluginDir = path.resolve(pluginDir);
  const mergedDeps = {...defaultDeps, ...deps};
  const compiler = mergedDeps.createCompiler(resolvedPluginDir);
  let output: AngularCompilerOutput;
  let failed = false;

  try {
    output = compiler.compileInitial();
  } catch (error) {
    compiler.dispose();
    throw error;
  }

  const globalStylesId = `${GLOBAL_STYLES_PREFIX}${encodeURIComponent(resolvedPluginDir)}`;
  const resolvedGlobalStylesId = `\0${globalStylesId}.js`;

  const isSourceFile = (id: string): boolean => {
    const sourcePath = path.resolve(stripQuery(id));

    return output.containsSource(sourcePath) && path.extname(sourcePath) === '.ts' && !sourcePath.endsWith('.d.ts');
  };

  const transform = (code: string, id: string): TransformResult | Promise<TransformResult> => {
    const sourcePath = path.resolve(stripQuery(id));

    if (!isSourceFile(sourcePath)) {
      // A linked workspace library is served as it is, not pre-bundled, so its partial declarations
      // are finished here instead of in the browser.
      return isLibraryScript(sourcePath) && needsAngularLinking(code)
        ? linkAngularSource(code, sourcePath).then((linked) => ({code: linked, map: null}))
        : null;
    }

    const outputPath = output.sourceToOutput(sourcePath);

    if (outputPath === undefined || !fs.existsSync(outputPath)) {
      return null;
    }

    let compiled = mergedDeps.readFileSync(outputPath);

    if (sourcePath === path.join(resolvedPluginDir, 'src', 'index.ts') && output.globalStylesPath !== undefined) {
      compiled = `${compiled}\nimport ${JSON.stringify(globalStylesId)};\n`;
    }

    return {code: compiled, map: null};
  };

  // Vite gives `handleHotUpdate` only changed files; `hotUpdate` also gets the created and deleted ones.
  const hotUpdate = (
    environment: string,
    {type, file, server}: HotUpdateOptions,
  ): EnvironmentModuleNode[] | undefined => {
    const sourcePath = path.resolve(stripQuery(file));

    // A new file matters at once only when the last compile failed, perhaps because the file was missing.
    if (environment !== 'client' || !isAngularResource(sourcePath, output) || (type === 'create' && !failed)) {
      return undefined;
    }

    try {
      output = compiler.update([sourcePath]);
      failed = false;
    } catch (error) {
      failed = true;

      server.config.logger.error(`[mndw-angular] ${errorMessage(error)}`);

      return [];
    }

    const {moduleGraph} = server.environments.client;
    const affected = [...moduleGraph.idToModuleMap.values()]
      .filter((module) => module.id !== null && isSourceFile(module.id));
    const globalStylesModule = moduleGraph.getModuleById(resolvedGlobalStylesId);

    if (globalStylesModule !== undefined) {
      affected.push(globalStylesModule);
    }

    for (const module of affected) {
      moduleGraph.invalidateModule(module);
    }

    return affected;
  };

  return {
    name: 'mndw-angular-sandbox',
    enforce: 'pre',
    config() {
      // Dependencies that Vite pre-bundles (such as @angular/forms) would otherwise keep their partial
      // declarations, which the browser can only finish with `new Function`.
      return {
        optimizeDeps: {
          esbuildOptions: {plugins: [angularLinkerEsbuildPlugin()]},
        },
      };
    },
    resolveId(id) {
      if (id === globalStylesId) {
        return resolvedGlobalStylesId;
      }

      return output.resolveModule(id);
    },
    load(id) {
      if (id !== resolvedGlobalStylesId) {
        return undefined;
      }

      const css = output.globalStylesPath === undefined ? '' : mergedDeps.readFileSync(output.globalStylesPath);
      const styleKey = JSON.stringify(globalStylesId);

      return `const css = ${JSON.stringify(css)};
const key = ${styleKey};
if (typeof document !== 'undefined') {
  let style = document.querySelector('style[data-mndw-angular-global="' + key + '"]');
  if (style === null) {
    style = document.createElement('style');
    style.setAttribute('data-mndw-angular-global', key);
    document.head.appendChild(style);
  }
  style.textContent = css;
}
export default css;
`;
    },
    transform,
    hotUpdate(options) {
      return hotUpdate(this.environment.name, options);
    },
    configureServer(server) {
      server.watcher.add([...compiler.watchFolders]);

      server.httpServer?.once('close', () => compiler.dispose());
    },
    closeBundle() {
      compiler.dispose();
    },
  };
}

function isLibraryScript(file: string): boolean {
  return ['.js', '.mjs', '.cjs'].includes(path.extname(file));
}

function stripQuery(id: string): string {
  return id.split('?', 1)[0];
}

function isAngularResource(file: string, output: AngularCompilerOutput): boolean {
  return output.containsSource(file) && ['.ts', '.html', '.scss', '.css'].includes(path.extname(file));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
