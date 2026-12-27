import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute, join, posix, relative, resolve, sep} from 'node:path';

import {
  type CompilerOptions,
  EmitFlags,
  type Program,
  createCompilerHost,
  formatDiagnostics,
  performCompilation,
  readConfiguration,
} from '@angular/compiler-cli';
import {compileString} from 'sass';

const COMPILER_NODE_MODULES = resolve(import.meta.dirname, '..', 'node_modules');

export class AngularCompilerError extends Error {
  constructor(message: string) {
    super(message);

    this.name = 'AngularCompilerError';
  }
}

export interface AngularCompileResult {
  readonly entryPath: string;
  readonly cacheDir: string;
  readonly globalStylesPath?: string;
  readonly sourceToOutput: (sourcePath: string) => string | undefined;
  readonly containsSource: (sourcePath: string) => boolean;
  readonly resolveModule: (specifier: string) => string | undefined;
  cleanup(): void;
}

export interface AngularCompilerOutput {
  readonly outputDir: string;
  readonly globalStylesPath?: string;
  sourceToOutput(sourcePath: string): string | undefined;
  containsSource(sourcePath: string): boolean;
  readonly resolveModule: (specifier: string) => string | undefined;
}

export interface AngularCompiler {
  compileInitial(): AngularCompilerOutput;
  update(changedFiles: readonly string[]): AngularCompilerOutput;
  currentOutput(): AngularCompilerOutput | undefined;
  dispose(): void;
  /** Folders outside the plugin whose sources are compiled with it. */
  readonly watchFolders: readonly string[];
}

/**
 * AOT-compiles an Angular plugin from a staged copy of its standalone tsconfig and src tree.
 * Sass is compiled before Angular compilation and the plugin source is never mutated.
 * Component stylesheets ship only encapsulated in the emitted JavaScript; `globalStylesPath`
 * holds only `.scss` files that no `.ts` file references.
 */
export function compileAngular(pluginDir: string, sourceEntry = 'src/index.ts'): AngularCompileResult {
  const compiler = createAngularCompiler(pluginDir);

  try {
    const output = compiler.compileInitial();
    const entryPath = output.sourceToOutput(resolve(pluginDir, sourceEntry));

    if (entryPath === undefined || !existsSync(entryPath)) {
      compiler.dispose();
      throw new AngularCompilerError(`Angular compilation produced no ${sourceEntry} output in ${output.outputDir}`);
    }

    return {
      entryPath,
      cacheDir: output.outputDir,
      globalStylesPath: output.globalStylesPath,
      sourceToOutput: (sourcePath: string): string | undefined => output.sourceToOutput(sourcePath),
      containsSource: (sourcePath: string): boolean => output.containsSource(sourcePath),
      resolveModule: (specifier: string): string | undefined => output.resolveModule(specifier),
      cleanup: () => compiler.dispose(),
    };
  } catch (error) {
    compiler.dispose();
    throw error;
  }
}

