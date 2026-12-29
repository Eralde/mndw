import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {validateManifest} from '@mndw/sdk-internal';
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

const renameFailure = vi.hoisted(() => ({destination: undefined as string | undefined, remaining: 0}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  return {
    ...actual,
    renameSync: (source: string, destination: string): void => {
      if (destination === renameFailure.destination && renameFailure.remaining > 0) {
        renameFailure.remaining--;
        throw new Error('simulated promotion failure');
      }

      actual.renameSync(source, destination);
    },
  };
});

import {CliError} from './errors.js';
import {checkNimToolchain} from './nim-backend-build.js';
import {buildPluginStyles, packExamplePlugins, packPlugin} from './pack.js';
import {parsePackedPluginArtifact} from './packed-plugin-artifact.js';
import {readPluginPackage} from './plugin-package.js';
import {checkZigToolchain} from './zig-toolchain.js';

// The full suites run in .github/workflows/ci-weekly.yml.
const skipSlowTests = process.env.MNDW_SKIP_SLOW_TESTS === '1';

interface ScaffoldOptions {
  readonly manifest: Record<string, unknown>;
  readonly index?: string;
  readonly files?: Readonly<Record<string, string>>;
}

function scaffold(dir: string, options: ScaffoldOptions): void {
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(options.manifest, null, 2));

  if (options.index !== undefined) {
    mkdirSync(join(dir, 'src'), {recursive: true});
    writeFileSync(join(dir, 'src', 'index.ts'), options.index);
  }

  for (const [rel, contents] of Object.entries(options.files ?? {})) {
    const full = join(dir, rel);

    mkdirSync(join(full, '..'), {recursive: true});
    writeFileSync(full, contents);
  }
}

const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24z"/></svg>';

function widgetManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    name: 'sample-widget',
    version: '0.1.0',
    type: 'widget',
    label: 'Sample',
    entry: 'index.js',
    size: {w: 3, h: 2},
    ...overrides,
  };
}

/** A minimal Angular plugin whose only component carries the `.a .b` stylesheet `src/x.component.scss`. */
function angularPluginFiles(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        experimentalDecorators: true,
        useDefineForClassFields: false,
        outDir: '.ngc-cache',
        rootDir: 'src',
      },
      angularCompilerOptions: {strictInjectionParameters: true},
      include: ['src/**/*.ts'],
    }),
    'src/app.component.ts': 'import {Component} from "@angular/core";\n'
      + '@Component({selector: "x-root", standalone: true, template: "<b></b>", styleUrls: ["./x.component.scss"]})\n'
      + 'export class AppComponent {}\n',
    'src/x.component.scss': '.a{.b{color:red}}',
    'src/index.ts': 'import "zone.js";\nimport "@angular/compiler";\n'
      + 'import {createApplication} from "@angular/platform-browser";\n'
      + 'import * as d3 from "d3";\n'
      + 'import {AppComponent} from "./app.component";\n'
      + 'export const createInstance = () => { void createApplication; void AppComponent; return {unmount() {}, d3, source: "DEV_ONLY_ANGULAR_ENTRY"}; };\n',
    'src/index.prod.ts': 'import "zone.js";\nimport "@angular/compiler";\n'
      + 'import {createApplication} from "@angular/platform-browser";\n'
      + 'import * as d3 from "d3";\n'
      + 'import {AppComponent} from "./app.component";\n'
      + 'export const createInstance = () => { void createApplication; void AppComponent; return {unmount() {}, d3, source: "PRODUCTION_ANGULAR_ENTRY"}; };\n',
    'package.json': JSON.stringify({mndw: {productionEntry: 'src/index.prod.ts'}}),
    'node_modules/d3/package.json': JSON.stringify({name: 'd3', type: 'module', module: 'index.js',
      types: 'index.d.ts'}),
    'node_modules/d3/index.d.ts': 'export const marker: string;\n',
    'node_modules/d3/index.js': 'export const marker = "d3 bundled";\n',
    ...extra,
  };
}

