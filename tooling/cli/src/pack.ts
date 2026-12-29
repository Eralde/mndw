import {createHash} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {type BuildFailure, type Message, type Metafile, type OutputFile, type Plugin, build, transform} from 'esbuild';
import vuePlugin from 'unplugin-vue/esbuild';
import type {PluginManifestOutput} from '@mndw/sdk-internal';
import {pluginDependencies, sharedSpecifiers} from '@mndw/sdk-internal/shared-dependencies';
import {angularLinkerEsbuildPlugin} from '@mndw/angular-compiler/linker';
import {type AngularCompileResult, compileAngular} from './angular-compiler.js';
import {backendScriptError, runBackendScript} from './backend-build.js';
import {findScriptBlockingWarnings} from './eval-check.js';
import {checkExternalImports} from './external-imports.js';
import {type ProductTarget} from './go-target.js';
import {CliError} from './errors.js';
import {type PluginFramework, detectFramework} from './framework.js';
import {hasShebang, toLfBuffer} from './line-endings.js';
import {buildLock, findBundledSharedDependencies, findExternalSharedDependencies, serializeLock} from './lock.js';
import {packNodePaths} from './cli-node-paths.js';
import {readManifest} from './manifest.js';
import {validatePluginCatalogs} from './i18n-validator.js';
import {resolvePluginDir} from './paths.js';
import {assertRemoveCommand, removeCommandOf, removeScriptWarnings} from './remove-command.js';
import {type PackedPluginArtifact} from './packed-plugin-artifact.js';
import {
  type WorkerReference,
  collectWorkerReferences,
  libraryWorkerWarning,
  nestedWorkerWarnings,
  rewriteWorkerSpecifiers,
} from './pack-workers.js';
import {readPluginPackage} from './plugin-package.js';
import {iconSdkWarnings, readPluginIcon} from './plugin-icon.js';
import {promoteDirectory} from './promote-directory.js';
import {resolveDevelopmentSourceEntry, resolveProductionSourceEntry} from './source-entry.js';
import {checkPluginSvelte, svelteEsbuildPlugin} from './svelte-compiler.js';
import {THIRD_PARTY_LICENSES_FILE} from './third-party-licenses.js';
import {cliVueCompiler} from './vue-compiler.js';

/**
 * The global defs Angular's production AOT builds use (`GLOBAL_DEFS_FOR_TERSER_WITH_AOT` in
 * `@angular/compiler-cli/private/tooling`). `ngDevMode: false` drops `ɵsetClassMetadata` and other
 * dev-only code, `ngJitMode: false` drops JIT compiler references, and `ngI18nClosureMode: false`
 * drops Closure i18n. Packed production plugins are AOT-compiled, so none of these modes are needed.
 */
const ANGULAR_PRODUCTION_DEFINES: Readonly<Record<string, string>> = {
  ngDevMode: 'false',
  ngJitMode: 'false',
  ngI18nClosureMode: 'false',
};

export interface PackOptions {
  /** Output directory. Defaults to `<plugin-dir>/dist`. */
  readonly outDir?: string;
  /** Use `src/index.ts` instead of the configured production entry. */
  readonly development?: boolean;
  /** Skip the package backend build hook when a dev orchestrator already ran it. */
  readonly skipBackendBuild?: boolean;
  /** Replace manifest-declared backend files with binaries built for one product target. */
  readonly backendOverride?: BackendOverride;
  /** Runs a package-declared host backend build script. */
  readonly runBackendBuild?: (script: string, options: {cwd: string}) => BackendBuildRunResult;
}

export interface BackendBuildRunResult {
  readonly error?: Error;
  readonly status: number | null;
  readonly command?: string;
}

export interface BackendOverride {
  readonly target: ProductTarget;
  readonly sourceRoot: string;
  readonly files: readonly {
    readonly source: string;
    readonly destination: string;
    readonly mode?: number;
  }[];
}

export interface PackResult {
  readonly outDir: string;
  readonly framework: PluginFramework;
  readonly manifest: PluginManifestOutput;
  readonly manifestPath: string;
  readonly entryPath: string;
  readonly warnings: readonly string[];
}