export function createAngularCompiler(pluginDir: string): AngularCompiler {
  validatePlugin(pluginDir);

  const library = workspaceLibraryRoot(pluginDir);
  const stageRoot = mkdtempSync(join(tmpdir(), 'mndw-ng-stage-'));
  const staging = linkPackageFolders(stageRoot, pluginDir, library);
  let current: AngularCompilerOutput | undefined;
  let program: Program | undefined;
  let disposed = false;

  const dispose = (): void => {
    if (disposed) {
      return;
    }

    disposed = true;

    rmSync(stageRoot, {recursive: true, force: true});

    if (current !== undefined) {
      rmSync(current.outputDir, {recursive: true, force: true});

      current = undefined;
    }
  };

  const compile = (changedFiles: readonly string[], initial: boolean): AngularCompilerOutput => {
    if (disposed) {
      throw new AngularCompilerError('Angular compiler has been disposed');
    }

    const stagedSources = stageSources(pluginDir, staging, changedFiles, initial, library);
    const outputDir = mkdtempSync(join(tmpdir(), 'mndw-ng-cache-'));

    try {
      if (current !== undefined) {
        cpSync(current.outputDir, outputDir, {recursive: true});
      }

      const configuration = readConfiguration(join(staging, 'tsconfig.json'));
      const diagnostics = [...configuration.errors];

      if (diagnostics.length > 0) {
        throw compilationError(diagnostics);
      }

      const compilerOptions: CompilerOptions = {
        ...configuration.options,
        outDir: outputDir,
        declaration: false,
        declarationMap: false,
        sourceMap: false,
      };
      const result = performCompilation({
        rootNames: configuration.rootNames,
        options: compilerOptions,
        host: createCompilerHost({options: compilerOptions}),
        oldProgram: program,
        emitFlags: EmitFlags.JS,
        forceEmit: true,
        modifiedResourceFiles: initial ? null : stagedSources.modifiedResourceFiles,
      });
      const allDiagnostics = [...result.diagnostics];

      if (allDiagnostics.length > 0) {
        throw compilationError(allDiagnostics);
      }

      if (result.emitResult?.emitSkipped === true || result.program === undefined) {
        throw new AngularCompilerError('Angular compilation emitted no JavaScript output');
      }

      const globalStylesPath = writeGlobalStyles(stagedSources.styles, outputDir);
      const next: AngularCompilerOutput = {
        outputDir,
        globalStylesPath,
        sourceToOutput: (sourcePath: string): string | undefined =>
          libraryOutput(library, outputDir, sourcePath) ?? sourceToOutput(pluginDir, outputDir, sourcePath),
        containsSource: (sourcePath: string): boolean =>
          isPluginSource(pluginDir, sourcePath) || librarySourcePath(library, sourcePath) !== undefined,
        resolveModule: (specifier: string): string | undefined => {
          const entry = LIBRARY_ENTRIES[specifier];
          const source = library === undefined || entry === undefined ? undefined : join(library, entry);

          return source !== undefined && libraryOutput(library, outputDir, source) !== undefined ? source : undefined;
        },
      };
      const previous = current;

      current = next;
      program = result.program;

      if (previous !== undefined) {
        rmSync(previous.outputDir, {recursive: true, force: true});
      }

      return next;
    } catch (error) {
      rmSync(outputDir, {recursive: true, force: true});
      throw error;
    }
  };

  const compileInitial = (): AngularCompilerOutput => {
    return compile([], true);
  };

  const update = (changedFiles: readonly string[]): AngularCompilerOutput => {
    if (current === undefined) {
      return compileInitial();
    }

    return compile(changedFiles, false);
  };

  return {
    compileInitial,
    update,
    currentOutput: (): AngularCompilerOutput | undefined => current,
    dispose,
    watchFolders: library === undefined ? [] : LIBRARY_FOLDERS.map((folder) => join(library, folder)),
  };
}

function validatePlugin(pluginDir: string): void {
  const tsconfigPath = join(pluginDir, 'tsconfig.json');

  if (!existsSync(tsconfigPath)) {
    throw new AngularCompilerError(`Angular plugin at ${pluginDir} is missing tsconfig.json`);
  }

  let tsconfig: unknown;

  try {
    tsconfig = JSON.parse(readFileSync(tsconfigPath, 'utf8'));
  } catch {
    throw new AngularCompilerError(`Invalid tsconfig.json in ${pluginDir}: not valid JSON`);
  }

  if (tsconfig === null || typeof tsconfig !== 'object' || !('angularCompilerOptions' in tsconfig)) {
    throw new AngularCompilerError(`Angular plugin at ${pluginDir} is missing angularCompilerOptions in tsconfig.json`);
  }

  if ('extends' in tsconfig) {
    throw new AngularCompilerError(`Angular plugin tsconfig.json must be standalone (no "extends"): ${tsconfigPath}`);
  }

  if (!existsSync(join(pluginDir, 'src'))) {
    throw new AngularCompilerError(`Angular plugin at ${pluginDir} is missing src/`);
  }

  validateCompileInputs(tsconfig, tsconfigPath);
}

const LIBRARY_STAGE = '.mndw-ui-angular';
const LIBRARY_FOLDERS = ['src', 'forms/src'];
const LIBRARY_ENTRIES: Readonly<Record<string, string>> = {
  '@mndw/ui-angular': 'src/index.ts',
  '@mndw/ui-angular/forms': 'forms/src/index.ts',
};

/**
 * The library's folder when the plugin gets it as TypeScript sources (the workspace); the published package is
 * already compiled and is not part of this program.
 */
function workspaceLibraryRoot(pluginDir: string): string | undefined {
  const link = join(pluginDir, 'node_modules/@mndw/ui-angular');

  return Object.values(LIBRARY_ENTRIES).every((entry) => existsSync(join(link, entry)))
    ? realpathSync(link)
    : undefined;
}

/** The path of a library source file, relative to the library, or undefined when it is not one that ships. */
function librarySourcePath(library: string | undefined, sourcePath: string): string | undefined {
  const path = library === undefined ? '' : relative(library, resolve(sourcePath)).replaceAll(sep, '/');

  return /^(?:forms\/)?src\/(?!fixtures\/).*(?<!\.test)\.ts$/.test(path) ? path : undefined;
}