describe('packPlugin', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-pack-'));
  });

  afterEach(() => {
    renameFailure.destination = undefined;
    renameFailure.remaining = 0;

    rmSync(dir, {recursive: true, force: true});
  });

  it('bundles a vanilla plugin to dist/<entry> with a validated manifest', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest(),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );

    const result = await packPlugin(dir);

    expect(result.framework).toBe('vanilla');
    expect(result.outDir).toBe(join(dir, 'dist'));
    expect(existsSync(join(dir, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(join(dir, 'dist', 'manifest.json'))).toBe(true);

    const packedManifest = JSON.parse(readFileSync(join(dir, 'dist', 'manifest.json'), 'utf8')) as {name: string};

    expect(packedManifest.name).toBe('sample-widget');
  });

  it('removes build-path comments from JS and CSS while preserving license notices', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'css-comments-widget'}),
        index:
          '/*! plugin license */\n// /Users/build-machine/plugin/src/index.ts\nimport "./index.css";\nexport const createInstance = () => ({unmount() {}});\n',
        files: {
          'src/index.css':
            '/* /private/var/folders/build-cache/styles.css */ .widget { color: red; } /*! third-party license */\n',
        },
      },
    );

    await packPlugin(dir);

    const js = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');
    const css = readFileSync(join(dir, 'dist', 'index.css'), 'utf8');

    expect(js).not.toContain('/Users/build-machine');
    expect(js).toContain('/*! plugin license */');
    expect(css).not.toContain('/private/var/folders/build-cache');
    expect(css).toContain('/*! third-party license */');
    expect(css).toMatch(/color:\s*red/);
  });

  it('stages every manifest-declared catalog without adding artifact metadata', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'localized-widget',
          i18n: {
            defaultLocale: 'en',
            locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'},
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'i18n/en.json': '{"title":"Title"}\n',
          'i18n/ru.json': '{"title":"Заголовок"}\n',
        },
      },
    );

    await packPlugin(dir);

    expect(readFileSync(join(dir, 'dist', 'i18n', 'en.json'), 'utf8')).toContain('Title');
    expect(readFileSync(join(dir, 'dist', 'i18n', 'ru.json'), 'utf8')).toContain('Заголовок');
    expect(parsePackedPluginArtifact(JSON.parse(readFileSync(join(dir, 'dist', 'mndw-artifact.json'), 'utf8'))))
      .toEqual({
        schemaVersion: 1,
        plugin: 'localized-widget',
        entry: 'index.js',
        staticBackends: [],
      });
  });

  it('stages the icon at the path the manifest names, with the bytes it checked', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({icon: 'assets/icon.svg'}),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'assets/icon.svg': ICON_SVG,
          'node_modules/@mndw/sdk/package.json': JSON.stringify({name: '@mndw/sdk', version: '0.8.3'}),
        },
      },
    );

    const result = await packPlugin(dir);

    expect(readFileSync(join(dir, 'dist', 'assets', 'icon.svg'), 'utf8')).toBe(ICON_SVG);
    expect(result.warnings).toEqual([expect.stringContaining('this project builds with @mndw/sdk 0.8.3')]);
  });

  it.each([
    ['is missing', undefined, 'is missing'],
    ['holds a script', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><script/></svg>', 'cannot use'],
  ])('fails before it touches dist when the icon %s', async (_name, contents, sentence) => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({icon: 'assets/icon.svg'}),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: contents === undefined ? {} : {'assets/icon.svg': contents},
      },
    );
    mkdirSync(join(dir, 'dist'));
    writeFileSync(join(dir, 'dist', 'previous.txt'), 'earlier build');

    await expect(packPlugin(dir)).rejects.toThrow(sentence);
    expect(readFileSync(join(dir, 'dist', 'previous.txt'), 'utf8')).toBe('earlier build');
  });

  it('emits target-independent artifact metadata and omits compiled backend assets', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'compiled-widget',
          backend: {
            kind: 'exec',
            routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status', command: 'backend/status.sh'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {'package.json': JSON.stringify({mndw: {}}, null, 2), 'backend/status.sh': '#!/bin/sh\n'},
      },
    );

    await packPlugin(dir);

    const artifact = parsePackedPluginArtifact(
      JSON.parse(readFileSync(join(dir, 'dist', 'mndw-artifact.json'), 'utf8')),
    );

    expect(artifact).toEqual({
      schemaVersion: 1,
      plugin: 'compiled-widget',
      entry: 'index.js',
      staticBackends: ['backend/status.sh'],
    });
    expect(existsSync(join(dir, 'dist', 'backend', 'mndwd'))).toBe(false);
    expect(existsSync(join(dir, 'dist', 'backend', 'status.sh'))).toBe(true);
  });

  describe('Lua modules beside the script', () => {
    const luaManifest = widgetManifest({
      name: 'lua-widget',
      backend: {
        kind: 'service',
        protocolVersion: 1,
        runtime: 'embedded-lua',
        hostServices: {process: 1},
        command: 'backend/main.lua',
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
      },
    });
    const index = 'export const createInstance = () => ({unmount() {}});\n';

    const packedBackendFiles = (outDir: string): string[] => readdirSync(join(outDir, 'backend')).sort();

    it('packs every .lua file of the script directory, not only the command', async () => {
      scaffold(
        dir,
        {
          manifest: luaManifest,
          index,
          files: {
            'backend/main.lua': 'local util = require("util")\r\n',
            'backend/util.lua': 'return {}\r\n',
            'backend/notes.txt': 'not a module',
          },
        },
      );

      const result = await packPlugin(dir);

      expect(packedBackendFiles(result.outDir)).toEqual(['main.lua', 'util.lua']);
      expect(readFileSync(join(result.outDir, 'backend', 'util.lua'), 'utf8')).toBe('return {}\r\n');
      expect(parsePackedPluginArtifact(JSON.parse(readFileSync(join(result.outDir, 'mndw-artifact.json'), 'utf8'))))
        .toMatchObject({staticBackends: ['backend/main.lua']});
    });

    it('leaves a .lua file in a subdirectory of the script directory out', async () => {
      scaffold(
        dir,
        {
          manifest: luaManifest,
          index,
          files: {
            'backend/main.lua': 'return 1\n',
            'backend/util.lua': 'return 2\n',
            'backend/lib/deep.lua': 'return 3\n',
          },
        },
      );

      const result = await packPlugin(dir);

      expect(packedBackendFiles(result.outDir)).toEqual(['main.lua', 'util.lua']);
    });

    it('leaves out names `require` cannot load and dangling links, without stopping the pack', async () => {
      scaffold(
        dir,
        {
          manifest: luaManifest,
          index,
          files: {
            'backend/main.lua': 'return 1\n',
            'backend/util.lua': 'return 2\n',
            'backend/._util.lua': 'binary junk',
            'backend/my-mod.lua': 'return 3\n',
            'backend/util.test.lua': 'return 4\n',
          },
        },
      );

      // The lock file an editor leaves while a buffer has unsaved changes: a link whose target does not exist.
      symlinkSync('user@host.1:1', join(dir, 'backend', '.#util.lua'));
      // A link with a loadable name whose target is gone is not a module either.
      symlinkSync('missing.lua', join(dir, 'backend', 'gone.lua'));

      const result = await packPlugin(dir);

      expect(packedBackendFiles(result.outDir)).toEqual(['main.lua', 'util.lua']);
    });

    it('packs only the command of a backend that is not a Lua script', async () => {
      scaffold(
        dir,
        {
          manifest: widgetManifest({
            name: 'shell-widget',
            backend: {
              kind: 'service',
              protocolVersion: 1,
              command: 'backend/server.sh',
              routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status'}],
            },
          }),
          index,
          files: {'backend/server.sh': '#!/bin/sh\n', 'backend/stray.lua': 'return 1\n'},
        },
      );

      const result = await packPlugin(dir);

      expect(packedBackendFiles(result.outDir)).toEqual(['server.sh']);
    });

    it('packs only the commands of an exec backend', async () => {
      scaffold(
        dir,
        {
          manifest: widgetManifest({
            name: 'exec-widget',
            backend: {
              kind: 'exec',
              routes: [{id: 'one', transport: 'http', method: 'GET', path: 'one', command: 'backend/echo.sh'}],
            },
          }),
          index,
          files: {'backend/echo.sh': '#!/bin/sh\n', 'backend/stray.lua': 'return 1\n'},
        },
      );

      const result = await packPlugin(dir);

      expect(packedBackendFiles(result.outDir)).toEqual(['echo.sh']);
    });

    it('still adds the files mndw.backendAssets names, and a file named twice is packed once', async () => {
      scaffold(
        dir,
        {
          manifest: luaManifest,
          index,
          files: {
            'backend/main.lua': 'return 1\n',
            'backend/util.lua': 'return 2\n',
            'backend/data.json': '{}\n',
            'package.json': JSON.stringify({mndw: {backendAssets: ['backend/data.json', 'backend/util.lua']}}),
          },
        },
      );

      const result = await packPlugin(dir);

      expect(packedBackendFiles(result.outDir)).toEqual(['data.json', 'main.lua', 'util.lua']);

      // Staged as `backendAssets` stages it (executable), not again as a plain module.
      expect(statSync(join(result.outDir, 'backend', 'util.lua')).mode.toString(8).slice(-3)).toBe('755');
      expect(statSync(join(result.outDir, 'backend', 'main.lua')).mode.toString(8).slice(-3)).toBe('755');
    });
  });

  it('stages each backend command once with executable mode', async () => {
    scaffold(
      dir,
      {
        manifest: {
          manifestVersion: 1,
          name: 'exec-widget',
          version: '0.1.0',
          type: 'widget',
          label: 'Exec Backend',
          entry: 'index.js',
          size: {w: 3, h: 2},
          backend: {
            kind: 'exec',
            routes: [
              {id: 'one', transport: 'http', method: 'GET', path: 'one', command: 'backend/echo.sh'},
              {id: 'two', transport: 'http', method: 'POST', path: 'two', command: 'backend/echo.sh'},
            ],
          },
        },
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {'backend/echo.sh': '#!/bin/sh\n'},
      },
    );

    await packPlugin(dir);

    const artifact = parsePackedPluginArtifact(
      JSON.parse(readFileSync(join(dir, 'dist', 'mndw-artifact.json'), 'utf8')),
    );
    const mode = statSync(join(dir, 'dist', 'backend', 'echo.sh')).mode.toString(8).slice(-3);

    expect(artifact.staticBackends).toEqual(['backend/echo.sh']);
    expect(mode).toBe('755');
  });

  it('normalizes only shebang backend commands and preserves other packed files', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'crlf-backend-widget',
          backend: {
            kind: 'exec',
            routes: [
              {id: 'script', transport: 'http', method: 'GET', path: 'script', command: 'backend/main.sh'},
              {id: 'data', transport: 'http', method: 'GET', path: 'data', command: 'backend/data'},
            ],
          },
          i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json'}},
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'backend/main.sh': '#!/bin/sh\r\necho ready\r\n',
          'backend/data': 'binary-like data\r\n',
          'i18n/en.json': '{"label":"Ready"}\r\n',
        },
      },
    );

    await packPlugin(dir);

    expect(readFileSync(join(dir, 'dist', 'backend', 'main.sh'), 'utf8')).toBe('#!/bin/sh\necho ready\n');
    expect(readFileSync(join(dir, 'dist', 'backend', 'data'), 'utf8')).toBe('binary-like data\r\n');
    expect(readFileSync(join(dir, 'dist', 'i18n', 'en.json'), 'utf8')).toBe('{"label":"Ready"}\r\n');
  });

  it('injects a target backend and records its final digest', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'targeted-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/ping-util',
            routes: [{id: 'ping', transport: 'http', method: 'GET', path: 'ping'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );

    const backendPath = join(dir, 'target-build', 'ping-util');
    const backendBytes = Buffer.from('target backend');

    mkdirSync(join(dir, 'target-build'), {recursive: true});
    writeFileSync(backendPath, backendBytes);
    writeFileSync(join(dir, 'target-build', 'THIRD_PARTY_LICENSES'), 'licenses of the linked modules\n');

    await packPlugin(
      dir,
      {
        backendOverride: {
          target: 'mipsel',
          sourceRoot: join(dir, 'target-build'),
          files: [{source: backendPath, destination: 'backend/ping-util', mode: 0o755}],
        },
      },
    );

    const artifact = parsePackedPluginArtifact(
      JSON.parse(readFileSync(join(dir, 'dist', 'mndw-artifact.json'), 'utf8')),
    );

    if (artifact.backend === undefined) {
      throw new Error('packed artifact has no backend metadata');
    }

    expect(readFileSync(join(dir, 'dist', 'backend', 'ping-util'))).toEqual(backendBytes);
    expect(readFileSync(join(dir, 'dist', 'THIRD_PARTY_LICENSES'), 'utf8')).toBe('licenses of the linked modules\n');
    expect(artifact.backend.target).toBe('mipsel');
    expect(artifact.backend.files).toEqual([{
      path: 'backend/ping-util',
      sha256: '81f1557e4ad8e28f7900eadff63cb52a314ad75145ca70f0882af382e8b5963d',
    }]);
  });

  it('refuses a plugin backend asset that collides with the generated THIRD_PARTY_LICENSES', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'colliding-widget',
          backend: {
            kind: 'exec',
            routes: [{id: 'lookup', transport: 'http', method: 'GET', path: 'lookup', command: 'backend/lookup.sh'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'backend/lookup.sh': '#!/bin/sh\n',
          THIRD_PARTY_LICENSES: 'a file of the plugin\n',
          'package.json': JSON.stringify({mndw: {backendAssets: ['THIRD_PARTY_LICENSES']}}),
        },
      },
    );
    mkdirSync(join(dir, 'target-build'), {recursive: true});
    writeFileSync(join(dir, 'target-build', 'THIRD_PARTY_LICENSES'), 'generated\n');

    await expect(packPlugin(
      dir,
      {
        backendOverride: {
          target: 'mipsel',
          sourceRoot: join(dir, 'target-build'),
          files: [{source: join(dir, 'target-build', 'THIRD_PARTY_LICENSES'), destination: 'THIRD_PARTY_LICENSES'}],
        },
      },
    )).rejects.toThrow(/THIRD_PARTY_LICENSES at the plugin root is reserved/u);
    expect(existsSync(join(dir, 'dist'))).toBe(false);
  });

  it('bundles configured production source instead of the development source', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'configured-entry-widget'}),
        index: 'export const createInstance = () => ({unmount() {}, source: "DEV_ONLY_ENTRY"});\n',
        files: {
          'package.json': JSON.stringify({mndw: {productionEntry: 'src/index.prod.ts'}}),
          'src/index.prod.ts': 'export const createInstance = () => ({unmount() {}, source: "PRODUCTION_ENTRY"});\n',
        },
      },
    );

    await packPlugin(dir);

    const bundle = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');

    expect(bundle).toContain('PRODUCTION_ENTRY');
    expect(bundle).not.toContain('DEV_ONLY_ENTRY');
  });

  it('bundles development source when development packing is selected', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'development-entry-widget'}),
        index: 'export const createInstance = () => ({unmount() {}, source: "DEV_ONLY_ENTRY"});\n',
        files: {
          'package.json': JSON.stringify({mndw: {productionEntry: 'src/index.prod.ts'}}),
          'src/index.prod.ts': 'export const createInstance = () => ({unmount() {}, source: "PRODUCTION_ENTRY"});\n',
        },
      },
    );

    await packPlugin(dir, {development: true});

    const bundle = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');

    expect(bundle).toContain('DEV_ONLY_ENTRY');
    expect(bundle).not.toContain('PRODUCTION_ENTRY');
  });

  it('keeps development JavaScript and CSS readable', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'readable-development-widget'}),
        index: 'import "./index.css";\n'
          + 'export function createInstance(element: HTMLElement) {\n'
          + '  const readableDevelopmentValue = "readable";\n'
          + '  return {unmount() {}, element, readableDevelopmentValue};\n'
          + '}\n',
        files: {
          'src/index.css': '.widget {\n  color: red;\n}\n',
        },
      },
    );

    await packPlugin(dir, {development: true});

    const js = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');
    const css = readFileSync(join(dir, 'dist', 'index.css'), 'utf8');

    expect(js).toMatch(/function createInstance\(element\)/);
    expect(js).toMatch(/const readableDevelopmentValue\s*=\s*["']readable["']/);
    expect(css).toContain('.widget {');
    expect(css).toContain('  color: red;');
  });

  it('bundles shared packages into a module worker emitted alongside the main bundle', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'worker-widget'}),
        index: 'const worker = new Worker(new URL("./ticker.worker.ts", import.meta.url), {type: "module"});\n'
          + 'export const createInstance = () => ({unmount() { worker.terminate(); }});\n',
        files: {
          'src/ticker.worker.ts': '/*! worker license */\n// /Users/build-machine/plugin/ticker.worker.ts\n'
            + 'import {of} from "rxjs";\n'
            + 'import {ajax} from "rxjs/ajax";\n'
            + 'self.postMessage([of("tick"), typeof ajax]);\n',
        },
      },
    );

    await packPlugin(dir);

    const jsFiles = readdirSync(join(dir, 'dist')).filter((file) => file.endsWith('.js'));
    const workerFile = jsFiles.find((file) => file !== 'index.js');
    const bundle = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');
    const lock = JSON.parse(readFileSync(join(dir, 'dist', 'mndw.lock.json'), 'utf8')) as {
      sharedDependencies: Record<string, string>;
    };

    expect(jsFiles).toHaveLength(2);
    expect(jsFiles).toContain('ticker.worker.js');
    expect(workerFile).toBeDefined();
    expect(bundle).toContain('./ticker.worker.js');
    expect(bundle).not.toContain('./ticker.worker.ts');

    const workerBundle = workerFile === undefined
      ? ''
      : readFileSync(join(dir, 'dist', workerFile), 'utf8');

    expect(workerBundle).toContain('postMessage');
    expect(workerBundle).not.toContain('/Users/build-machine');
    expect(workerBundle).toContain('/*! worker license */');
    expect(workerBundle).not.toMatch(/(?:from|import)\s*["']rxjs(?:\/ajax)?["']/u);
    expect(lock.sharedDependencies).toEqual({});
  });

  it('warns about blocked scripts in a worker bundle without failing the pack', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'worker-eval-widget'}),
        index: 'const worker = new Worker(new URL("./ticker.worker.ts", import.meta.url), {type: "module"});\n'
          + 'export const createInstance = () => ({unmount() { worker.terminate(); }});\n',
        files: {
          'src/ticker.worker.ts': 'self.postMessage(eval("1"));\n',
        },
      },
    );

    const result = await packPlugin(dir);

    expect(result.warnings).toEqual([
      'src/ticker.worker.ts uses eval or new Function: mndw blocks it in the browser. '
      + 'If the plugin runs this code, it will fail.',
    ]);
    expect(existsSync(join(dir, 'dist', 'ticker.worker.js'))).toBe(true);
  });

  it('packs an Angular worker from its source and the packed worker runs', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'angular-worker-widget'}),
        index: 'const worker = new Worker(new URL("./ticker.worker.ts", import.meta.url), {type: "module"});\n'
          + 'export const createInstance = () => ({unmount() { worker.terminate(); }});\n',
        files: {
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'bundler',
              experimentalDecorators: true,
              useDefineForClassFields: false,
              outDir: '.ngc-cache',
              rootDir: 'src',
            },
            angularCompilerOptions: {strictInjectionParameters: true},
            include: ['src/**/*.ts'],
          }),
          'src/ticker.worker.ts': 'const scope = self as unknown as {postMessage: (value: string) => void};\n'
            + 'scope.postMessage(\'angular-tick\');\n',
        },
      },
    );

    const result = await packPlugin(dir);
    const workerPath = join(dir, 'dist', 'ticker.worker.js');
    const bundle = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');
    const script = 'globalThis.self = {postMessage: (value) => console.log(JSON.stringify(value))};\n'
      + `await import(${JSON.stringify(pathToFileURL(workerPath).href)});\n`;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8'});

    expect(result.framework).toBe('angular');
    expect(bundle).toContain('./ticker.worker.js');
    expect(bundle).not.toContain('./ticker.worker.ts');
    expect(output.trim()).toBe('"angular-tick"');
  });

  it('keeps the host-managed ticker worker out of the plugin bundle', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'host-ticker-widget'}),
        index: 'export const createInstance = (_el, ctx) => {\n'
          + '  const ticker = ctx.timers.createTicker();\n'
          + '  ticker.start(1000);\n'
          + '  return {unmount() { ticker.destroy(); }};\n'
          + '};\n',
      },
    );

    await packPlugin(dir);

    const jsFiles = readdirSync(join(dir, 'dist')).filter((file) => file.endsWith('.js'));
    const bundle = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');

    expect(jsFiles).toEqual(['index.js']);
    expect(bundle).toContain('createTicker');
    expect(bundle).not.toContain('ticker.worker');
  });

  it('bundles a svelte plugin and emits dist/index.css', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'svelte-widget'}),
        index: 'import App from "./App.svelte";\nexport const createInstance = () => ({unmount() {}, App});\n',
        files: {
          'src/App.svelte': '<style>/* build note */h1{color:red}/*! third-party license */</style>\n<h1>hi</h1>\n',
        },
      },
    );

    const result = await packPlugin(dir);

    expect(result.framework).toBe('svelte');
    expect(existsSync(join(dir, 'dist', 'index.js'))).toBe(true);
    expect(existsSync(join(dir, 'dist', 'index.css'))).toBe(true);

    const css = readFileSync(join(dir, 'dist', 'index.css'), 'utf8');

    expect(css).toContain('color');
    expect(css).not.toContain('build note');
    expect(css).toContain('/*! third-party license */');
  });

  it('bundles a vue plugin, keeps vue external, and emits dist/index.css', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'vue-widget'}),
        index: 'import {createApp} from "vue";\n'
          + 'import App from "./App.vue";\n'
          + 'export const createInstance = (el: HTMLElement) => {\n'
          + '  const app = createApp(App);\n'
          + '  app.mount(el);\n'
          + '  return {unmount() { app.unmount(); }};\n'
          + '};\n',
        files: {
          'src/App.vue': '<script setup lang="ts"></script>\n<template><h1>hi</h1>'
            + '<mndw-segmented label="Range"><mndw-segment value="day">Day</mndw-segment></mndw-segmented></template>\n'
            + '<style scoped>h1{color:red}</style>\n',
        },
      },
    );

    const result = await packPlugin(dir);

    expect(result.framework).toBe('vue');

    const js = readFileSync(join(result.outDir, 'index.js'), 'utf8');
    const lock = JSON.parse(readFileSync(join(result.outDir, 'mndw.lock.json'), 'utf8')) as {
      sharedDependencies: Record<string, string>;
    };

    expect(js).toMatch(/from\s*["']vue["']/);
    expect(js).not.toContain(dir);
    expect(js).not.toMatch(/resolveComponent\(["']mndw-(?:segmented|segment)["']\)/);
    expect(existsSync(join(result.outDir, 'index.css'))).toBe(true);
    expect(readFileSync(join(result.outDir, 'index.css'), 'utf8')).toMatch(/color:\s*red/);
    expect(Object.keys(lock.sharedDependencies)).toEqual(['vue']);
  });

  it.skipIf(skipSlowTests)(
    'AOT-compiles an angular plugin, keeps angular and d3 external, and ships component styles only encapsulated',
    async () => {
      scaffold(dir, {manifest: widgetManifest({name: 'ng-widget'}), files: angularPluginFiles()});

      const result = await packPlugin(dir);

      expect(result.framework).toBe('angular');

      const js = readFileSync(join(result.outDir, 'index.js'), 'utf8');

      expect(js).toMatch(/from\s*["']@angular\/core["']/);
      expect(js).toMatch(/(?:from|import)\s*["']zone\.js["']/);
      expect(js).toMatch(/from\s*["']d3["']/);
      expect(js).toMatch(/\.b\[_ngcontent-%COMP%\]\s*\{\s*color:\s*red/);
      expect(existsSync(join(result.outDir, 'index.css'))).toBe(false);
    },
  );

  const scaffoldWorkspaceUiAngularPlugin = (stubbedPaths: boolean): void => {
    const uiAngularDir = resolve(import.meta.dirname, '../../../frontend/ui-angular');
    const d3TypesDir = resolve(import.meta.dirname, '../../../plugins/builtin/mws-page/node_modules/@types/d3');
    const angularFormsDir = resolve(import.meta.dirname, '../../../frontend/ui-angular/node_modules/@angular/forms');
    const uiTypesDir = join(dir, 'test-types');
    const uiImports = 'import {AppComponent} from "./app.component";\n'
      + 'import {MndwScrollbarDirective} from "@mndw/ui-angular";\n'
      + 'import {MndwCheckedValueAccessor} from "@mndw/ui-angular/forms";\n'
      + 'export const createInstance = () => ({unmount() {}, AppComponent, directives: '
      + '[MndwScrollbarDirective, MndwCheckedValueAccessor]});\n';
    const files = angularPluginFiles({
      'src/app.component.ts': 'import {Component} from "@angular/core";\n'
        + '@Component({selector: "x-root", standalone: true, template: "<div></div>"})\n'
        + 'export class AppComponent {}\n',
      'src/index.ts': uiImports,
      'src/index.prod.ts': uiImports,
    });
    const tsconfigJson = files['tsconfig.json'];

    if (tsconfigJson === undefined) {
      throw new Error('Angular test fixture has no tsconfig.json');
    }

    const tsconfig = JSON.parse(tsconfigJson) as {compilerOptions: Record<string, unknown>};

    tsconfig.compilerOptions.strict = true;

    if (stubbedPaths) {
      tsconfig.compilerOptions.paths = {'@mndw/ui-angular': [join(uiTypesDir, 'index.d.ts')]};
    }

    files['tsconfig.json'] = JSON.stringify(tsconfig);

    scaffold(dir, {manifest: widgetManifest({name: 'ng-ui-angular-widget'}), files});

    if (stubbedPaths) {
      mkdirSync(uiTypesDir, {recursive: true});
      writeFileSync(join(uiTypesDir, 'index.d.ts'), 'export declare class MndwScrollbarDirective {}\n');
    }

    mkdirSync(join(dir, 'node_modules/@mndw'), {recursive: true});
    mkdirSync(join(dir, 'node_modules/@types'), {recursive: true});
    mkdirSync(join(dir, 'node_modules/@angular'), {recursive: true});
    symlinkSync(uiAngularDir, join(dir, 'node_modules/@mndw/ui-angular'), 'dir');
    symlinkSync(d3TypesDir, join(dir, 'node_modules/@types/d3'), 'dir');
    symlinkSync(angularFormsDir, join(dir, 'node_modules/@angular/forms'), 'dir');
  };

  it('AOT-compiles workspace UI Angular directives before bundling them', async () => {
    scaffoldWorkspaceUiAngularPlugin(false);

    const result = await packPlugin(dir);
    const js = readFileSync(join(result.outDir, 'index.js'), 'utf8');

    expect(result.framework).toBe('angular');
    expect(js).toMatch(/(?:ɵ|\\u0275){2}defineDirective/);
    expect(js).toMatch(/\["",\s*"mndwScrollbar",\s*""\]/);
    expect(js).toMatch(/(?:ɵ|\\u0275){2}defineComponent/);
    expect(js).not.toMatch(/(?:ɵ|\\u0275){2}ngDeclare/);
    expect(js).not.toMatch(/\w+\(\{\s*(?:selector|providedIn|bootstrap|declarations|pipes|imports)\s*:/);
    expect(js).not.toMatch(/\w+\(\{\s*name\s*:[^}]*\bpure\s*:/);
  });

  it('fails instead of bundling workspace UI Angular sources the compiler did not emit', async () => {
    scaffoldWorkspaceUiAngularPlugin(true);

    await expect(packPlugin(dir)).rejects.toThrow(/Angular compilation produced no output for .*ui-angular/);
  });

  it.skipIf(skipSlowTests)(
    'finishes the partial declarations of an Angular library the plugin bundles and keeps its browser field',
    async () => {
      scaffold(
        dir,
        {
          manifest: widgetManifest({name: 'ng-widget'}),
          files: angularPluginFiles({
            'src/index.prod.ts': 'import {LibService} from "ng-lib";\n'
              + 'import {AppComponent} from "./app.component";\n'
              + 'export const createInstance = () => { void LibService; void AppComponent; return {unmount() {}}; };\n',
            'node_modules/ng-lib/package.json': JSON.stringify({
              name: 'ng-lib',
              type: 'module',
              module: 'index.mjs',
              types: 'index.d.ts',
              browser: {'./node-only.mjs': false},
            }),
            'node_modules/ng-lib/node-only.mjs': 'export const marker = "NODE_ONLY_MARKER";\n',
            'node_modules/ng-lib/index.d.ts': 'export declare class LibService {}\n',
            'node_modules/ng-lib/index.mjs': 'import * as i0 from "@angular/core";\n'
              + 'import * as nodeOnly from "./node-only.mjs";\n'
              + 'export class LibService {}\n'
              + 'LibService.nodeOnly = nodeOnly.marker;\n'
              + 'LibService.ɵfac = i0.ɵɵngDeclareFactory({minVersion: "12.0.0", version: "21.2.18", ngImport: i0, '
              + 'type: LibService, deps: [], target: i0.ɵɵFactoryTarget.Injectable});\n',
          }),
        },
      );

      const result = await packPlugin(dir);
      const js = readFileSync(join(result.outDir, 'index.js'), 'utf8');

      expect(js).toMatch(/(?:ɵ|\\u0275)fac=function/);
      expect(js).not.toContain('ngDeclare');
      // A file the library's `browser` field turns off stays empty: the linker must not supply its contents.
      expect(js).not.toContain('NODE_ONLY_MARKER');
    },
  );

  it.skipIf(skipSlowTests)(
    'emits only angular stylesheets that no source file references as index.css',
    async () => {
      scaffold(
        dir,
        {
          manifest: widgetManifest({name: 'ng-widget'}),
          files: angularPluginFiles({'src/global.scss': '.ng-widget{.c{color:blue}}'}),
        },
      );

      const result = await packPlugin(dir);
      const css = readFileSync(join(result.outDir, 'index.css'), 'utf8');

      expect(css).toMatch(/\.ng-widget \.c\s*\{\s*color:/);
      expect(css).not.toMatch(/\.a\b|\.b\b|\bred\b/);
      expect(readFileSync(join(result.outDir, 'index.js'), 'utf8')).toContain('[_ngcontent-%COMP%]');
    },
  );

  it('stamps a version-1 mndw.lock.json with no shared deps when the bundle imports none', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'locked-widget', version: '2.5.0'}),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );

    await packPlugin(dir);

    const lock = JSON.parse(readFileSync(join(dir, 'dist', 'mndw.lock.json'), 'utf8')) as {
      lockVersion: number;
      plugin: {name: string; version: string};
      framework: string;
      sdkVersion: string;
      sharedDependencies: Record<string, string>;
    };

    expect(lock.lockVersion).toBe(1);
    expect(lock.plugin).toEqual({name: 'locked-widget', version: '2.5.0'});
    expect(lock.framework).toBe('vanilla');
    expect(typeof lock.sdkVersion).toBe('string');
    expect(lock.sharedDependencies).toEqual({});
  });

  it('packs a plugin that imports one shared dependency, lists only it in the lock, and keeps it external', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'rxjs-widget'}),
        index: 'import type {GeoPermissibleObjects} from "d3";\n'
          + 'import {of} from "rxjs";\n'
          + 'export const createInstance = () => ({unmount() {}, stream: of(1)});\n',
      },
    );

    await packPlugin(dir);

    const bundle = readFileSync(join(dir, 'dist', 'index.js'), 'utf8');
    const lock = JSON.parse(readFileSync(join(dir, 'dist', 'mndw.lock.json'), 'utf8')) as {
      sharedDependencies: Record<string, string>;
    };

    expect(bundle).toMatch(/from\s*"rxjs"/);
    expect(lock.sharedDependencies).toEqual({rxjs: '7.8.2'});
  });

  it('refuses a static import of an unprovided shared subpath before writing output', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest(),
        index: 'import {ajax} from "rxjs/ajax";\n'
          + 'export const createInstance = () => ({unmount() {}, ajax});\n',
      },
    );

    const error = await packPlugin(dir).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toBe(
      'Plugin will not load:\n  src/index.ts imports rxjs/ajax: the host does not provide this entry, so the plugin will not load. '
        + 'The host provides only rxjs and rxjs/operators of this package: import from there, or do without it.',
    );
    expect(existsSync(join(dir, 'dist'))).toBe(false);
  });

  it('rejects an unprovided shared subpath during validation', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest(),
        index: 'import {ajax} from "rxjs/ajax";\n'
          + 'export const createInstance = () => ({unmount() {}, ajax});\n',
      },
    );

    await expect(buildPluginStyles(dir)).rejects.toThrow(
      'Plugin will not load:\n  src/index.ts imports rxjs/ajax: the host does not provide this entry, so the plugin will not load. '
        + 'The host provides only rxjs and rxjs/operators of this package: import from there, or do without it.',
    );
  });

  it('warns about an optional require() in a worker bundle without failing the pack', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'worker-require-widget'}),
        index: 'const worker = new Worker(new URL("./ticker.worker.ts", import.meta.url), {type: "module"});\n'
          + 'export const createInstance = () => ({unmount() { worker.terminate(); }});\n',
        files: {
          'src/ticker.worker.ts': 'try { require("left-pad"); } catch {}\nself.postMessage("tick");\n',
        },
      },
    );

    const result = await packPlugin(dir);

    expect(result.warnings).toEqual([
      'src/ticker.worker.ts requires left-pad: browsers have no require(), so this code fails if it runs. '
      + 'Use an import statement instead.',
    ]);
    expect(existsSync(join(dir, 'dist', 'ticker.worker.js'))).toBe(true);
  });

  it('reports a worker build failure as one build error', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'worker-error-widget'}),
        index: 'const worker = new Worker(new URL("./ticker.worker.ts", import.meta.url), {type: "module"});\n'
          + 'export const createInstance = () => ({unmount() { worker.terminate(); }});\n',
        files: {
          'src/ticker.worker.ts': 'import "missing-worker-package";\nself.postMessage("tick");\n',
        },
      },
    );

    const error = await packPlugin(dir).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toMatch(
      /^Build failed:\n {2}.*ticker\.worker\.ts:\d+:\d+: Could not resolve "missing-worker-package"/u,
    );
    expect((error as Error).message).not.toMatch(/\bat\s+.+\(.+:\d+:\d+\)/u);
  });

  it('warns about blocked scripts without failing the pack', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'blocked-widget'}),
        index: 'import {run} from "evil-lib";\nimport "https://cdn.example.com/x.js";\n'
          + 'export const createInstance = () => ({unmount() {}, result: run("1")});\n',
        files: {
          'node_modules/evil-lib/package.json': JSON.stringify({name: 'evil-lib', main: 'index.js'}),
          'node_modules/evil-lib/index.js': 'export const run = (code) => eval(code);\n',
        },
      },
    );

    const result = await packPlugin(dir);

    expect(result.warnings).toEqual([
      'evil-lib uses eval or new Function: mndw blocks it in the browser. '
      + 'If the plugin runs this code, it will fail.',
      'src/index.ts imports https://cdn.example.com/x.js: mndw blocks scripts from other sites. '
      + 'Install the package and bundle it.',
    ]);
    expect(existsSync(join(dir, 'dist', 'index.js'))).toBe(true);
  });

  it('writes the bundle at a nested manifest entry path', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({entry: 'assets/app.js'}),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );

    await packPlugin(dir);

    expect(existsSync(join(dir, 'dist', 'assets', 'app.js'))).toBe(true);
  });

  it('fails when src/index.ts is missing, leaving no dist directory', async () => {
    scaffold(dir, {manifest: widgetManifest()});

    await expect(packPlugin(dir)).rejects.toBeInstanceOf(CliError);
    expect(existsSync(join(dir, 'dist'))).toBe(false);
  });

  it('copies declared backend commands', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'backend-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/server.sh',
            routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'backend/server.sh': '#!/bin/sh\necho server\n',
        },
      },
    );

    await packPlugin(dir);

    expect(existsSync(join(dir, 'dist', 'backend', 'server.sh'))).toBe(true);
  });

  it('packs a Lua command as a script, with no binary and no build hook', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'lua-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            runtime: 'embedded-lua',
            hostServices: {process: 1},
            command: 'backend/main.lua',
            routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {'backend/main.lua': 'mndw.route("state", function() return {} end)\r\n'},
      },
    );

    const result = await packPlugin(dir);

    expect(readFileSync(join(result.outDir, 'backend', 'main.lua'), 'utf8')).toBe(
      'mndw.route("state", function() return {} end)\r\n',
    );
    expect(parsePackedPluginArtifact(JSON.parse(readFileSync(join(result.outDir, 'mndw-artifact.json'), 'utf8'))))
      .toMatchObject({staticBackends: ['backend/main.lua']});
  });

  it('runs the declared host backend hook before staging its output', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'host-built-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/food',
            routes: [{id: 'food', transport: 'http', method: 'GET', path: 'food'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'package.json': JSON.stringify({
            scripts: {'build-backend': 'ignored'},
            mndw: {backendBuildScript: 'build-backend'},
          }),
        },
      },
    );

    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-host-out-'));
    const runHook = vi.fn((_script: string, options: {cwd: string}) => {
      mkdirSync(join(options.cwd, 'backend'), {recursive: true});
      writeFileSync(join(options.cwd, 'backend', 'food'), '#!/bin/sh\n', {mode: 0o755});

      return {status: 0};
    });

    try {
      const result = await packPlugin(dir, {outDir, runBackendBuild: runHook});

      expect(runHook).toHaveBeenCalledWith('build-backend', {cwd: dir});
      expect(existsSync(join(result.outDir, 'backend', 'food'))).toBe(true);
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it.each([
    {
      result: {status: null, error: new Error('spawn npm ENOENT'), command: 'npm run build-backend'},
      message: 'Host backend build for host-built-widget could not start "npm run build-backend": spawn npm ENOENT',
    },
    {
      result: {status: 1},
      message: 'Host backend build failed for host-built-widget (script "build-backend", exit 1)',
    },
  ])('reports a failed host backend hook: $message', async ({result, message}) => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'host-built-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/food',
            routes: [{id: 'food', transport: 'http', method: 'GET', path: 'food'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'package.json': JSON.stringify({
            scripts: {'build-backend': 'ignored'},
            mndw: {backendBuildScript: 'build-backend'},
          }),
        },
      },
    );

    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-host-out-'));
    const runHook = vi.fn(() => result);

    try {
      const error = await packPlugin(dir, {outDir, runBackendBuild: runHook}).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CliError);
      expect((error as Error).message).toBe(message);
      expect(readdirSync(outDir)).toEqual([]);
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('skips the host backend hook for an empty script name', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'host-built-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/food',
            routes: [{id: 'food', transport: 'http', method: 'GET', path: 'food'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'package.json': JSON.stringify({mndw: {backendBuildScript: ''}}),
          'backend/food': '#!/bin/sh\n',
        },
      },
    );

    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-host-out-'));
    const runHook = vi.fn(() => ({status: 0}));

    try {
      const result = await packPlugin(dir, {outDir, runBackendBuild: runHook});

      expect(runHook).not.toHaveBeenCalled();
      expect(existsSync(join(result.outDir, 'backend', 'food'))).toBe(true);
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('refuses a host backend hook script missing from scripts', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'host-built-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/food',
            routes: [{id: 'food', transport: 'http', method: 'GET', path: 'food'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'package.json': JSON.stringify({mndw: {backendBuildScript: 'build-backend'}}),
        },
      },
    );

    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-host-out-'));
    const runHook = vi.fn(() => ({status: 0}));

    try {
      const error = await packPlugin(dir, {outDir, runBackendBuild: runHook}).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(CliError);
      expect((error as Error).message).toBe('backend build script is not defined: build-backend');
      expect(runHook).not.toHaveBeenCalled();
      expect(readdirSync(outDir)).toEqual([]);
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('skips the host backend hook but still copies the current backend asset when requested', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'skip-host-built-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/service',
            routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'package.json': JSON.stringify({mndw: {backendBuildScript: 'build-backend'}}),
          'backend/service': '#!/bin/sh\necho service\n',
        },
      },
    );

    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-skip-host-out-'));
    const runHook = vi.fn(() => ({status: 0}));

    try {
      const result = await packPlugin(dir, {outDir, skipBackendBuild: true, runBackendBuild: runHook});

      expect(runHook).not.toHaveBeenCalled();
      expect(existsSync(join(result.outDir, 'backend', 'service'))).toBe(true);
    } finally {
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('skips the host backend hook when a cross target override is supplied', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'cross-built-widget',
          backend: {
            kind: 'exec',
            routes: [{id: 'lookup', transport: 'http', method: 'GET', path: 'lookup', command: 'backend/lookup.sh'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'backend/lookup.sh': '#!/bin/sh\n',
          'package.json': JSON.stringify({
            mndw: {backendBuildScript: 'build-backend', backendAssets: ['backend/dns-util']},
          }),
        },
      },
    );

    const sourceRoot = mkdtempSync(join(tmpdir(), 'mndw-pack-cross-source-'));
    const binary = join(sourceRoot, 'dns-util');

    writeFileSync(binary, 'target binary');

    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-cross-out-'));
    const runHook = vi.fn(() => ({status: 0}));

    try {
      await packPlugin(
        dir,
        {
          outDir,
          runBackendBuild: runHook,
          backendOverride: {
            target: 'aarch64',
            sourceRoot,
            files: [{source: binary, destination: 'backend/dns-util'}],
          },
        },
      );

      expect(runHook).not.toHaveBeenCalled();
      expect(readFileSync(join(outDir, 'backend', 'lookup.sh'), 'utf8')).toContain('#!/bin/sh');
      expect(readFileSync(join(outDir, 'backend', 'dns-util'), 'utf8')).toBe('target binary');
      expect(existsSync(join(outDir, 'THIRD_PARTY_LICENSES'))).toBe(false);
      expect(parsePackedPluginArtifact(JSON.parse(readFileSync(join(outDir, 'mndw-artifact.json'), 'utf8'))))
        .toMatchObject({
          staticBackends: ['backend/lookup.sh'],
          backend: {files: [{path: 'backend/dns-util'}]},
        });
    } finally {
      rmSync(sourceRoot, {recursive: true, force: true});
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('requires every auxiliary backend asset in a cross target override', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          name: 'missing-auxiliary-widget',
          backend: {
            kind: 'exec',
            routes: [{id: 'lookup', transport: 'http', method: 'GET', path: 'lookup', command: 'backend/lookup.sh'}],
          },
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
        files: {
          'backend/lookup.sh': '#!/bin/sh\n',
          'backend/dns-util': 'stale host binary',
          'package.json': JSON.stringify({mndw: {backendAssets: ['backend/dns-util']}}),
        },
      },
    );

    const sourceRoot = mkdtempSync(join(tmpdir(), 'mndw-pack-cross-missing-source-'));
    const outDir = mkdtempSync(join(tmpdir(), 'mndw-pack-cross-missing-out-'));

    try {
      await expect(packPlugin(
        dir,
        {
          outDir,
          backendOverride: {target: 'mipsel', sourceRoot, files: []},
        },
      )).rejects.toThrow(/missing auxiliary destination.*backend\/dns-util/i);
    } finally {
      rmSync(sourceRoot, {recursive: true, force: true});
      rmSync(outDir, {recursive: true, force: true});
    }
  });

  it('fails before writing output when a declared backend command is missing', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({
          backend: {kind: 'exec',
            routes: [{id: 'server', transport: 'http', method: 'GET', path: 'server', command: 'backend/server.sh'}]},
        }),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );

    await expect(packPlugin(dir)).rejects.toBeInstanceOf(CliError);
    expect(existsSync(join(dir, 'dist'))).toBe(false);
  });

  it.each([
    ['equals', (pluginDir: string) => pluginDir],
    ['is inside', (pluginDir: string) => join(pluginDir, 'src', 'output')],
    ['contains', (pluginDir: string) => resolve(pluginDir, '..')],
  ])('rejects an output directory that %s the plugin source', async (_case, outputDir) => {
    scaffold(
      dir,
      {
        manifest: widgetManifest(),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );

    await expect(packPlugin(dir, {outDir: outputDir(dir)})).rejects.toBeInstanceOf(CliError);
    expect(existsSync(join(dir, 'manifest.json'))).toBe(true);
    expect(existsSync(join(dir, 'src', 'index.ts'))).toBe(true);
  });

  it('keeps the existing output when promotion of a staged build fails', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest(),
        index: 'export const createInstance = () => ({unmount() {}});\n',
      },
    );
    await packPlugin(dir);
    writeFileSync(join(dir, 'dist', 'previous-output.txt'), 'preserve me');

    renameFailure.destination = join(dir, 'dist');
    renameFailure.remaining = 1;

    await expect(packPlugin(dir)).rejects.toThrow('simulated promotion failure');
    expect(readFileSync(join(dir, 'dist', 'previous-output.txt'), 'utf8')).toBe('preserve me');
  });

  it.skipIf(skipSlowTests)('strips Angular dev-only metadata from a production bundle', async () => {
    scaffold(
      dir,
      {
        manifest: widgetManifest({name: 'ng-production-widget'}),
        files: {
          'tsconfig.json': JSON.stringify({
            compilerOptions: {
              target: 'ES2022',
              module: 'ESNext',
              moduleResolution: 'bundler',
              experimentalDecorators: true,
              useDefineForClassFields: false,
              outDir: '.ngc-cache',
              rootDir: 'src',
            },
            angularCompilerOptions: {strictInjectionParameters: true},
            include: ['src/**/*.ts'],
          }),
          'src/app.component.ts': 'import {Component} from "@angular/core";\n'
            + '@Component({selector: "x-root", standalone: true, template: "<b>dev metadata</b>"})\n'
            + 'export class AppComponent {}\n',
          'src/index.ts': 'import {createApplication} from "@angular/platform-browser";\n'
            + 'import {AppComponent} from "./app.component";\n'
            + 'export const createInstance = () => { void createApplication; void AppComponent; return {unmount() {}}; };\n',
        },
      },
    );

    const result = await packPlugin(dir);

    expect(result.framework).toBe('angular');

    const js = readFileSync(join(result.outDir, 'index.js'), 'utf8');

    expect(js).not.toContain('ɵsetClassMetadata');
    expect(js).not.toMatch(/\bngDevMode\b/);
  });
});