export interface PackExamplePluginsOptions {
  /** One destination containing a subdirectory for each packed plugin. */
  readonly outDir: string;
  /** Directory containing manifest-backed plugin source directories. */
  readonly sourceDir?: string;
  /** Pack development entries so repository dev serves source-only behavior. */
  readonly development?: boolean;
  /**
   * Only pack example directories whose name this predicate accepts. Tests use it to leave out examples whose
   * toolchain is absent.
   */
  readonly include?: (name: string) => boolean;
}

interface StagedAsset {
  readonly rel: string;
  readonly contents: Buffer;
  readonly mode?: number;
}

function normalizeBackendContents(contents: Buffer, mode: number): Buffer {
  // eslint-disable-next-line no-bitwise -- POSIX executable permissions are mode bits.
  const isExecutable = (mode & 0o111) !== 0;

  if (!isExecutable || !hasShebang(contents)) {
    return contents;
  }

  return toLfBuffer(contents);
}

function angularAotSourcePlugin(angularCompile: AngularCompileResult | undefined): Plugin {
  return {
    name: 'mndw-angular-aot-source',
    setup(buildApi) {
      buildApi.onResolve(
        {filter: /^@mndw\/ui-angular(?:\/forms)?$/},
        (args) => {
          const path = angularCompile?.resolveModule(args.path);

          return path === undefined ? undefined : {path};
        },
      );
      buildApi.onLoad(
        {filter: /\.ts$/},
        (args) => {
          if (!angularCompile?.containsSource(args.path)) {
            return undefined;
          }

          const outputPath = angularCompile.sourceToOutput(args.path);

          // Bundling the source of a file the compiler did not emit would bring back the decorators it exists to remove.
          if (outputPath === undefined || !existsSync(outputPath)) {
            return {errors: [{text: `Angular compilation produced no output for ${args.path}`}]};
          }

          return {contents: readFileSync(outputPath, 'utf8'), loader: 'js', resolveDir: dirname(args.path)};
        },
      );
    },
  };
}

async function sanitizeBundleOutput(
  contents: Uint8Array,
  loader: 'js' | 'css',
  production: boolean,
): Promise<Buffer> {
  if (!production) {
    return Buffer.from(contents);
  }

  const source = Buffer.from(contents).toString('utf8');
  const result = loader === 'js'
    ? await transform(
      source,
      {
        loader: 'js',
        minify: true,
        legalComments: 'inline',
        format: 'esm',
        target: 'es2022',
      },
    )
    : await transform(source, {loader: 'css', minify: true, legalComments: 'inline'});

  return Buffer.from(result.code);
}

/**
 * Bundles a plugin entry in memory with the toolchain `pack` uses, including the framework compilers and
 * Angular AOT. Callers must clean up `angularCompile` when the output is no longer needed.
 */
interface CompiledPluginEntry {
  readonly framework: PluginFramework;
  readonly manifest: PluginManifestOutput;
  readonly result: {
    readonly outputFiles: readonly OutputFile[];
    readonly metafile: Metafile;
  };
  readonly angularCompile?: AngularCompileResult;
  /** Code the browser's content security policy blocks, found in the files the bundle keeps. */
  readonly scriptWarnings: readonly string[];
  /** Warnings about written external imports that fail when their code runs. */
  readonly importWarnings: readonly string[];
  /** Warnings about worker references that mndw cannot resolve to a file. */
  readonly workerWarnings: readonly string[];
  /** Worker files the bundle starts, found in its source inputs. */
  readonly workerReferences: readonly WorkerReference[];
  /** What the Svelte compiler warns about in the plugin's components, as `mndw dev` shows it. */
  readonly compilerWarnings: readonly string[];
}

function isBuildFailure(error: unknown): error is BuildFailure {
  return error instanceof Error && Array.isArray((error as {errors?: unknown}).errors);
}

function describeBuildMessage(message: Message, relativeTo?: string): string {
  const location = message.location;

  return location === null
    ? message.text
    : `${
      relativeTo === undefined ? location.file : relative(relativeTo, location.file)
    }:${location.line}:${location.column}: ${message.text}`;
}

