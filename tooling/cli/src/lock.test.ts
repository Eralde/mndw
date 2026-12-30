import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {describe, expect, it} from 'vitest';

import type {PluginManifestOutput} from '@mndw/sdk-internal';
import {sharedDependencyVersions} from '@mndw/sdk-internal/shared-dependencies';

import {CliError} from './errors.js';
import {
  buildLock,
  findBundledSharedDependencies,
  findExternalSharedDependencies,
  parseLock,
  resolveSdkVersion,
  serializeLock,
} from './lock.js';

function widgetManifest(): PluginManifestOutput {
  return {
    manifestVersion: 1,
    name: 'sample-widget',
    version: '1.2.3',
    type: 'widget',
    label: 'Sample',
    entry: 'index.js',
    size: {w: 3, h: 2},
  } as PluginManifestOutput;
}

describe('resolveSdkVersion', () => {
  it('reads the resolved @mndw/sdk package version, not a plugin dependency range', () => {
    const require = createRequire(import.meta.url);
    let dir = dirname(require.resolve('@mndw/sdk'));
    let sdkPkg: {name?: string; version?: string} | undefined;

    while (sdkPkg === undefined) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {name?: string; version?: string};

        if (parsed.name === '@mndw/sdk') {
          sdkPkg = parsed;
        }
      } catch {
        // keep walking up
      }

      const parent = dirname(dir);

      if (parent === dir) {
        break;
      }

      dir = parent;
    }

    expect(sdkPkg).toBeDefined();
    expect(resolveSdkVersion()).toBe(sdkPkg?.version);
    expect(resolveSdkVersion()).not.toMatch(/^(workspace:|\^|~)/);
  });
});

describe('buildLock', () => {
  it('stamps the shared deps it is given, sorted, with the host-provided versions', () => {
    const lock = buildLock(widgetManifest(), 'vanilla', ['rxjs', '@rci-tools/core', 'd3']);
    const sharedVersions = sharedDependencyVersions();

    expect(lock.lockVersion).toBe(1);
    expect(lock.plugin).toEqual({name: 'sample-widget', version: '1.2.3'});
    expect(lock.framework).toBe('vanilla');
    expect(lock.sdkVersion).toBe(resolveSdkVersion());
    expect(Object.keys(lock.sharedDependencies)).toEqual(['@rci-tools/core', 'd3', 'rxjs']);
    expect(lock.sharedDependencies.rxjs).toBe(sharedVersions.rxjs);
    expect(lock.sharedDependencies['@rci-tools/core']).toBe(sharedVersions['@rci-tools/core']);
    expect(lock.sharedDependencies.d3).toBe(sharedVersions.d3);
  });

  it('uses the plugin-local SDK version when building the lock', () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-lock-plugin-sdk-'));
    const sdkDir = join(pluginDir, 'node_modules', '@mndw', 'sdk');

    try {
      mkdirSync(sdkDir, {recursive: true});
      writeFileSync(join(sdkDir, 'package.json'), JSON.stringify({name: '@mndw/sdk', version: '1.2.0'}));

      expect(buildLock(widgetManifest(), 'vanilla', [], pluginDir).sdkVersion).toBe('1.2.0');
    } finally {
      rmSync(pluginDir, {recursive: true, force: true});
    }
  });

  it('falls back to the CLI SDK version when the plugin has no SDK installation', () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-lock-no-plugin-sdk-'));

    try {
      expect(buildLock(widgetManifest(), 'vanilla', [], pluginDir).sdkVersion).toBe(resolveSdkVersion());
    } finally {
      rmSync(pluginDir, {recursive: true, force: true});
    }
  });
});

describe('serializeLock', () => {
  it('is deterministic, indented, and newline-terminated', () => {
    const lock = buildLock(widgetManifest(), 'vanilla', ['rxjs']);
    const text = serializeLock(lock);

    expect(text.endsWith('\n')).toBe(true);
    expect(text).toBe(serializeLock(lock));
    expect(text).toContain('"lockVersion": 1');
    expect(parseLock(text)).toEqual(lock);
  });
});

describe('parseLock', () => {
  it('rejects malformed JSON with a deterministic reader error', () => {
    expect(() => parseLock('{not json')).toThrow(CliError);
  });

  it('rejects a repeated lock member with its path', () => {
    expect(() => parseLock('{"lockVersion":1,"plugin":{"name":"first","name":"second"}}'))
      .toThrow('mndw.lock.json: "name" is written twice at plugin');
  });

  it('rejects an unknown lock version', () => {
    expect(() => parseLock(JSON.stringify({lockVersion: 2}))).toThrow(CliError);
  });
});

describe('findBundledSharedDependencies', () => {
  const specifiers = ['@rci-tools/core', '@rci-tools/interfaces', 'rxjs', 'rxjs/operators', 'hash-wasm'];
  const sharedVersions = sharedDependencyVersions();

  it('flags a shared dependency present as a bundled input', () => {
    const metafile = {
      inputs: {
        'src/index.ts': {},
        [`node_modules/.pnpm/rxjs@${sharedVersions.rxjs}/node_modules/rxjs/internal/index.js`]: {},
      },
    };

    expect(findBundledSharedDependencies(metafile, specifiers)).toEqual(['rxjs']);
  });

  it('maps a scoped subpath specifier back to its package', () => {
    const metafile = {
      inputs: {'node_modules/@rci-tools/core/dist/index.js': {}},
    };

    expect(findBundledSharedDependencies(metafile, specifiers)).toEqual(['@rci-tools/core']);
  });

  it('reports an inlined @rci-tools/interfaces package', () => {
    const metafile = {
      inputs: {'node_modules/@rci-tools/interfaces/dist/index.js': {}},
    };

    expect(findBundledSharedDependencies(metafile, specifiers)).toEqual(['@rci-tools/interfaces']);
  });

  it('passes an output that only bundles plugin source', () => {
    const metafile = {inputs: {'src/index.ts': {}, 'src/App.svelte': {}}};

    expect(findBundledSharedDependencies(metafile, specifiers)).toEqual([]);
  });
});

describe('findExternalSharedDependencies', () => {
  const specifiers = [
    '@angular/core',
    '@angular/core/rxjs-interop',
    'd3',
    'rxjs',
    'rxjs/operators',
  ];

  it('reads external imports from every output, keeps subpath keys, and ignores local imports', () => {
    const metafile = {
      outputs: {
        'index.js': {
          imports: [
            {path: 'rxjs', kind: 'import-statement', external: true},
            {path: './chunk.js', kind: 'import-statement'},
          ],
        },
        'chunk.js': {
          imports: [
            {path: 'rxjs/operators', kind: 'dynamic-import', external: true},
            {path: '@angular/core/rxjs-interop', kind: 'dynamic-import', external: true},
            {path: 'https://cdn.example.com/x.js', kind: 'import-statement', external: true},
            {path: 'd3', kind: 'import-statement'},
          ],
        },
      },
    };

    expect(findExternalSharedDependencies(metafile, specifiers)).toEqual([
      '@angular/core/rxjs-interop',
      'rxjs',
      'rxjs/operators',
    ]);
  });

  it('reads output imports, not source inputs whose import esbuild dropped', () => {
    const metafile = {
      inputs: {'src/index.ts': {imports: [{path: 'd3', kind: 'import-statement'}]}},
      outputs: {'index.js': {imports: []}},
    };

    expect(findExternalSharedDependencies(metafile, specifiers)).toEqual([]);
  });
});