describe.skipIf(skipSlowTests)('packExamplePlugins', () => {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  const examplesDir = join(repoRoot, 'plugins/examples');
  let outDir: string;
  let names: string[];
  let skipped: string[] = [];

  /** Example directory names with a manifest, in the order `packExamplePlugins` returns them. */
  function exampleNames(): string[] {
    return readdirSync(examplesDir, {withFileTypes: true})
      .filter((entry) => entry.isDirectory())
      .filter((entry) => existsSync(join(examplesDir, entry.name, 'manifest.json')))
      .map((entry) => entry.name)
      .sort();
  }

  /**
   * Examples whose backend build hook needs a toolchain this machine lacks, so they cannot pack here: Nim (with
   * Zig) for a Nim backend, Zig for a C or C++ one.
   */
  function examplesMissingToolchain(): Array<{readonly name: string; readonly reason: string}> {
    const nim = checkNimToolchain();
    const zig = checkZigToolchain();

    return exampleNames().flatMap((name) => {
      const language = readPluginPackage(join(examplesDir, name))?.mndw?.backend?.language;
      const check = language === 'nim' ? nim : language === 'c' || language === 'cpp' ? zig : undefined;

      return check === undefined || check.available ? [] : [{name, reason: check.reason}];
    });
  }

  beforeAll(() => {
    const missing = examplesMissingToolchain();

    skipped = missing.map(({name}) => name);

    for (const {name, reason} of missing) {
      console.info(`skipped ${name}: ${reason}`);
    }
  });

  // Packing every example took up to 58 s on a loaded CI runner, close to the old 60 s limit; wait up to 180 s.
  beforeEach(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'mndw-example-plugins-'));
    names = await packExamplePlugins({
      outDir,
      sourceDir: examplesDir,
      include: (name) => !skipped.includes(name),
    });
  }, 180_000);

  afterEach(() => {
    rmSync(outDir, {recursive: true, force: true});
  });

  function bundle(name: string): string {
    return readFileSync(join(outDir, name, 'index.js'), 'utf8');
  }

  it('builds every example plugin into one output destination', () => {
    expect(names).toEqual(exampleNames().filter((name) => !skipped.includes(name)));
    expect(names).toContain('hello-widget');

    for (const name of names) {
      expect(existsSync(join(outDir, name, 'index.js'))).toBe(true);
      expect(existsSync(join(outDir, name, 'manifest.json'))).toBe(true);
    }
  });

  it('preserves manifests and keeps shared dependencies external', () => {
    for (const name of names) {
      const manifest = JSON.parse(readFileSync(join(outDir, name, 'manifest.json'), 'utf8'));

      expect(() => validateManifest(manifest)).not.toThrow();
    }

    const rxjsBundle = bundle('rci-device-name-widget');

    expect(rxjsBundle).toMatch(/from\s*["']rxjs["']/);
  });
});