function libraryOutput(library: string | undefined, outputDir: string, sourcePath: string): string | undefined {
  const path = librarySourcePath(library, sourcePath);
  const output = path === undefined ? undefined : join(outputDir, LIBRARY_STAGE, path.replace(/\.ts$/, '.js'));

  return output !== undefined && existsSync(output) ? output : undefined;
}

function stageSources(
  pluginDir: string,
  staging: string,
  changedFiles: readonly string[],
  initial: boolean,
  library: string | undefined,
): {modifiedResourceFiles: Set<string>; styles: string[]} {
  if (initial) {
    writeStagedTsconfig(readFileSync(join(pluginDir, 'tsconfig.json'), 'utf8'), staging, library);
    cpSync(join(pluginDir, 'src'), join(staging, 'src'), {recursive: true});
  } else {
    for (const changedFile of changedFiles) {
      const sourceFile = resolve(changedFile);
      const sourceRoot = resolve(pluginDir, 'src');
      const sourceRelative = relative(sourceRoot, sourceFile);

      if (sourceRelative.startsWith('..')) {
        continue;
      }

      const stagedFile = join(staging, 'src', sourceRelative);

      if (existsSync(sourceFile)) {
        mkdirSync(resolve(stagedFile, '..'), {recursive: true});
        cpSync(sourceFile, stagedFile);
      } else {
        rmSync(stagedFile, {force: true});

        if (sourceRelative.endsWith('.scss')) {
          rmSync(stagedFile.replace(/\.scss$/, '.css'), {force: true});
        }
      }
    }
  }

  // The library is staged inside the plugin's src folder, under a dot name that tsconfig `include` globs skip, so
  // the one program loads and emits only what the plugin imports. It is copied again for every compile, because Vite
  // does not report a new file, or a file the browser has not loaded yet.
  if (library !== undefined) {
    const stage = join(staging, 'src', LIBRARY_STAGE);

    rmSync(stage, {recursive: true, force: true});

    for (const folder of LIBRARY_FOLDERS) {
      cpSync(join(library, folder), join(stage, folder), {recursive: true});
    }
  }

  const compiledStyles = compileScss(join(staging, 'src'));

  if (initial) {
    return {modifiedResourceFiles: new Set(), styles: compiledStyles.styles};
  }

  for (const changedFile of changedFiles) {
    const sourceFile = resolve(changedFile);
    const sourceRelative = relative(resolve(pluginDir, 'src'), sourceFile);

    if (!sourceRelative.startsWith('..')) {
      compiledStyles.modifiedResourceFiles.add(join(staging, 'src', sourceRelative));
    }
  }

  return compiledStyles;
}

/**
 * Makes a folder that the staged plugin is compiled in. Node looks for a package in the closest `node_modules` and then
 * in each parent's, so three links at three depths find a package in the plugin's own packages first, then the
 * compiler's, then the workspace library's. The compiler then applies the rules a real install has to every package
 * (`exports`, `typesVersions`, `types`), not a path pattern that knows none of them.
 */
function linkPackageFolders(stageRoot: string, pluginDir: string, library: string | undefined): string {
  const compilerLevel = join(stageRoot, 'compiler');
  const staging = join(compilerLevel, 'plugin');

  mkdirSync(staging, {recursive: true});

  const links: ReadonlyArray<readonly [string | undefined, string]> = [
    [library === undefined ? undefined : join(library, 'node_modules'), stageRoot],
    [COMPILER_NODE_MODULES, compilerLevel],
    [resolve(pluginDir, 'node_modules'), staging],
  ];

  for (const [target, folder] of links) {
    if (target !== undefined && existsSync(target)) {
      symlinkSync(target, join(folder, 'node_modules'), 'junction');
    }
  }

  return staging;
}

function writeStagedTsconfig(
  tsconfigJson: string,
  staging: string,
  library: string | undefined,
): void {
  const config = JSON.parse(tsconfigJson) as Record<string, unknown>;
  const sourceCompilerOptions = config.compilerOptions;
  const compilerOptions = sourceCompilerOptions !== null && typeof sourceCompilerOptions === 'object'
    ? sourceCompilerOptions as Record<string, unknown>
    : {};
  const sourcePaths = compilerOptions.paths;
  const paths = sourcePaths !== null && typeof sourcePaths === 'object'
    ? sourcePaths as Record<string, unknown>
    : {};

  writeFileSync(
    join(staging, 'tsconfig.json'),
    `${
      JSON.stringify(
        {
          ...config,
          compilerOptions: {
            ...compilerOptions,
            baseUrl: compilerOptions.baseUrl ?? staging,
            // The linked `node_modules` would make TypeScript load every `@types` package of the plugin as global
            // types, which the plugin's own compile never did here.
            ...(compilerOptions.types === undefined && compilerOptions.typeRoots === undefined ? {types: []} : {}),
            // Packages are found the way Node finds them, so every subpath that a package names in `exports` works.
            // Only the library's sources, which are staged next to the plugin's, need a mapping.
            paths: {
              ...Object.fromEntries(
                library === undefined
                  ? []
                  : Object.entries(LIBRARY_ENTRIES).map(([name, entry]) => [
                    name,
                    [join(staging, 'src', LIBRARY_STAGE, entry)],
                  ]),
              ),
              ...paths,
            },
          },
        },
        null,
        2,
      )
    }\n`,
  );
}