/** Turns esbuild's aggregate failure into the one message line per problem an author can act on. */
function buildFailureError(failure: BuildFailure): CliError {
  const details = failure.errors.map((message) => `  ${describeBuildMessage(message)}`);

  return new CliError(`Build failed:\n${details.join('\n')}`);
}

async function compilePluginEntry(
  pluginDir: string,
  outDir: string,
  development: boolean,
): Promise<CompiledPluginEntry> {
  const resolvedDir = resolvePluginDir(pluginDir);
  const {manifest} = readManifest(pluginDir);
  const sourceEntry = development
    ? resolveDevelopmentSourceEntry(resolvedDir)
    : resolveProductionSourceEntry(resolvedDir);
  const framework = detectFramework(resolvedDir);

  if (framework === 'svelte') {
    checkPluginSvelte(resolvedDir);
  }

  let angularCompile: AngularCompileResult | undefined;
  const entryPoint = framework === 'angular'
    ? (angularCompile = compileAngular(resolvedDir, sourceEntry)).entryPath
    : join(resolvedDir, sourceEntry);

  try {
    const styleEntry = angularCompile === undefined ? undefined : join(angularCompile.cacheDir, 'styles.css');
    const entryPoints = styleEntry !== undefined && existsSync(styleEntry)
      ? [entryPoint, styleEntry]
      : [entryPoint];

    const result = await build({
      entryPoints,
      outdir: outDir,
      bundle: true,
      legalComments: 'inline',
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      metafile: true,
      logLevel: 'silent',
      nodePaths: packNodePaths(resolvedDir),
      external: pluginDependencies(framework),
      define: framework === 'angular' && !development ? ANGULAR_PRODUCTION_DEFINES : undefined,
      plugins: framework === 'angular'
        ? [angularAotSourcePlugin(angularCompile), angularLinkerEsbuildPlugin()]
        : framework === 'svelte'
        ? [svelteEsbuildPlugin(resolvedDir, manifest.name)]
        : framework === 'vue'
        ? [vuePlugin({
          isProduction: !development,
          sourceMap: false,
          // The scope id of the styles comes from the path under this folder, not from where the command runs.
          root: realpathSync(resolvedDir),
          compiler: cliVueCompiler(),
          template: {compilerOptions: {isCustomElement: (tag) => tag.startsWith('mndw-')}},
        })]
        : [],
    });

    const importWarnings = checkExternalImports(
      result.metafile,
      {
        pluginDir: resolvedDir,
        sharedSpecifiers: sharedSpecifiers(),
        ...(angularCompile === undefined ? {} : {angularCacheDir: angularCompile.cacheDir}),
      },
    );
    const workers = collectWorkerReferences(
      result.metafile,
      result.outputFiles.find((file) => file.path.endsWith('.js'))?.text ?? '',
      {
        pluginDir: resolvedDir,
        manifestEntry: manifest.entry,
        ...(angularCompile === undefined ? {} : {angularCacheDir: angularCompile.cacheDir}),
      },
    );

    return {
      framework,
      manifest,
      result,
      scriptWarnings: findScriptBlockingWarnings(result.metafile, resolvedDir, angularCompile?.cacheDir),
      importWarnings,
      workerWarnings: workers.warnings,
      workerReferences: workers.references,
      compilerWarnings: result.warnings
        .filter((warning) => warning.pluginName === 'mndw-svelte')
        .map((warning) => describeBuildMessage(warning, resolvedDir)),
      ...(angularCompile === undefined ? {} : {angularCompile}),
    };
  } catch (error) {
    angularCompile?.cleanup();

    throw isBuildFailure(error) ? buildFailureError(error) : error;
  }
}

export interface PluginStyles {
  readonly framework: PluginFramework;
  readonly css?: string;
  readonly scriptWarnings: readonly string[];
  readonly importWarnings: readonly string[];
  readonly workerWarnings: readonly string[];
  readonly compilerWarnings: readonly string[];
}