describe('packPlugin builtin Svelte output', () => {
  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(join(tmpdir(), 'mndw-builtin-svelte-'));

    await packPlugin(join(repoRoot, 'plugins/builtin/ports-widget'), {outDir});
  });

  afterAll(() => {
    rmSync(outDir, {recursive: true, force: true});
  });

  it('emits CSS, keeps shared externals out of the bundle, and inlines Svelte', () => {
    expect(existsSync(join(outDir, 'index.css'))).toBe(true);

    const svelteBundle = readFileSync(join(outDir, 'index.js'), 'utf8');
    const withoutCoreImports = svelteBundle.replace(/\b(?:import|from)\s*["']@rci-tools\/core["']/g, '');
    const withoutInterfacesImports = svelteBundle.replace(/\b(?:import|from)\s*["']@rci-tools\/interfaces["']/g, '');

    expect(withoutCoreImports).not.toContain('@rci-tools/core');
    expect(withoutCoreImports).not.toContain('collectResponseStatuses');
    expect(withoutInterfacesImports).not.toContain('@rci-tools/interfaces');
    expect(withoutInterfacesImports).not.toContain('PortEntity = class');
    expect(svelteBundle).toMatch(/from\s*["']@mndw\/ui["']/);
    expect(svelteBundle).not.toMatch(/from\s*["']d3["']/);
    expect(svelteBundle).not.toContain('d3-selection');
    expect(svelteBundle).not.toMatch(/from\s*["']svelte["']/);
    expect(svelteBundle).toContain('svelte');
  });
});

describe('packExamplePlugins build pre-pass', () => {
  it('uses development entries when development packing is selected', async () => {
    const src = mkdtempSync(join(tmpdir(), 'mndw-dev-examples-'));
    const plugin = join(src, 'dev-entry-widget');

    mkdirSync(plugin, {recursive: true});

    scaffold(
      plugin,
      {
        manifest: widgetManifest({name: 'dev-entry-widget'}),
        index: 'export const createInstance = () => ({unmount() {}, source: "DEV_ONLY_ENTRY"});\n',
        files: {
          'package.json': JSON.stringify({mndw: {productionEntry: 'src/index.prod.ts'}}),
          'src/index.prod.ts': 'export const createInstance = () => ({unmount() {}, source: "PRODUCTION_ENTRY"});\n',
        },
      },
    );

    const outDir = join(src, 'dist');

    await packExamplePlugins({sourceDir: src, outDir, development: true});

    const bundle = readFileSync(join(outDir, 'dev-entry-widget', 'index.js'), 'utf8');

    expect(bundle).toContain('DEV_ONLY_ENTRY');
    expect(bundle).not.toContain('PRODUCTION_ENTRY');

    rmSync(src, {recursive: true, force: true});
  });

  it('runs each example plugin build script before packing', async () => {
    const src = mkdtempSync(join(tmpdir(), 'mndw-examples-'));
    const plugin = join(src, 'built-widget');

    mkdirSync(join(plugin, 'src'), {recursive: true});
    writeFileSync(join(plugin, 'src', 'index.ts'), 'export function createInstance(){return {unmount(){}}}');
    writeFileSync(
      join(plugin, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        name: 'built-widget',
        version: '0.1.0',
        type: 'widget',
        label: 'Built',
        entry: 'index.js',
        size: {w: 2, h: 2},
        backend: {
          kind: 'service',
          protocolVersion: 1,
          command: 'backend/marker.bin',
          routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status'}],
        },
      }),
    );
    writeFileSync(
      join(plugin, 'package.json'),
      JSON.stringify({
        name: '@mndw/example-built-widget',
        version: '0.1.0',
        private: true,
        scripts: {
          build:
            'node -e "require(\'fs\').mkdirSync(\'backend\',{recursive:true});require(\'fs\').writeFileSync(\'backend/marker.bin\',process.env.npm_config_user_agent.split(\'/\')[0])"',
        },
        mndw: {backendBuildScript: 'build'},
      }),
    );

    const outDir = join(src, 'dist');

    vi.stubEnv('npm_config_user_agent', '');

    try {
      const names = await packExamplePlugins({outDir, sourceDir: src});

      expect(names).toEqual(['built-widget']);
      expect(readFileSync(join(outDir, 'built-widget', 'backend', 'marker.bin'), 'utf8')).toBe('npm');
    } finally {
      vi.unstubAllEnvs();
      rmSync(src, {recursive: true, force: true});
    }
  });
});
