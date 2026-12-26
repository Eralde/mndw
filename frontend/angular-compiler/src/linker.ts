import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';

// Angular's npm packages ship "partial" declarations (`ɵɵngDeclare*`) that the browser finishes at run
// time through `new Function`, which a script policy without `unsafe-eval` blocks. Angular's own linker
// finishes the same work at build time, so every bundle that contains Angular library code goes through it.
// esbuild is not a dependency of this package, so the plugin shape is declared here and checked by the
// bundlers that use it.

const PARTIAL_DECLARATION_MARKER = 'ɵɵngDeclare';

interface LinkerBuild {
  onLoad(
    options: {filter: RegExp; namespace?: string},
    callback: (args: {path: string}) => Promise<{contents: string; loader: 'js'} | undefined>,
  ): void;
}

export interface AngularLinkerEsbuildPlugin {
  name: string;
  setup(build: LinkerBuild): void;
}

interface BabelTransformResult {
  readonly code?: string | null;
}

interface BabelCore {
  transformAsync(code: string, options: Record<string, unknown>): Promise<BabelTransformResult | null>;
}

type LinkerBabelPlugin = (...args: never[]) => unknown;

interface LinkerModules {
  readonly babel: BabelCore;
  readonly linkerPlugin: LinkerBabelPlugin;
}

let linkerModules: Promise<LinkerModules> | undefined;

const requireModule = createRequire(import.meta.url);

// Babel and the linker are loaded on the first file that needs them: most bundles have none. Babel is
// required rather than imported because it ships no type declarations.
function loadLinker(): Promise<LinkerModules> {
  linkerModules ??= (async () => {
    const linker = await import('@angular/compiler-cli/linker/babel');

    return {
      babel: requireModule('@babel/core') as BabelCore,
      linkerPlugin: linker.default as unknown as LinkerBabelPlugin,
    };
  })();

  return linkerModules;
}

/** True when the source holds a partial declaration that still needs the linker. */
export function needsAngularLinking(source: string): boolean {
  return source.includes(PARTIAL_DECLARATION_MARKER);
}

/** Links one file's partial declarations. Returns the source unchanged when it has none. */
export async function linkAngularSource(source: string, filename: string): Promise<string> {
  if (!needsAngularLinking(source)) {
    return source;
  }

  const {babel, linkerPlugin} = await loadLinker();
  const result = await babel.transformAsync(
    source,
    {
      filename,
      // The build has no source maps for library code, and no project Babel configuration may leak in.
      sourceMaps: false,
      inputSourceMap: false,
      compact: false,
      configFile: false,
      babelrc: false,
      browserslistConfigFile: false,
      plugins: [[linkerPlugin, {linkerJitMode: false, sourceMapping: false}]],
    },
  );

  if (result?.code === undefined || result.code === null) {
    throw new Error(`The Angular linker produced no output for ${filename}`);
  }

  return result.code;
}

/**
 * An esbuild plugin that links Angular library files. A file without a partial declaration is left to esbuild
 * (the callback returns `undefined`): esbuild empties a module that a package's `browser` field turns off only
 * when no plugin supplies its contents, so handing every file back would bring Node-only code into the bundle.
 */
export function angularLinkerEsbuildPlugin(): AngularLinkerEsbuildPlugin {
  return {
    name: 'mndw-angular-linker',
    setup(build) {
      build.onLoad(
        {filter: /\.[cm]?js$/, namespace: 'file'},
        async (args) => {
          const source = await readFile(args.path, 'utf8');

          if (!needsAngularLinking(source)) {
            return undefined;
          }

          return {contents: await linkAngularSource(source, args.path), loader: 'js'};
        },
      );
    },
  };
}
