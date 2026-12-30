import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';

import {ManifestValidationError} from '@mndw/sdk-internal';
import {afterEach, describe, expect, test} from 'vitest';

import {readManifest, unknownManifestKeys} from './manifest.js';
import {resolvePluginDir} from './paths.js';

const temporaryDirectories: string[] = [];

function createPluginDirectory(manifest?: string): string {
  const pluginDir = mkdtempSync(resolve(tmpdir(), 'mndw-cli-'));

  temporaryDirectories.push(pluginDir);

  if (manifest !== undefined) {
    writeFileSync(resolve(pluginDir, 'manifest.json'), manifest);
  }

  return pluginDir;
}

const VALID_MANIFEST = JSON.stringify({
  manifestVersion: 1,
  name: 'source-entry-plugin',
  version: '0.1.0',
  type: 'page',
  label: 'Source Entry Plugin',
  route: '/source-entry',
  entry: 'index.js',
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe('readManifest', () => {
  test('resolves relative plugin directories from process working directory', () => {
    const initCwd = process.env.INIT_CWD;

    process.env.INIT_CWD = resolve(import.meta.dirname, '../../..');

    try {
      expect(resolvePluginDir('plugins/examples/sample-page')).toBe(
        resolve(process.cwd(), 'plugins/examples/sample-page'),
      );
    } finally {
      if (initCwd !== undefined) {
        process.env.INIT_CWD = initCwd;
      } else {
        delete process.env.INIT_CWD;
      }
    }
  });

  test('reports resolved plugin directory when manifest is missing', () => {
    const pluginDir = createPluginDirectory();

    expect(() => readManifest(pluginDir)).toThrow(resolve(pluginDir));
  });

  test('reports parse context for malformed JSON', () => {
    const pluginDir = createPluginDirectory('{');

    expect(() => readManifest(pluginDir)).toThrow(/Failed to parse manifest.*manifest\.json/);
  });

  test('surfaces SDK validation error for invalid manifest', () => {
    const pluginDir = createPluginDirectory(JSON.stringify({manifestVersion: 1, name: 'broken'}));

    expect(() => readManifest(pluginDir)).toThrow(ManifestValidationError);
  });

  test('reports source entry path when a valid manifest has no src/index.ts', () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    expect(() => readManifest(pluginDir)).toThrow(resolve(pluginDir, 'src/index.ts'));
  });

  test('validates configured productionEntry after validating src/index.ts', () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(
      resolve(pluginDir, 'package.json'),
      JSON.stringify({mndw: {productionEntry: 'src/index.prod.ts'}}),
    );

    expect(() => readManifest(pluginDir)).toThrow(/Missing production entry/);
  });

  test('returns manifest when valid plugin has a regular src/index.ts', () => {
    const pluginDir = createPluginDirectory(VALID_MANIFEST);

    mkdirSync(resolve(pluginDir, 'src'));
    writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');

    expect(readManifest(pluginDir)).toEqual({
      manifest: expect.objectContaining({name: 'source-entry-plugin'}),
      path: resolve(pluginDir, 'manifest.json'),
      warnings: [],
    });
  });

  test('returns validated fixture manifest and absolute manifest path', () => {
    const pluginDir = resolve(import.meta.dirname, '../../../plugins/builtin/clock-widget');

    expect(readManifest(pluginDir)).toEqual({
      manifest: expect.objectContaining({name: 'clock-widget'}),
      path: resolve(pluginDir, 'manifest.json'),
      warnings: [],
    });
  });
});

describe('manifest JSON member names', () => {
  test('names a repeated key and its object path', () => {
    const pluginDir = createPluginDirectory('{"backend":{"kind":"service","kind":"exec"}}');

    expect(() => readManifest(pluginDir)).toThrow(/manifest\.json: "kind" is written twice at backend/);
  });

  test.each(['Access', 'acceſs'])('rejects route field %s when its case differs from the device contract', (field) => {
    const manifest = {
      ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
      backend: {
        kind: 'service',
        protocolVersion: 1,
        command: 'backend/server',
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state', [field]: 'public'}],
      },
    };
    const pluginDir = createPluginDirectory(JSON.stringify(manifest));

    expect(() => readManifest(pluginDir)).toThrow(`backend.routes.0.${field}: uses the wrong case`);
  });
});