/** The CSS a plugin's sources emit, or undefined when they emit none. Never reads a previous `dist/`. */
export async function buildPluginStyles(pluginDir: string): Promise<PluginStyles> {
  const resolvedDir = resolvePluginDir(pluginDir);
  const compiled = await compilePluginEntry(pluginDir, join(resolvedDir, 'dist'), false);

  try {
    const css = compiled.result.outputFiles.find((file) => file.path.endsWith('.css'))?.text ?? '';
    const workers = await buildWorkerAssets(compiled.workerReferences, join(resolvedDir, 'dist'), resolvedDir, true);

    return {
      framework: compiled.framework,
      scriptWarnings: [...new Set([...compiled.scriptWarnings, ...workers.scriptWarnings])].sort(),
      importWarnings: [...new Set([...compiled.importWarnings, ...workers.importWarnings])].sort(),
      workerWarnings: [...new Set([...compiled.workerWarnings, ...workers.warnings])].sort(),
      compilerWarnings: compiled.compilerWarnings,
      ...(css.trim().length === 0 ? {} : {css}),
    };
  } finally {
    compiled.angularCompile?.cleanup();
  }
}

/**
 * Builds a vanilla, Svelte, Vue, or Angular plugin into an isolated output directory: bundles its entry to a
 * browser ESM module at `dist/<manifest.entry>` (host-shared deps kept external), writes any emitted
 * CSS to the host-expected `dist/index.css`, stages module workers referenced by plugin or bundled SDK
 * source, re-serializes the validated `manifest.json`, and copies every declared backend command.
 * The build runs entirely in memory and only swaps the output directory into place on
 * success, so a failed build never leaves a partial distribution.
 */
