import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {type AngularCompiler, type AngularCompilerOutput, createAngularCompiler} from './index.js';
import type {EnvironmentModuleNode} from 'vite';

import {type AngularSandboxPluginDeps, angularSandboxPlugin} from './vite.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

function makeCompiler(pluginDir: string, failUpdates = false): AngularCompiler {
  const sourceFile = resolve(pluginDir, 'src', 'index.ts');
  const firstOutput = mkdtempSync(join(tmpdir(), 'mndw-angular-output-'));
  const secondOutput = mkdtempSync(join(tmpdir(), 'mndw-angular-output-'));

  temporaryDirectories.push(firstOutput, secondOutput);
  writeFileSync(join(firstOutput, 'index.js'), 'export const version = 1;');
  writeFileSync(join(secondOutput, 'index.js'), 'export const version = 2;');
  writeFileSync(join(firstOutput, 'styles.css'), '.global{color:red}');
  writeFileSync(join(secondOutput, 'styles.css'), '.global{color:blue}');

  const sourceToOutput = (outputDir: string, path: string): string | undefined =>
    path === sourceFile ? join(outputDir, 'index.js') : undefined;
  const containsSource = (path: string): boolean => path === sourceFile;

  const first: AngularCompilerOutput = {
    outputDir: firstOutput,
    globalStylesPath: join(firstOutput, 'styles.css'),
    sourceToOutput: (path) => sourceToOutput(firstOutput, path),
    containsSource,
    resolveModule: () => undefined,
  };
  const second: AngularCompilerOutput = {
    outputDir: secondOutput,
    globalStylesPath: join(secondOutput, 'styles.css'),
    sourceToOutput: (path) => sourceToOutput(secondOutput, path),
    containsSource,
    resolveModule: () => undefined,
  };
  let current = first;

  return {
    compileInitial: () => first,
    update: () => {
      if (failUpdates) {
        throw new Error('Angular compilation failed');
      }

      current = second;

      return second;
    },
    currentOutput: () => current,
    dispose: vi.fn(),
    watchFolders: [],
  };
}

function pluginDeps(compiler: AngularCompiler): AngularSandboxPluginDeps {
  return {createCompiler: () => compiler};
}

function makePlugin(): {pluginDir: string; sourceFile: string} {
  const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-angular-sandbox-plugin-'));

  temporaryDirectories.push(pluginDir);

  const sourceDir = join(pluginDir, 'src');

  mkdirSync(sourceDir);

  const sourceFile = join(sourceDir, 'index.ts');

  writeFileSync(sourceFile, 'export const version = 1;');

  return {pluginDir, sourceFile};
}

function makeWorkspaceAngularPlugin(): {pluginDir: string; uiAngularDir: string} {
  const {pluginDir} = makePlugin();
  const uiAngularDir = join(pluginDir, 'node_modules/@mndw/ui-angular');
  const angularCore = resolve(import.meta.dirname, '../node_modules/@angular/core');

  mkdirSync(join(pluginDir, 'node_modules/@mndw'), {recursive: true});
  mkdirSync(join(pluginDir, 'node_modules/@angular'), {recursive: true});
  symlinkSync(angularCore, join(pluginDir, 'node_modules/@angular/core'), 'dir');
  mkdirSync(join(uiAngularDir, 'src'), {recursive: true});
  mkdirSync(join(uiAngularDir, 'forms/src'), {recursive: true});
  writeFileSync(
    join(pluginDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        experimentalDecorators: true,
        useDefineForClassFields: false,
        skipLibCheck: true,
      },
      angularCompilerOptions: {strictInjectionParameters: true},
      include: ['src/**/*.ts'],
    }),
  );
  writeFileSync(
    join(pluginDir, 'src/index.ts'),
    'import {MndwScrollbarDirective} from "@mndw/ui-angular";\n'
      + 'import {MndwCheckedValueAccessor} from "@mndw/ui-angular/forms";\n'
      + 'export const directives = [MndwScrollbarDirective, MndwCheckedValueAccessor];\n',
  );
  writeFileSync(
    join(uiAngularDir, 'package.json'),
    JSON.stringify({
      name: '@mndw/ui-angular',
      exports: {
        '.': {types: './src/index.ts', default: './src/index.ts'},
        './forms': {types: './forms/src/index.ts', default: './forms/src/index.ts'},
      },
    }),
  );
  writeFileSync(join(uiAngularDir, 'src/index.ts'), 'export {MndwScrollbarDirective} from "./scrollbar.directive";\n');
  writeFileSync(
    join(uiAngularDir, 'src/scrollbar.directive.ts'),
    'import {Directive} from "@angular/core";\n'
      + '@Directive({selector: "[mndwScrollbar]", standalone: true})\n'
      + 'export class MndwScrollbarDirective {}\n',
  );
  writeFileSync(
    join(uiAngularDir, 'forms/src/index.ts'),
    'export {MndwCheckedValueAccessor} from "./checked-value-accessor";\n',
  );
  writeFileSync(
    join(uiAngularDir, 'forms/src/checked-value-accessor.ts'),
    'import {Directive} from "@angular/core";\n'
      + '@Directive({selector: "[mndwCheckedValueAccessor]", standalone: true})\n'
      + 'export class MndwCheckedValueAccessor {}\n',
  );

  return {pluginDir, uiAngularDir};
}