function hostManifest(
  hostServices: Record<string, number>,
  capabilities: string[] = [],
  runtime: 'embedded-lua' | 'native-guest' = 'embedded-lua',
): string {
  return JSON.stringify({
    ...JSON.parse(VALID_MANIFEST) as Record<string, unknown>,
    capabilities,
    backend: {
      kind: 'service',
      protocolVersion: 1,
      runtime,
      hostServices,
      command: 'backend/main.lua',
      routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
    },
  });
}

function warningsFor(manifest: string): string[] {
  const pluginDir = createPluginDirectory(manifest);

  mkdirSync(resolve(pluginDir, 'src'));
  writeFileSync(resolve(pluginDir, 'src/index.ts'), 'export {}');

  return readManifest(pluginDir).warnings;
}

describe('host warnings', () => {
  test('accepts the services and versions of the table without a warning', () => {
    expect(warningsFor(hostManifest({process: 1, rci: 1, storage: 1}))).toEqual([]);
  });

  test('accepts events for sending notices, with no events: grant, without a warning', () => {
    expect(warningsFor(hostManifest({events: 1}))).toEqual([]);
  });

  test('warns about a service the table lacks, without failing', () => {
    expect(warningsFor(hostManifest({dns: 1}))).toEqual([
      'backend.hostServices names "dns", a service this mndw version does not know',
    ]);
  });

  test('warns about a version above the table', () => {
    expect(warningsFor(hostManifest({process: 2}))).toEqual([
      'backend.hostServices asks for "process" version 2; this mndw version knows version 1',
    ]);
  });

  test('warns about a core version above the table', () => {
    expect(warningsFor(hostManifest({core: 99}))).toEqual([
      'backend.hostServices asks for "core" version 99; this mndw version knows version 1',
    ]);
  });

  test('accepts native-guest services and the implied core version from the Nim SDK table', () => {
    expect(warningsFor(hostManifest({process: 1, rci: 1, storage: 1}, [], 'native-guest'))).toEqual([]);
  });

  test('warns when native-guest requests a service version outside the Nim SDK table', () => {
    expect(warningsFor(hostManifest({process: 2}, [], 'native-guest'))).toContain(
      'backend.hostServices asks for "process" version 2; the Nim SDK service table has version 1',
    );
  });

  test('warns when native-guest declares a service absent from the Nim SDK table', () => {
    expect(warningsFor(hostManifest({dns: 1}, [], 'native-guest'))).toContain(
      'backend.hostServices names "dns", a service the Nim SDK service table does not include',
    );
  });

  test('does not read an inherited property as a service', () => {
    expect(warningsFor(hostManifest({constructor: 1}))).toEqual([
      'backend.hostServices names "constructor", a service this mndw version does not know',
    ]);
  });

  test.each([
    ['exec:sh', ['capability "exec:sh" lets the plugin run any program through "sh"']],
    ['exec:traceroute,start-stop-daemon', [
      'capability "exec:traceroute,start-stop-daemon" lets the plugin run any program through "start-stop-daemon"',
    ]],
    ['exec:traceroute', []],
    ['exec:*', ['capability "exec:*" lets the plugin run any program']],
    ['exec:*,./run.sh', ['capability "exec:*,./run.sh" lets the plugin run any program']],
    ['exec:./sh', []],
  ])('launcher warnings for %s', (capability, expected) => {
    expect(warningsFor(hostManifest({process: 1}, [capability]))).toEqual(expected);
  });
});

describe('unknownManifestKeys', () => {
  test('warns once per unknown top-level key', () => {
    expect(unknownManifestKeys({permision: []})).toEqual([
      'unknown manifest key "permision" is ignored',
    ]);
  });

  test('does not warn about $schema', () => {
    expect(unknownManifestKeys({$schema: 'https://example.test/manifest.schema.json'})).toEqual([]);
  });

  test('does not warn for every key of valid widget and page manifests', () => {
    for (const filename of ['widget-minimal.json', 'page-minimal.json']) {
      const fixturePath = resolve(import.meta.dirname, `../../../contracts/manifest/fixtures/valid/${filename}`);
      const manifest = JSON.parse(readFileSync(fixturePath, 'utf8')) as Record<string, unknown>;

      expect(unknownManifestKeys(manifest)).toEqual([]);
    }
  });
});