function validateCompileInputs(tsconfig: object, tsconfigPath: string): void {
  const config = tsconfig as Record<string, unknown>;

  for (const field of ['include', 'files']) {
    if (!(field in config)) {
      continue;
    }

    const value = config[field];

    if (!Array.isArray(value)) {
      throw new AngularCompilerError(
        `Angular plugin tsconfig field "${field}" must be an array of strings: ${tsconfigPath}`,
      );
    }

    for (const rawEntry of value as unknown[]) {
      if (typeof rawEntry !== 'string') {
        throw new AngularCompilerError(
          `Angular plugin tsconfig field "${field}" must be an array of strings: ${tsconfigPath}`,
        );
      }

      const normalized = rawEntry.replaceAll('\\', '/');
      const resolved = posix.normalize(`/${normalized}`);

      if (resolved !== '/src' && !resolved.startsWith('/src/')) {
        throw new AngularCompilerError(`Angular plugin tsconfig ${field} entry must resolve within src: ${rawEntry}`);
      }
    }
  }
}

function compileScss(srcDir: string): {modifiedResourceFiles: Set<string>; styles: string[]} {
  const modified = new Set<string>();
  const styles: string[] = [];
  const componentStyles = new Set<string>();

  for (const file of walk(srcDir)) {
    if (!file.endsWith('.ts')) {
      continue;
    }

    const source = readFileSync(file, 'utf8');
    const references = source.matchAll(/['"]([^'"]+\.scss)['"]/g);

    for (const [, reference] of references) {
      if (reference !== undefined) {
        componentStyles.add(resolve(file, '..', reference));
      }
    }
  }

  for (const file of walk(srcDir)) {
    if (file.endsWith('.scss')) {
      const cssFile = file.replace(/\.scss$/, '.css');
      const css = compileString(readFileSync(file, 'utf8'), {loadPaths: [srcDir]}).css;

      writeFileSync(cssFile, css);
      modified.add(cssFile);

      if (!componentStyles.has(file)) {
        styles.push(css);
      }
    }
  }

  for (const file of walk(srcDir)) {
    if (file.endsWith('.ts')) {
      const source = readFileSync(file, 'utf8');

      if (source.includes('.scss')) {
        writeFileSync(file, source.replaceAll('.scss', '.css'));
        modified.add(file);
      }
    }
  }

  return {modifiedResourceFiles: modified, styles};
}

function writeGlobalStyles(styles: readonly string[], outputDir: string): string | undefined {
  const nonEmptyStyles = styles.filter((css) => css.length > 0);
  const globalStylesPath = join(outputDir, 'styles.css');

  if (nonEmptyStyles.length === 0) {
    rmSync(globalStylesPath, {force: true});

    return undefined;
  }

  writeFileSync(globalStylesPath, `${nonEmptyStyles.join('\n')}\n`);

  return globalStylesPath;
}

function isPluginSource(pluginDir: string, sourcePath: string): boolean {
  const sourceRelative = relative(resolve(pluginDir, 'src'), resolve(sourcePath));

  return sourceRelative === ''
    || (sourceRelative !== '..' && !sourceRelative.startsWith(`..${sep}`) && !isAbsolute(sourceRelative));
}

function sourceToOutput(pluginDir: string, outputDir: string, sourcePath: string): string | undefined {
  const sourceRoot = resolve(pluginDir, 'src');
  const absoluteSourcePath = resolve(sourcePath);
  const sourceRelative = relative(sourceRoot, absoluteSourcePath);

  if (sourceRelative.startsWith('..') || !sourceRelative.endsWith('.ts')) {
    return undefined;
  }

  return join(outputDir, sourceRelative.replace(/\.ts$/, '.js'));
}

function compilationError(diagnostics: readonly import('typescript').Diagnostic[]): AngularCompilerError {
  return new AngularCompilerError(`Angular compilation failed\n${formatDiagnostics(diagnostics)}`);
}

function walk(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap((entry) => {
    const full = join(dir, entry.name);

    return entry.isDirectory() ? walk(full) : [full];
  });
}