export async function packPlugin(pluginDir: string, options: PackOptions = {}): Promise<PackResult> {
  const resolvedDir = resolvePluginDir(pluginDir);
  const {manifest} = readManifest(pluginDir);
  const warnings = validatePluginCatalogs(resolvedDir, manifest, {strict: false});
  // Read and checked before any build or output, so a bad icon fails the pack as a missing catalog does.
  const iconAsset = readPluginIcon(resolvedDir, manifest);

  warnings.push(...iconSdkWarnings(resolvedDir, manifest));

  const outDir = options.outDir === undefined ? join(resolvedDir, 'dist') : resolve(process.cwd(), options.outDir);
  const defaultOutDir = join(resolvedDir, 'dist');

  if (outDir !== defaultOutDir && pathsOverlap(resolvedDir, outDir)) {
    throw new CliError(`Output directory overlaps plugin source: ${outDir}`);
  }

  const compiled = await compilePluginEntry(pluginDir, outDir, options.development === true);

  try {
    const result = compiled.result;

    const jsOutputs = result.outputFiles.filter((file) => file.path.endsWith('.js'));
    const jsOutput = jsOutputs.find((file) => file.path === join(outDir, 'index.js')) ?? jsOutputs[0];

    if (jsOutput === undefined) {
      throw new CliError('esbuild produced no JavaScript bundle');
    }

    const cssOutput = result.outputFiles.find((file) => file.path.endsWith('.css'));

    // Fail before mutating output if a host-shared dependency leaked into the bundle.
    const bundledShared = findBundledSharedDependencies(result.metafile, pluginDependencies(compiled.framework));

    if (bundledShared.length > 0) {
      throw new CliError(
        `Packed bundle must not include host-shared dependencies: ${bundledShared.join(', ')}`,
      );
    }

    const pkg = readPluginPackage(resolvedDir);
    const buildScript = pkg?.mndw?.backendBuildScript;

    if (
      typeof buildScript === 'string'
      && buildScript.length > 0
      && options.backendOverride === undefined
      && options.skipBackendBuild !== true
    ) {
      if (pkg?.scripts?.[buildScript] === undefined) {
        throw new CliError(`backend build script is not defined: ${buildScript}`);
      }

      const runner = options.runBackendBuild
        ?? ((script, runnerOptions) => runBackendScript(script, [], runnerOptions));
      const buildResult = runner(buildScript, {cwd: resolvedDir});

      if (buildResult.error || buildResult.status !== 0) {
        throw backendScriptError('Host backend build', manifest.name, buildScript, buildResult);
      }
    }

    // Read backend commands before mutating output, so missing commands fail cleanly.
    const auxiliaryBackendAssets = pkg?.mndw?.backendAssets ?? [];
    const overrideAssets = options.backendOverride === undefined
      ? undefined
      : collectBackendOverrideAssets(manifest, resolvedDir, options.backendOverride, auxiliaryBackendAssets);
    const backendAssets = options.backendOverride === undefined
      ? collectBackendAssets(manifest, resolvedDir, auxiliaryBackendAssets)
      : overrideAssets?.assets ?? [];
    const removeCommand = removeCommandOf(manifest);
    const removeAsset = backendAssets.find((asset) => asset.rel === removeCommand);

    // The archive carries one target's files, so the script is checked against that target here, after the
    // override replaced any binary.
    if (removeCommand !== undefined && removeAsset !== undefined) {
      assertRemoveCommand(removeCommand, removeAsset.contents, options.backendOverride?.target);
      warnings.push(...removeScriptWarnings(removeCommand, removeAsset.contents));
    }

    const luaModules = collectLuaModuleAssets(manifest, resolvedDir, backendAssets);
    const backendMetadata = options.backendOverride === undefined
      ? undefined
      : {
        target: options.backendOverride.target,
        files: (overrideAssets?.overrideAssets ?? []).map((asset) => ({
          path: asset.rel,
          sha256: createHash('sha256').update(asset.contents)
            .digest('hex'),
        })),
      };
    const artifact: PackedPluginArtifact = {
      schemaVersion: 1,
      plugin: manifest.name,
      entry: manifest.entry,
      staticBackends: backendAssetRelPaths(manifest),
      ...(backendMetadata === undefined ? {} : {backend: backendMetadata}),
    };
    const catalogAssets = collectCatalogAssets(manifest, resolvedDir);
    const workerReferences = compiled.workerReferences;
    const {
      assets: workerAssets,
      scriptWarnings: workerScriptWarnings,
      importWarnings: workerImportWarnings,
      warnings: workerBuildWarnings,
    } = await buildWorkerAssets(
      workerReferences,
      outDir,
      resolvedDir,
      !options.development,
    );
    const scriptWarnings = [...new Set([...compiled.scriptWarnings, ...workerScriptWarnings])].sort();
    const importWarnings = [...new Set([...compiled.importWarnings, ...workerImportWarnings])].sort();
    const workerWarnings = [...new Set([...compiled.workerWarnings, ...workerBuildWarnings])].sort();
    const mainBundle = await sanitizeBundleOutput(
      rewriteWorkerSpecifiers(jsOutput.contents, workerReferences),
      'js',
      !options.development,
    );
    const sharedDependencies = findExternalSharedDependencies(
      result.metafile,
      pluginDependencies(compiled.framework),
    );
    const lock = serializeLock(buildLock(manifest, compiled.framework, sharedDependencies, resolvedDir));

    const parent = dirname(outDir);

    mkdirSync(parent, {recursive: true});

    const staging = mkdtempSync(join(parent, '.mndw-pack-'));

    try {
      writeStaged(staging, manifest.entry, mainBundle);

      if (cssOutput !== undefined) {
        writeStaged(
          staging,
          'index.css',
          await sanitizeBundleOutput(cssOutput.contents, 'css', !options.development),
        );
      }

      writeStaged(staging, 'manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
      writeStaged(staging, 'mndw.lock.json', Buffer.from(lock));
      writeStaged(
        staging,
        'mndw-artifact.json',
        Buffer.from(`${JSON.stringify(artifact, null, 2)}\n`),
      );

      for (const output of jsOutputs) {
        if (output !== jsOutput) {
          const rel = relative(outDir, output.path);

          if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
            throw new CliError(`esbuild output escapes plugin directory: ${output.path}`);
          }

          writeStaged(staging, rel, await sanitizeBundleOutput(output.contents, 'js', !options.development));
        }
      }

      for (const asset of workerAssets) {
        writeStaged(staging, asset.rel, asset.contents);
      }

      const licenseAssets = collectBackendLicenses(options.backendOverride);

      const ownLicenses = [...backendAssets, ...luaModules, ...catalogAssets]
        .some((asset) => asset.rel === THIRD_PARTY_LICENSES_FILE);

      if (ownLicenses && licenseAssets.length > 0) {
        throw new CliError(
          `${THIRD_PARTY_LICENSES_FILE} at the plugin root is reserved for the licenses of the linked backend modules`,
        );
      }

      for (const asset of [...backendAssets, ...luaModules, ...licenseAssets]) {
        writeStaged(staging, asset.rel, asset.contents, asset.mode);
      }

      for (const asset of catalogAssets) {
        writeStaged(staging, asset.rel, asset.contents);
      }

      if (iconAsset !== undefined) {
        writeStaged(staging, iconAsset.rel, iconAsset.contents);
      }

      promoteDirectory(staging, outDir);
    } catch (error) {
      rmSync(staging, {recursive: true, force: true});

      throw error;
    }

    return {
      outDir,
      framework: compiled.framework,
      manifest,
      manifestPath: join(outDir, 'manifest.json'),
      entryPath: join(outDir, manifest.entry),
      warnings: [
        ...warnings,
        ...compiled.compilerWarnings,
        ...importWarnings,
        ...workerWarnings,
        ...scriptWarnings,
      ],
    };
  } finally {
    compiled.angularCompile?.cleanup();
  }
}

