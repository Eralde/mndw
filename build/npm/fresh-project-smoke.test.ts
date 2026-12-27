import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {describe, expect, it} from 'vitest';
import {
  angularBundleProblem,
  assertBackendBinary,
  backendSmokeOutputDir,
  buildPackageManagerManifest,
  commandVersionArguments,
  fetchUiSvelteImportGraph,
  localeCatalogPaths,
  nativeBackendSmokeEnabled,
  packageManagerArgs,
  packageManagerExecCommand,
  pnpmWorkspaceYaml,
  yarnBerryConfig,
  yarnBerryNeedsLockBoundary,
} from './fresh-project-smoke.js';

describe('angularBundleProblem', () => {
  it('accepts a bundle whose library directives are compiled and rejects the other two cases', () => {
    expect(angularBundleProblem('static{this.\\u0275dir=i0.\\u0275\\u0275defineDirective({})}')).toBeUndefined();
    expect(angularBundleProblem('i0.\\u0275\\u0275ngDeclareDirective({}); i0.ɵɵdefineDirective({})')).toContain(
      'ngDeclare',
    );
    expect(angularBundleProblem('export const plain = 1;')).toContain('no compiled directive');
  });
});

describe('buildPackageManagerManifest', () => {
  const tarballs = {
    '@mndw/cli': '/tmp/mndw-cli.tgz',
    '@mndw/sdk': '/tmp/mndw-sdk.tgz',
    '@mndw/ui-svelte': '/tmp/mndw-ui-svelte.tgz',
  };

  it('uses file dependencies and npm overrides for the requested direct packages', () => {
    const manifest = buildPackageManagerManifest('npm', tarballs, ['@mndw/cli']);

    expect(manifest.dependencies).toEqual({'@mndw/cli': 'file:/tmp/mndw-cli.tgz'});
    expect(manifest.overrides).toEqual({
      '@mndw/cli': 'file:/tmp/mndw-cli.tgz',
      '@mndw/sdk': 'file:/tmp/mndw-sdk.tgz',
      '@mndw/ui-svelte': 'file:/tmp/mndw-ui-svelte.tgz',
    });
  });

  it('writes package-manager-specific dependency overrides', () => {
    const pnpm10 = buildPackageManagerManifest('pnpm', tarballs, ['@mndw/cli'], '10.12.1');
    const pnpm12 = buildPackageManagerManifest('pnpm', tarballs, ['@mndw/cli'], '12.23.0');
    const yarn = buildPackageManagerManifest('yarn', tarballs, ['@mndw/cli']);

    expect(pnpm10.pnpm).toEqual({overrides: expect.objectContaining({'@mndw/sdk': 'file:/tmp/mndw-sdk.tgz'})});
    expect(pnpm12).not.toHaveProperty('pnpm');
    expect(yarn.resolutions).toEqual(expect.objectContaining({'@mndw/ui-svelte': 'file:/tmp/mndw-ui-svelte.tgz'}));
  });
});

describe('pnpmWorkspaceYaml', () => {
  it('makes a one-project workspace that overrides local packages with tarballs and approves needed builds', () => {
    expect(pnpmWorkspaceYaml({'@mndw/cli': '/tmp/mndw-cli.tgz', '@mndw/sdk': '/tmp/mndw-sdk.tgz'})).toBe(
      [
        'packages:',
        '  - "."',
        'overrides:',
        '  "@mndw/cli": "file:/tmp/mndw-cli.tgz"',
        '  "@mndw/sdk": "file:/tmp/mndw-sdk.tgz"',
        'allowBuilds:',
        '  "@parcel/watcher": true',
        '  "esbuild": true',
        '',
      ].join('\n'),
    );
  });
});

describe('commandVersionArguments', () => {
  it('uses version subcommands for Go and Zig and --version for package managers', () => {
    expect(commandVersionArguments('go')).toEqual(['version']);
    expect(commandVersionArguments('zig')).toEqual(['version']);
    expect(commandVersionArguments('npm')).toEqual(['--version']);
  });
});

describe('nativeBackendSmokeEnabled', () => {
  it('requires the explicit opt-in value', () => {
    expect(nativeBackendSmokeEnabled({})).toBe(false);
    expect(nativeBackendSmokeEnabled({MNDW_SMOKE_NATIVE: 'true'})).toBe(false);
    expect(nativeBackendSmokeEnabled({MNDW_SMOKE_NATIVE: '1'})).toBe(true);
  });
});

describe('packageManagerArgs', () => {
  it('omits deprecated non-interactive option for Yarn Berry but keeps it for Classic', () => {
    expect(packageManagerArgs('yarn', '4.9.2')).toEqual(['install']);
    expect(packageManagerArgs('yarn', '1.22.22')).toEqual(['install', '--non-interactive']);
    expect(packageManagerArgs('npm')).toEqual(['install', '--no-audit', '--no-fund']);
  });
});

describe('packageManagerExecCommand', () => {
  it('runs the project Vitest through the selected package manager', () => {
    expect(packageManagerExecCommand('pnpm', 'vitest', ['run'])).toEqual({
      command: 'pnpm',
      args: ['exec', 'vitest', 'run'],
    });
    expect(packageManagerExecCommand('npm', 'vitest', ['run'])).toEqual({
      command: 'npm',
      args: ['exec', '--', 'vitest', 'run'],
    });
    expect(packageManagerExecCommand('yarn', 'vitest', ['run'])).toEqual({
      command: 'yarn',
      args: ['run', 'vitest', 'run'],
    });
  });
});

