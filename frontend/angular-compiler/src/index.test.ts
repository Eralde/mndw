import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import * as compilerCli from '@angular/compiler-cli';
import {afterEach, describe, expect, it} from 'vitest';

import {compileAngular, createAngularCompiler} from './index.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

function makePlugin(includeGlobalStyles = false): string {
  const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-angular-compiler-test-'));

  temporaryDirectories.push(pluginDir);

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
        rootDir: 'src',
      },
      angularCompilerOptions: {strictInjectionParameters: true},
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
    }),
  );
  writeFileSync(join(pluginDir, 'manifest.json'), '{}');

  const sourceDir = join(pluginDir, 'src');

  mkdirSync(sourceDir);
  writeFileSync(join(sourceDir, 'index.ts'), 'export {AppComponent} from \'./app.component\';\n');
  writeFileSync(
    join(sourceDir, 'app.component.ts'),
    `import {Component, input} from '@angular/core';

@Component({
  selector: 'x-root',
  standalone: true,
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss'],
})
export class AppComponent {
  public readonly label = input<string>('initial');
}
`,
  );
  writeFileSync(join(sourceDir, 'app.component.html'), '<p>{{ label() }}</p>\n');
  writeFileSync(join(sourceDir, 'app.component.scss'), '.component { color: red; }\n');
  mkdirSync(join(sourceDir, 'nested'));
  writeFileSync(join(sourceDir, 'nested', 'child.ts'), 'export const child = true;\n');

  if (includeGlobalStyles) {
    writeFileSync(join(sourceDir, 'global.scss'), '.global { color: blue; }\n');
  }

  return pluginDir;
}

describe('Angular compiler public API', () => {
  it('uses compiler APIs exported from the package root', () => {
    expect(typeof compilerCli.NgtscProgram).toBe('function');
    expect(typeof compilerCli.performCompilation).toBe('function');
    expect(typeof compilerCli.readConfiguration).toBe('function');
  });
});

describe('compileAngular', () => {
  it('AOT-compiles a plugin without mutating source files', () => {
    const pluginDir = makePlugin();
    const source = readFileSync(join(pluginDir, 'src', 'app.component.ts'), 'utf8');
    const result = compileAngular(pluginDir);

    expect(existsSync(result.entryPath)).toBe(true);
    expect(readFileSync(join(result.cacheDir, 'app.component.js'), 'utf8')).toContain('ɵɵdefineComponent');
    expect(readFileSync(join(pluginDir, 'src', 'app.component.ts'), 'utf8')).toBe(source);

    result.cleanup();
  });

  it('keeps component styles encapsulated and out of the global styles', () => {
    const result = compileAngular(makePlugin());

    expect(result.globalStylesPath).toBeUndefined();
    expect(existsSync(join(result.cacheDir, 'styles.css'))).toBe(false);
    expect(readFileSync(join(result.cacheDir, 'app.component.js'), 'utf8')).toContain('[_ngcontent-%COMP%]');

    result.cleanup();
  });

  it('emits only stylesheets that no source file references as global styles', () => {
    const result = compileAngular(makePlugin(true));
    const globalStylesPath = result.globalStylesPath;
    const globalStyles = globalStylesPath === undefined ? '' : readFileSync(globalStylesPath, 'utf8');

    expect(globalStylesPath).toBe(join(result.cacheDir, 'styles.css'));
    expect(globalStyles).toContain('.global');
    expect(globalStyles).not.toContain('.component');

    result.cleanup();
  });
});