/** Packs every manifest-backed plugin directory below `sourceDir` into `outDir/<plugin-name>`. */
export async function packExamplePlugins(options: PackExamplePluginsOptions): Promise<string[]> {
  const sourceDir = resolve(process.cwd(), options.sourceDir ?? 'plugins/examples');
  const outDir = resolve(process.cwd(), options.outDir);
  const names = readdirSync(sourceDir, {withFileTypes: true})
    .filter((entry) => entry.isDirectory())
    .filter((entry) => existsSync(join(sourceDir, entry.name, 'manifest.json')))
    .map((entry) => entry.name)
    .filter((name) => options.include?.(name) ?? true)
    .sort();

  for (const name of names) {
    await packPlugin(join(sourceDir, name), {outDir: join(outDir, name), development: options.development});
  }

  return names;
}

/** Relative source paths of every declared backend command (deduped). */
function backendAssetRelPaths(manifest: PluginManifestOutput): string[] {
  const backend = manifest.backend;

  if (backend === undefined) {
    return [];
  }

  const paths: string[] = [];

  if (backend.kind === 'exec') {
    for (const route of backend.routes) {
      paths.push(route.command);
    }
  } else {
    paths.push(backend.command);
  }

  if (backend.removeCommand !== undefined) {
    paths.push(backend.removeCommand);
  }

  return [...new Set(paths)];
}

function allBackendAssetRelPaths(
  manifest: PluginManifestOutput,
  auxiliaryAssets: readonly string[],
): string[] {
  return [...new Set([...backendAssetRelPaths(manifest), ...auxiliaryAssets])];
}

async function buildWorkerAssets(
  references: readonly WorkerReference[],
  outDir: string,
  pluginDir: string,
  production: boolean,
): Promise<{
  assets: StagedAsset[];
  scriptWarnings: string[];
  importWarnings: string[];
  warnings: string[];
}> {
  const assets: StagedAsset[] = [];
  const scriptWarnings: string[] = [];
  const importWarnings: string[] = [];
  const warnings: string[] = [];
  const built = new Set<string>();
  const resolvedPluginDir = realpathSync(resolve(pluginDir));

  for (const reference of references) {
    if (built.has(reference.outputRel)) {
      continue;
    }

    const group = references.filter((item) => item.outputRel === reference.outputRel);
    const reporter = group.find((item) => item.own) ?? reference;
    let result;

    try {
      // A worker does not receive the page's import map, so every package it imports must be inlined.
      result = await build({
        entryPoints: [reference.sourcePath],
        outdir: outDir,
        bundle: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        write: false,
        logLevel: 'silent',
        metafile: true,
        nodePaths: packNodePaths(pluginDir),
      });
    } catch (error: unknown) {
      if (!reporter.own && isBuildFailure(error)) {
        const reason = error.errors[0]?.text ?? 'the worker build failed';

        warnings.push(libraryWorkerWarning(reporter.origin, reporter.line, `its build failed: ${reason}`));
        built.add(reference.outputRel);

        continue;
      }

      throw isBuildFailure(error) ? buildFailureError(error) : error;
    }

    const output = result.outputFiles.find((file) => file.path.endsWith('.js'));

    if (output === undefined) {
      if (!reporter.own) {
        warnings.push(libraryWorkerWarning(reporter.origin, reporter.line, 'its build produced no worker file'));
        built.add(reference.outputRel);

        continue;
      }

      throw new CliError(`esbuild produced no JavaScript bundle for worker: ${reference.sourcePath}`);
    }

    scriptWarnings.push(...findScriptBlockingWarnings(result.metafile, pluginDir));
    importWarnings.push(...checkExternalImports(result.metafile, {pluginDir, sharedSpecifiers: []}));
    warnings.push(...nestedWorkerWarnings(result.metafile, output.text, resolvedPluginDir));
    assets.push({
      rel: reference.outputRel,
      contents: await sanitizeBundleOutput(output.contents, 'js', production),
    });
    built.add(reference.outputRel);
  }

  return {assets, scriptWarnings, importWarnings, warnings};
}