interface HotUpdate {
  readonly update: (file: string, type?: 'create' | 'update' | 'delete') => EnvironmentModuleNode[] | undefined;
  readonly logger: {error: ReturnType<typeof vi.fn>};
}

function callHotUpdate(
  plugin: ReturnType<typeof angularSandboxPlugin>,
  options: {type: string; file: string; server: unknown},
  environment = 'client',
): EnvironmentModuleNode[] | undefined {
  const hook = plugin.hotUpdate as unknown as (
    this: {environment: {name: string}},
    options: unknown,
  ) => EnvironmentModuleNode[] | undefined;

  return hook.call({environment: {name: environment}}, options);
}

function hotUpdateFor(plugin: ReturnType<typeof angularSandboxPlugin>, moduleIds: readonly string[]): HotUpdate {
  const logger = {error: vi.fn()};
  const moduleGraph = {
    idToModuleMap: new Map(moduleIds.map((id) => [id, {id}])),
    getModuleById: vi.fn(() => undefined),
    invalidateModule: vi.fn(),
  };
  const server = {config: {logger}, environments: {client: {moduleGraph}}};

  return {update: (file, type = 'update') => callHotUpdate(plugin, {type, file, server}), logger};
}

describe('angularSandboxPlugin', () => {
  it('serves real AOT output for workspace directives and reloads changed library sources', () => {
    const {pluginDir, uiAngularDir} = makeWorkspaceAngularPlugin();
    const compilers: AngularCompiler[] = [];
    const plugin = angularSandboxPlugin(
      pluginDir,
      {
        createCompiler: (compilerPluginDir) => {
          const compiler = createAngularCompiler(compilerPluginDir);

          compilers.push(compiler);

          return compiler;
        },
      },
    );
    const resolveId = plugin.resolveId as (id: string) => string | undefined;
    const transform = plugin.transform as (code: string, id: string) => {code: string} | null;
    const closeBundle = plugin.closeBundle as () => void;
    const scrollbarSource = join(uiAngularDir, 'src/scrollbar.directive.ts');
    const formsSource = join(uiAngularDir, 'forms/src/checked-value-accessor.ts');
    const hotUpdate = hotUpdateFor(plugin, [scrollbarSource]);

    try {
      expect(resolveId('@mndw/ui-angular')).toBe(join(uiAngularDir, 'src/index.ts'));
      expect(resolveId('@mndw/ui-angular/forms')).toBe(join(uiAngularDir, 'forms/src/index.ts'));
      expect(compilers[0]?.currentOutput()?.containsSource(scrollbarSource)).toBe(true);

      const scrollbar = transform('', scrollbarSource)?.code ?? '';
      const forms = transform('', formsSource)?.code ?? '';

      expect(scrollbar).toContain('ɵɵdefineDirective');
      expect(scrollbar).toMatch(/\["",\s*"mndwScrollbar",\s*""\]/);
      expect(scrollbar).not.toContain('ɵɵngDeclare');
      expect(scrollbar).not.toMatch(/\w+\(\{\s*selector\s*:/);
      expect(forms).toContain('ɵɵdefineDirective');
      expect(forms).toMatch(/\["",\s*"mndwCheckedValueAccessor",\s*""\]/);
      expect(forms).not.toContain('ɵɵngDeclare');

      const updatedSource = readFileSync(scrollbarSource, 'utf8').replace('mndwScrollbar', 'mndwScrollbarUpdated');

      writeFileSync(scrollbarSource, updatedSource);

      expect(hotUpdate.update(scrollbarSource)?.map((module) => module.id)).toContain(scrollbarSource);
      expect(transform('', scrollbarSource)?.code).toMatch(/\["",\s*"mndwScrollbarUpdated",\s*""\]/);

      const pluginOutputPath = compilers[0]?.currentOutput()?.outputDir;

      closeBundle();

      expect(pluginOutputPath === undefined ? false : existsSync(pluginOutputPath)).toBe(false);
    } finally {
      compilers[0]?.dispose();
    }
  });

  it('resolves and watches the workspace library only when it is sources and the plugin imports it', () => {
    const {pluginDir, uiAngularDir} = makeWorkspaceAngularPlugin();
    const importingCompiler = createAngularCompiler(pluginDir);

    try {
      const output = importingCompiler.compileInitial();

      expect(output.resolveModule('@mndw/ui-angular')).toBe(join(uiAngularDir, 'src/index.ts'));
      expect(output.resolveModule('@mndw/ui-angular/forms')).toBe(join(uiAngularDir, 'forms/src/index.ts'));
      expect(output.resolveModule('@mndw/ui-angular/other')).toBeUndefined();
    } finally {
      importingCompiler.dispose();
    }

    writeFileSync(join(pluginDir, 'src/index.ts'), 'export const plain = true;\n');

    const plainCompiler = createAngularCompiler(pluginDir);

    try {
      expect(plainCompiler.compileInitial().resolveModule('@mndw/ui-angular')).toBeUndefined();
      expect(plainCompiler.watchFolders).toEqual([join(uiAngularDir, 'src'), join(uiAngularDir, 'forms/src')]);
    } finally {
      plainCompiler.dispose();
    }

    // The published package ships `dist` only: it is not sources, so nothing of it is staged or watched.
    rmSync(join(uiAngularDir, 'src'), {recursive: true});
    rmSync(join(uiAngularDir, 'forms'), {recursive: true});
    mkdirSync(join(uiAngularDir, 'dist'));
    writeFileSync(join(uiAngularDir, 'dist/index.mjs'), 'export {};\n');

    const publishedCompiler = createAngularCompiler(pluginDir);

    try {
      const output = publishedCompiler.compileInitial();

      expect(output.resolveModule('@mndw/ui-angular')).toBeUndefined();
      expect(output.containsSource(join(uiAngularDir, 'src/index.ts'))).toBe(false);
      expect(publishedCompiler.watchFolders).toEqual([]);
    } finally {
      publishedCompiler.dispose();
    }
  });

  it('serves a library edit made while the plugin did not compile once the plugin is repaired', () => {
    const {pluginDir, uiAngularDir} = makeWorkspaceAngularPlugin();
    const pluginSource = join(pluginDir, 'src/index.ts');
    const scrollbarSource = join(uiAngularDir, 'src/scrollbar.directive.ts');
    const plugin = angularSandboxPlugin(pluginDir);
    const transform = plugin.transform as (code: string, id: string) => {code: string} | null;
    const hotUpdate = hotUpdateFor(plugin, [scrollbarSource]);
    const workingPlugin = readFileSync(pluginSource, 'utf8');

    try {
      writeFileSync(pluginSource, `${workingPlugin}export const broken: number = 'text';\n`);

      expect(hotUpdate.update(pluginSource)).toEqual([]);

      writeFileSync(
        scrollbarSource,
        readFileSync(scrollbarSource, 'utf8').replace('mndwScrollbar', 'mndwScrollbarRenamed'),
      );

      expect(hotUpdate.update(scrollbarSource)).toEqual([]);
      expect(hotUpdate.logger.error).toHaveBeenCalledTimes(2);

      writeFileSync(pluginSource, workingPlugin);

      expect(hotUpdate.update(pluginSource)).not.toEqual([]);
      expect(transform('', scrollbarSource)?.code).toMatch(/\["",\s*"mndwScrollbarRenamed",\s*""\]/);
    } finally {
      (plugin.closeBundle as () => void)();
    }
  });

  it('compiles the library once a plugin that did not use it imports it while it runs', () => {
    const {pluginDir, uiAngularDir} = makeWorkspaceAngularPlugin();
    const pluginSource = join(pluginDir, 'src/index.ts');
    const scrollbarSource = join(uiAngularDir, 'src/scrollbar.directive.ts');
    const withImport = readFileSync(pluginSource, 'utf8');

    writeFileSync(pluginSource, 'export const plain = true;\n');

    const plugin = angularSandboxPlugin(pluginDir);
    const resolveId = plugin.resolveId as (id: string) => string | undefined;
    const transform = plugin.transform as (code: string, id: string) => {code: string} | null;
    const hotUpdate = hotUpdateFor(plugin, [pluginSource]);

    try {
      expect(resolveId('@mndw/ui-angular')).toBeUndefined();

      writeFileSync(pluginSource, withImport);

      expect(hotUpdate.update(pluginSource)).not.toEqual([]);
      expect(resolveId('@mndw/ui-angular')).toBe(join(uiAngularDir, 'src/index.ts'));
      expect(transform('', scrollbarSource)?.code).toContain('ɵɵdefineDirective');
    } finally {
      (plugin.closeBundle as () => void)();
    }
  });

  it('compiles the present library sources when Vite reported no change in them', () => {
    const {pluginDir, uiAngularDir} = makeWorkspaceAngularPlugin();
    const pluginSource = join(pluginDir, 'src/index.ts');
    const libraryIndex = join(uiAngularDir, 'src/index.ts');
    const addedSource = join(uiAngularDir, 'src/added.directive.ts');
    const plugin = angularSandboxPlugin(pluginDir);
    const transform = plugin.transform as (code: string, id: string) => {code: string} | null;
    const watcher = {add: vi.fn()};

    try {
      (plugin.configureServer as unknown as (server: unknown) => void)({watcher, httpServer: null});

      expect(watcher.add).toHaveBeenCalledWith([join(uiAngularDir, 'src'), join(uiAngularDir, 'forms/src')]);

      writeFileSync(
        addedSource,
        'import {Directive} from "@angular/core";\n@Directive({selector: "[added]"})\nexport class Added {}\n',
      );
      writeFileSync(libraryIndex, `${readFileSync(libraryIndex, 'utf8')}export {Added} from './added.directive';\n`);

      expect(hotUpdateFor(plugin, [pluginSource]).update(pluginSource)).not.toEqual([]);
      expect(transform('', addedSource)?.code).toContain('ɵɵdefineDirective');
    } finally {
      (plugin.closeBundle as () => void)();
    }
  });

  it('serves compiled JavaScript for source module ids and virtual global styles', () => {
    const {pluginDir, sourceFile} = makePlugin();
    const plugin = angularSandboxPlugin(pluginDir, pluginDeps(makeCompiler(pluginDir)));
    const transform = plugin.transform as (code: string, id: string) => {code: string} | null;
    const load = plugin.load as (id: string) => string | undefined;
    const transformed = transform('raw source', sourceFile);

    expect(transformed?.code).toContain('version = 1');
    expect(transformed?.code).toContain('mndw-angular-global-styles');

    const resolvedStyles = `\0virtual:mndw-angular-global-styles:${encodeURIComponent(pluginDir)}.js`;
    const styles = load(resolvedStyles);

    expect(styles).toContain('.global{color:red}');
  });

  it('links a library script that Vite serves without pre-bundling it, and leaves other scripts alone', async () => {
    const {pluginDir} = makePlugin();
    const plugin = angularSandboxPlugin(pluginDir, pluginDeps(makeCompiler(pluginDir)));
    const transform = plugin.transform as (code: string, id: string) => Promise<{code: string} | null> | null;
    const partial = `import * as i0 from '@angular/core';
export class Service {}
Service.ɵfac = i0.ɵɵngDeclareFactory({minVersion: '12.0.0', version: '21.2.18', ngImport: i0, type: Service, deps: [], target: i0.ɵɵFactoryTarget.Injectable});`;
    const linked = await transform(partial, '/libs/ui/fesm2022/ui.mjs?v=1');

    expect(linked?.code).not.toContain('ɵɵngDeclare');
    expect(transform('export const plain = 1;', '/libs/ui/fesm2022/ui.mjs')).toBeNull();
    expect(transform(partial, '/libs/ui/styles.css')).toBeNull();
  });

  it('adds the linker to the dependency pre-bundling step', () => {
    const {pluginDir} = makePlugin();
    const plugin = angularSandboxPlugin(pluginDir, pluginDeps(makeCompiler(pluginDir)));
    const config = (plugin.config as unknown as () => {
      optimizeDeps: {esbuildOptions: {plugins: {name: string}[]}};
    })();

    expect(config.optimizeDeps.esbuildOptions.plugins.map((entry) => entry.name)).toEqual(['mndw-angular-linker']);
  });

  it('updates affected modules and keeps current output after failed HMR compilation', () => {
    const {pluginDir, sourceFile} = makePlugin();
    const compiler = makeCompiler(pluginDir, true);
    const plugin = angularSandboxPlugin(pluginDir, pluginDeps(compiler));
    const module = {id: sourceFile};
    const logger = {error: vi.fn()};
    const moduleGraph = {
      idToModuleMap: new Map([[sourceFile, module]]),
      getModuleById: vi.fn(),
      invalidateModule: vi.fn(),
    };
    const server = {environments: {client: {moduleGraph}}, config: {logger}};

    expect(callHotUpdate(plugin, {type: 'update', file: sourceFile, server})).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Angular compilation failed'));
    expect(moduleGraph.invalidateModule).not.toHaveBeenCalled();
  });

  it('compiles again when a file is created after a failed compile, once for all environments', () => {
    const {pluginDir, sourceFile} = makePlugin();
    const compiler = makeCompiler(pluginDir);
    const update = vi.spyOn(compiler, 'update');
    const plugin = angularSandboxPlugin(pluginDir, pluginDeps(compiler));
    const {update: hotUpdate} = hotUpdateFor(plugin, [sourceFile]);

    expect(hotUpdate(sourceFile, 'create')).toBeUndefined();

    update.mockImplementationOnce(() => {
      throw new Error('Cannot find module');
    });

    expect(hotUpdate(sourceFile)).toEqual([]);
    expect(callHotUpdate(plugin, {type: 'create', file: sourceFile, server: {}}, 'ssr')).toBeUndefined();
    expect(hotUpdate(sourceFile, 'create')).toHaveLength(1);
    expect(update).toHaveBeenCalledTimes(2);
  });

  it('publishes successful HMR output and disposes compiler with Vite', () => {
    const {pluginDir, sourceFile} = makePlugin();
    const compiler = makeCompiler(pluginDir);
    const plugin = angularSandboxPlugin(pluginDir, pluginDeps(compiler));
    const sourceModule = {id: sourceFile};
    const styleModule = {id: `\0virtual:mndw-angular-global-styles:${encodeURIComponent(pluginDir)}.js`};
    const moduleGraph = {
      idToModuleMap: new Map([[sourceFile, sourceModule]]),
      getModuleById: vi.fn((id: string) => id === styleModule.id ? styleModule : undefined),
      invalidateModule: vi.fn(),
    };
    const server = {environments: {client: {moduleGraph}}, config: {logger: {error: vi.fn()}}};
    const affected = callHotUpdate(plugin, {type: 'update', file: sourceFile, server});
    const transform = plugin.transform as (code: string, id: string) => {code: string} | null;

    expect(affected).toHaveLength(2);
    expect(moduleGraph.invalidateModule).toHaveBeenCalledTimes(2);
    expect(transform('raw source', sourceFile)?.code).toContain('version = 2');

    const dispose = vi.spyOn(compiler, 'dispose');
    const closeBundle = plugin.closeBundle as unknown as () => void;

    closeBundle();

    expect(dispose).toHaveBeenCalledOnce();
  });
});