describe('Go backend smoke paths', () => {
  it('keeps build output beside the demo, outside demo/dist', () => {
    expect(backendSmokeOutputDir('/tmp/mndw-smoke', 'aarch64')).toBe('/tmp/mndw-smoke/backend-aarch64');
  });

  it('requires the expected backend binary to exist as a file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mndw-backend-smoke-test-'));
    const binary = join(root, 'demo-go');

    try {
      await writeFile(binary, 'backend');
      await expect(assertBackendBinary(binary)).resolves.toBeUndefined();
      await expect(assertBackendBinary(join(root, 'missing'))).rejects.toThrow('backend binary is missing');
    } finally {
      await rm(root, {recursive: true, force: true});
    }
  });
});

describe('yarnBerryConfig', () => {
  it('enables node-modules for Berry and leaves Classic unchanged', () => {
    expect(yarnBerryConfig('4.9.2')).toBe('nodeLinker: node-modules\n');
    expect(yarnBerryConfig('1.22.22')).toBe('');
    expect(yarnBerryNeedsLockBoundary('4.9.2')).toBe(true);
    expect(yarnBerryNeedsLockBoundary('1.22.22')).toBe(false);
  });
});

describe('localeCatalogPaths', () => {
  it('returns declared locale catalogs and skips manifests without locales', () => {
    expect(localeCatalogPaths({i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}}}))
      .toEqual(['i18n/en.json', 'i18n/ru.json']);
    expect(localeCatalogPaths({name: 'demo'})).toEqual([]);
  });
});

describe('fetchUiSvelteImportGraph probe errors', () => {
  it('names the probe when it does not import the installed wrapper', async () => {
    await expect(fetchUiSvelteImportGraph(
      'http://127.0.0.1:5173/src/ui-svelte-probe.ts',
      'export const probe = true;',
      () => Promise.resolve({status: 200, text: () => Promise.resolve('')}),
    )).rejects.toThrow('Transformed /src/ui-svelte-probe.ts did not import an installed @mndw/ui-svelte module');
  });
});

describe('fetchUiSvelteImportGraph', () => {
  it('follows the optimized Vite dependency entry to its actual chunk', async () => {
    const origin = 'http://127.0.0.1:5173';
    const probeUrl = `${origin}/src/ui-svelte-probe.ts`;
    const modules = new Map([
      [`${origin}/node_modules/.vite/deps/@mndw_ui-svelte.js?v=1`, 'export {MndwCell} from "./chunk-ABC.js?v=1";'],
      [`${origin}/node_modules/.vite/deps/chunk-ABC.js?v=1`, 'export const MndwCell = () => "compiled";'],
    ]);
    const requested: string[] = [];

    const graph = await fetchUiSvelteImportGraph(
      probeUrl,
      'import {MndwCell} from "/node_modules/.vite/deps/@mndw_ui-svelte.js?v=1"; export {MndwCell};',
      (url) => {
        requested.push(url);

        const body = modules.get(url);

        return Promise.resolve({status: body === undefined ? 404 : 200, text: () => Promise.resolve(body ?? '')});
      },
    );

    expect(requested).toEqual([...modules.keys()]);
    expect(graph.map((module) => module.url)).toEqual([...modules.keys()]);
    expect(graph.map((module) => module.body).join('\n')).not.toContain('$state(');
  });

  it('rejects a failed request to the imported wrapper module', async () => {
    await expect(fetchUiSvelteImportGraph(
      'http://127.0.0.1:5173/src/ui-svelte-probe.ts',
      'import {MndwCell} from "/node_modules/.vite/deps/@mndw_ui-svelte.js?v=1";',
      () => Promise.resolve({status: 504, text: () => Promise.resolve('Outdated Optimize Dep')}),
    )).rejects.toThrow('504');
  });

  it('ignores the Svelte runtime warning string for compiled state proxies', async () => {
    const origin = 'http://127.0.0.1:5173';
    const entryUrl = `${origin}/node_modules/.vite/deps/@mndw_ui-svelte.js?v=1`;
    const chunkUrl = `${origin}/node_modules/.vite/deps/chunk-ABC.js?v=1`;
    const modules = new Map([
      [entryUrl, 'export {svelteCell} from "./chunk-ABC.js?v=1";'],
      [chunkUrl, 'export const warning = "Reactive `$state(...)` proxies have different identities";'],
    ]);

    await expect(fetchUiSvelteImportGraph(
      `${origin}/src/ui-svelte-probe.ts`,
      'import {svelteCell} from "/node_modules/.vite/deps/@mndw_ui-svelte.js?v=1";',
      (url) => {
        const body = modules.get(url);

        return Promise.resolve({status: body === undefined ? 404 : 200, text: () => Promise.resolve(body ?? '')});
      },
    )).resolves.toHaveLength(2);
  });

  it.each(['$state', '$derived', '$effect', '$props'])('rejects an executable uncompiled `%s` call', async (rune) => {
    await expect(fetchUiSvelteImportGraph(
      'http://127.0.0.1:5173/src/ui-svelte-probe.ts',
      'import {svelteCell} from "/node_modules/.vite/deps/@mndw_ui-svelte.js?v=1";',
      (url) => {
        const body = url.includes('@mndw_ui-svelte')
          ? 'export {svelteCell} from "./chunk-ABC.js?v=1";'
          : `export const svelteCell = () => ${rune}({row: 1});`;

        return Promise.resolve({status: 200, text: () => Promise.resolve(body)});
      },
    )).rejects.toThrow(
      'The installed @mndw/ui-svelte module reached from /src/ui-svelte-probe.ts still contains an uncompiled Svelte rune',
    );
  });
});