function collectBackendAssets(
  manifest: PluginManifestOutput,
  pluginDir: string,
  auxiliaryAssets: readonly string[],
): StagedAsset[] {
  const removeCommand = removeCommandOf(manifest);

  return allBackendAssetRelPaths(manifest, auxiliaryAssets).map((rel) => {
    const declaredBy = auxiliaryAssets.includes(rel)
      ? 'package metadata'
      : rel === removeCommand
      ? 'backend.removeCommand'
      : 'manifest';

    return collectSourceBackendAsset(rel, pluginDir, declaredBy);
  });
}

// The file names the host's `require` can load: `<name>.lua` with a name of letters, digits and `_`.
const LUA_MODULE_FILE = /^[A-Za-z0-9_]+\.lua$/u;

/**
 * Every `<name>.lua` file in the directory of a Lua backend's script, apart from the ones already staged. The host's
 * `require` of a plain name loads `<script directory>/<name>.lua`, so the archive needs these beside the script. Not
 * recursive, the same as `require`. The modules are read, never run, so they keep plain file mode.
 */
function collectLuaModuleAssets(
  manifest: PluginManifestOutput,
  pluginDir: string,
  staged: readonly StagedAsset[],
): StagedAsset[] {
  const backend = manifest.backend;

  if (backend === undefined || backend.kind === 'exec' || backend.runtime !== 'embedded-lua') {
    return [];
  }

  const directory = dirname(backend.command);
  const alreadyStaged = new Set(staged.map((asset) => asset.rel));
  const names = readdirSync(safeJoin(pluginDir, directory)).filter((name) => LUA_MODULE_FILE.test(name))
    .sort();
  const assets: StagedAsset[] = [];

  for (const name of names) {
    const rel = directory === '.' ? name : `${directory}/${name}`;

    if (alreadyStaged.has(rel)) {
      continue;
    }

    const source = safeJoin(pluginDir, rel);

    if (statSync(source, {throwIfNoEntry: false})?.isFile() === true) {
      assets.push({rel, contents: readFileSync(source), mode: 0o644});
    }
  }

  return assets;
}

/**
 * The notice file a cross build wrote beside its binaries, when the backend links outside modules. It is not a
 * backend asset: it ships at the archive root and stays out of the packed backend metadata.
 */
function collectBackendLicenses(override: BackendOverride | undefined): StagedAsset[] {
  if (override === undefined) {
    return [];
  }

  const source = join(resolve(override.sourceRoot), THIRD_PARTY_LICENSES_FILE);

  if (statSync(source, {throwIfNoEntry: false})?.isFile() !== true) {
    return [];
  }

  return [{rel: THIRD_PARTY_LICENSES_FILE, contents: readFileSync(source), mode: 0o644}];
}