describe('createAngularCompiler', () => {
  it('maps source modules, recompiles incrementally, and exposes global styles', () => {
    const pluginDir = makePlugin(true);
    const compiler = createAngularCompiler(pluginDir);
    const first = compiler.compileInitial();
    const componentSource = join(pluginDir, 'src', 'app.component.ts');

    expect(first.sourceToOutput(componentSource)).toBe(join(first.outputDir, 'app.component.js'));
    expect(first.globalStylesPath).toBeDefined();

    const firstGlobalStylesPath = first.globalStylesPath;

    expect(firstGlobalStylesPath).toBeDefined();
    expect(firstGlobalStylesPath === undefined ? '' : readFileSync(firstGlobalStylesPath, 'utf8')).toContain('.global');
    expect(firstGlobalStylesPath === undefined ? '' : readFileSync(firstGlobalStylesPath, 'utf8'))
      .not.toContain('.component');
    expect(first.sourceToOutput(join(pluginDir, 'src', 'nested', 'child.ts')))
      .toBe(join(first.outputDir, 'nested', 'child.js'));

    writeFileSync(componentSource, readFileSync(componentSource, 'utf8').replace('initial', 'updated'));

    const second = compiler.update([componentSource]);

    expect(second.outputDir).not.toBe(first.outputDir);

    const secondComponentOutput = second.sourceToOutput(componentSource);

    expect(secondComponentOutput).toBeDefined();
    expect(secondComponentOutput === undefined ? '' : readFileSync(secondComponentOutput, 'utf8')).toContain('updated');

    const templatePath = join(pluginDir, 'src', 'app.component.html');

    writeFileSync(templatePath, '<h1>{{ label() }}</h1>\n');

    const third = compiler.update([templatePath]);

    const thirdComponentOutput = third.sourceToOutput(componentSource);

    expect(thirdComponentOutput).toBeDefined();
    expect(thirdComponentOutput === undefined ? '' : readFileSync(thirdComponentOutput, 'utf8')).toContain('<h1>');

    const stylePath = join(pluginDir, 'src', 'app.component.scss');

    writeFileSync(stylePath, '.component { color: green; }\n');

    const fourth = compiler.update([stylePath]);

    const fourthComponentOutput = fourth.sourceToOutput(componentSource);

    expect(fourthComponentOutput).toBeDefined();
    expect(fourthComponentOutput === undefined ? '' : readFileSync(fourthComponentOutput, 'utf8')).toContain('green');
    compiler.dispose();
  });

  it('finds the subpaths a package names in exports, the published @mndw/ui-angular among them', () => {
    const pluginDir = makePlugin();
    const library = join(pluginDir, 'node_modules/@mndw/ui-angular');

    mkdirSync(join(library, 'dist/types'), {recursive: true});
    writeFileSync(
      join(library, 'package.json'),
      JSON.stringify({
        name: '@mndw/ui-angular',
        exports: {
          '.': {types: './dist/types/index.d.ts'},
          './forms': {types: './dist/types/forms.d.ts'},
        },
      }),
    );
    writeFileSync(join(library, 'dist/types/index.d.ts'), 'export declare const main: number;\n');
    writeFileSync(join(library, 'dist/types/forms.d.ts'), 'export declare const forms: number;\n');
    writeFileSync(
      join(pluginDir, 'src/subpaths.ts'),
      'import {toObservable} from \'@angular/core/rxjs-interop\';\n'
        + 'import {main} from \'@mndw/ui-angular\';\n'
        + 'import {forms} from \'@mndw/ui-angular/forms\';\n'
        + 'export const all: unknown[] = [main, forms, toObservable];\n',
    );

    const compiler = createAngularCompiler(pluginDir);

    try {
      expect(() => compiler.compileInitial()).not.toThrow();
    } finally {
      compiler.dispose();
    }
  });

  it('takes a package from the plugin before the one the compiler has', () => {
    const pluginDir = makePlugin();
    const rxjs = join(pluginDir, 'node_modules/rxjs');

    mkdirSync(rxjs, {recursive: true});
    writeFileSync(join(rxjs, 'package.json'), JSON.stringify({name: 'rxjs', types: 'index.d.ts'}));
    writeFileSync(join(rxjs, 'index.d.ts'), 'export declare const owner: \'plugin\';\n');
    writeFileSync(
      join(pluginDir, 'src/owner.ts'),
      'import {owner} from \'rxjs\';\nexport const value: \'plugin\' = owner;\n',
    );

    const compiler = createAngularCompiler(pluginDir);

    try {
      expect(() => compiler.compileInitial()).not.toThrow();
    } finally {
      compiler.dispose();
    }
  });

  it('finds a package that is installed in a folder above the plugin', () => {
    const workspace = mkdtempSync(join(tmpdir(), 'mndw-angular-compiler-test-'));
    const pluginDir = join(workspace, 'plugin');
    const hoisted = join(workspace, 'node_modules/hoisted');

    temporaryDirectories.push(workspace);
    renameSync(makePlugin(), pluginDir);
    mkdirSync(hoisted, {recursive: true});
    writeFileSync(join(hoisted, 'package.json'), JSON.stringify({name: 'hoisted', types: 'index.d.ts'}));
    writeFileSync(join(hoisted, 'index.d.ts'), 'export declare const hoisted: number;\n');
    writeFileSync(
      join(pluginDir, 'src/hoisted.ts'),
      'import {hoisted} from \'hoisted\';\nexport const value = hoisted;\n',
    );

    const compiler = createAngularCompiler(pluginDir);

    try {
      expect(() => compiler.compileInitial()).not.toThrow();
    } finally {
      compiler.dispose();
    }
  });

  it('does not load the plugin\'s @types packages as global types', () => {
    const pluginDir = makePlugin();
    const types = join(pluginDir, 'node_modules/@types/globals');

    mkdirSync(types, {recursive: true});
    writeFileSync(join(types, 'package.json'), JSON.stringify({name: '@types/globals', types: 'index.d.ts'}));
    writeFileSync(join(types, 'index.d.ts'), 'declare const GLOBAL_VALUE: number;\n');
    writeFileSync(join(pluginDir, 'src/global.ts'), 'export const value: number = GLOBAL_VALUE;\n');

    const compiler = createAngularCompiler(pluginDir);

    try {
      expect(() => compiler.compileInitial()).toThrow(/GLOBAL_VALUE/);
    } finally {
      compiler.dispose();
    }
  });

  it('compiles files created while it runs, with the template and styles next to them', () => {
    const pluginDir = makePlugin();
    const compiler = createAngularCompiler(pluginDir);
    const indexSource = join(pluginDir, 'src', 'index.ts');
    const extraSource = join(pluginDir, 'src', 'extra.component.ts');

    compiler.compileInitial();
    writeFileSync(
      extraSource,
      'import {Component} from \'@angular/core\';\n'
        + '@Component({selector: \'x-extra\', standalone: true, templateUrl: \'./extra.component.html\','
        + ' styleUrls: [\'./extra.component.scss\']})\n'
        + 'export class ExtraComponent {}\n',
    );
    writeFileSync(join(pluginDir, 'src', 'extra.component.html'), '<b>extra</b>\n');
    writeFileSync(join(pluginDir, 'src', 'extra.component.scss'), '.extra { color: teal; }\n');
    writeFileSync(
      indexSource,
      `${readFileSync(indexSource, 'utf8')}export {ExtraComponent} from './extra.component';\n`,
    );

    const output = compiler.update([indexSource]);
    const extraOutput = output.sourceToOutput(extraSource);

    expect(extraOutput === undefined ? '' : readFileSync(extraOutput, 'utf8')).toMatch(/<b>extra<\/b>[\s\S]*teal/);
    compiler.dispose();
  });

  it('compiles past a link that leads nowhere and does not write through a link in src', () => {
    const pluginDir = makePlugin();
    const linked = join(pluginDir, 'linked.ts');
    const source = 'export const name = \'styles.scss\';\n';

    writeFileSync(linked, source);
    symlinkSync(linked, join(pluginDir, 'src/linked.ts'));
    symlinkSync('user@host.1', join(pluginDir, 'src/.#index.ts'));

    const compiler = createAngularCompiler(pluginDir);

    try {
      expect(() => compiler.compileInitial()).not.toThrow();
      expect(readFileSync(linked, 'utf8')).toBe(source);
    } finally {
      compiler.dispose();
    }
  });

  it('stops compiling a file once it is deleted', () => {
    const pluginDir = makePlugin();
    const compiler = createAngularCompiler(pluginDir);
    const childSource = join(pluginDir, 'src', 'nested', 'child.ts');
    const first = compiler.compileInitial();

    writeFileSync(childSource, 'export const child: number = \'text\';\n');

    expect(() => compiler.update([childSource])).toThrow(/child\.ts/);

    rmSync(childSource);

    expect(() => compiler.update([join(pluginDir, 'src', 'index.ts')])).not.toThrow();
    expect(compiler.currentOutput()?.outputDir).not.toBe(first.outputDir);
    compiler.dispose();
  });

  it('keeps last successful output when an update has diagnostics', () => {
    const pluginDir = makePlugin();
    const compiler = createAngularCompiler(pluginDir);
    const first = compiler.compileInitial();
    const componentSource = join(pluginDir, 'src', 'app.component.ts');

    writeFileSync(componentSource, 'export class Broken {');

    expect(() => compiler.update([componentSource])).toThrow();
    expect(compiler.currentOutput()?.outputDir).toBe(first.outputDir);
    compiler.dispose();
  });
});