function collectBackendOverrideAssets(
  manifest: PluginManifestOutput,
  pluginDir: string,
  override: BackendOverride,
  auxiliaryAssets: readonly string[],
): {assets: StagedAsset[]; overrideAssets: StagedAsset[]} {
  const manifestAssets = backendAssetRelPaths(manifest);
  const auxiliaryAssetSet = new Set(auxiliaryAssets);
  const declared = new Set(allBackendAssetRelPaths(manifest, auxiliaryAssets));
  const destinations = new Set<string>();
  const sourceRoot = resolve(override.sourceRoot);

  if (declared.size === 0) {
    throw new CliError(`Backend override supplied for plugin without a declared backend: ${manifest.name}`);
  }

  const overrideAssets = override.files.map((file) => {
    if (destinations.has(file.destination)) {
      throw new CliError(`Duplicate target backend destination: ${file.destination}`);
    }

    if (!declared.has(file.destination)) {
      throw new CliError(`Target backend destination is not declared as a backend asset: ${file.destination}`);
    }

    const source = resolve(file.source);
    const sourceRelative = relative(sourceRoot, source);

    if (
      sourceRelative.startsWith('..')
      || isAbsolute(sourceRelative)
      || !existsSync(source)
      || !statSync(source).isFile()
    ) {
      throw new CliError(`Target backend source is outside its build output: ${source}`);
    }

    destinations.add(file.destination);

    const mode = file.mode ?? 0o755;

    return {
      rel: file.destination,
      contents: normalizeBackendContents(readFileSync(source), mode),
      mode,
    };
  });

  const assets: StagedAsset[] = [];

  for (const destination of manifestAssets) {
    const overrideAsset = overrideAssets.find((asset) => asset.rel === destination);

    assets.push(
      overrideAsset
        ?? collectSourceBackendAsset(
          destination,
          pluginDir,
          destination === removeCommandOf(manifest) ? 'backend.removeCommand' : 'manifest',
        ),
    );
  }

  for (const destination of auxiliaryAssetSet) {
    const overrideAsset = overrideAssets.find((asset) => asset.rel === destination);

    if (overrideAsset === undefined) {
      throw new CliError(`Target backend override is missing auxiliary destination: ${destination}`);
    }

    assets.push(overrideAsset);
  }

  return {assets, overrideAssets};
}

function collectSourceBackendAsset(rel: string, pluginDir: string, declaredBy: string): StagedAsset {
  const source = safeJoin(pluginDir, rel);

  try {
    const stat = statSync(source);

    if (!stat.isFile()) {
      throw new CliError(`Backend asset is not a regular file: ${source}`);
    }

    return {rel, contents: normalizeBackendContents(readFileSync(source), 0o755), mode: 0o755};
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError(`Missing backend asset "${rel}" declared by ${declaredBy}: ${source}`);
  }
}

function collectCatalogAssets(
  manifest: PluginManifestOutput,
  pluginDir: string,
): StagedAsset[] {
  if (manifest.i18n === undefined) {
    return [];
  }

  return Object.values(manifest.i18n.locales).map((rel) => {
    const source = safeJoin(pluginDir, rel);

    try {
      const stat = statSync(source);

      if (!stat.isFile()) {
        throw new CliError(`Catalog is not a regular file: ${source}`);
      }

      return {rel, contents: readFileSync(source)};
    } catch (error) {
      if (error instanceof CliError) {
        throw error;
      }

      throw new CliError(`Missing catalog declared in manifest: ${source}`);
    }
  });
}

function writeStaged(root: string, rel: string, contents: Buffer, mode?: number): void {
  const dest = safeJoin(root, rel);

  mkdirSync(dirname(dest), {recursive: true});
  writeFileSync(dest, contents);

  if (mode !== undefined) {
    chmodSync(dest, mode);
  }
}

/** Joins `rel` under `root`, rejecting any path that escapes `root`. */
function safeJoin(root: string, rel: string): string {
  const resolvedRoot = resolve(root);
  const dest = resolve(resolvedRoot, rel);

  if (dest !== resolvedRoot && !dest.startsWith(resolvedRoot + sep)) {
    throw new CliError(`Unsafe relative path escapes plugin directory: ${rel}`);
  }

  return dest;
}

/** True when either resolved path is the other or a descendant of it. */
function pathsOverlap(first: string, second: string): boolean {
  return first === second || first.startsWith(second + sep) || second.startsWith(first + sep);
}
