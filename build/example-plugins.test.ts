import {mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {describe, expect, it, vi} from 'vitest';
import {checkNimToolchain} from '../tooling/cli/src/nim-backend-build.js';
import {checkZigToolchain} from '../tooling/cli/src/zig-toolchain.js';
import {
  EXAMPLE_TARGETS,
  buildExamplePlugins,
  discoverExamplePlugins,
  expectedExampleArchiveNames,
  requiredToolchainsFromArgs,
} from './example-plugins.js';
import {type ProductTarget} from './targets.js';

// The full suites run in .github/workflows/ci-weekly.yml.
const skipSlowTests = process.env.MNDW_SKIP_SLOW_TESTS === '1';

const withNimExamples = (root: string): void => {
  const examples = join(root, 'plugins', 'examples');
  const nim = join(examples, 'nim-demo');
  const plain = join(examples, 'plain-demo');

  mkdirSync(join(nim, 'backend'), {recursive: true});
  mkdirSync(join(nim, 'src'), {recursive: true});
  mkdirSync(join(plain, 'src'), {recursive: true});
  writeFileSync(join(nim, 'src', 'index.ts'), 'export default {};\n');
  writeFileSync(join(plain, 'src', 'index.ts'), 'export default {};\n');
  writeFileSync(join(nim, 'backend', 'main.nim'), 'discard\n');
  writeFileSync(
    join(nim, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      name: 'nim-demo',
      version: '0.1.0',
      type: 'widget',
      label: 'Nim demo',
      description: 'A Nim example used by build tests.',
      entry: 'index.js',
      capabilities: [],
      size: {w: 1, h: 1},
      backend: {
        kind: 'service',
        protocolVersion: 1,
        runtime: 'native-guest',
        hostServices: {process: 1},
        command: 'backend/main',
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
      },
    }),
  );
  writeFileSync(
    join(nim, 'package.json'),
    JSON.stringify({
      scripts: {'build-backend': 'true'},
      mndw: {
        backendBuildScript: 'build-backend',
        backend: {language: 'nim', binaryName: 'main', entryPackage: 'backend/main.nim'},
      },
    }),
  );
  writeFileSync(
    join(plain, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      name: 'plain-demo',
      version: '0.1.0',
      type: 'widget',
      label: 'Plain demo',
      description: 'A plain example used by build tests.',
      entry: 'index.js',
      capabilities: [],
      size: {w: 1, h: 1},
    }),
  );
};

const withNativeExamples = (root: string): void => {
  const examples = join(root, 'plugins', 'examples');

  for (const language of ['c', 'cpp'] as const) {
    const name = `${language}-demo`;
    const directory = join(examples, name);

    mkdirSync(join(directory, 'backend', 'src'), {recursive: true});
    mkdirSync(join(directory, 'src'), {recursive: true});
    writeFileSync(join(directory, 'src', 'index.ts'), 'export default {};\n');
    writeFileSync(
      join(directory, 'backend', 'src', language === 'c' ? 'main.c' : 'main.cpp'),
      'int main(void) { return 0; }\n',
    );
    writeFileSync(
      join(directory, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        name,
        version: '0.1.0',
        type: 'widget',
        label: `${language} demo`,
        description: 'A native example used by build tests.',
        entry: 'index.js',
        capabilities: [],
        size: {w: 1, h: 1},
        backend: {
          kind: 'service',
          protocolVersion: 1,
          runtime: 'native-guest',
          hostServices: {process: 1},
          command: 'backend/main',
          routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state'}],
        },
      }),
    );
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({
        scripts: {'build-backend': 'true'},
        mndw: {
          backendBuildScript: 'build-backend',
          backend: {language, binaryName: 'main', entryPackage: 'backend/src'},
        },
      }),
    );
  }

  const plain = join(examples, 'plain-demo');

  mkdirSync(join(plain, 'src'), {recursive: true});
  writeFileSync(join(plain, 'src', 'index.ts'), 'export default {};\n');
  writeFileSync(
    join(plain, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      name: 'plain-demo',
      version: '0.1.0',
      type: 'widget',
      label: 'Plain demo',
      description: 'A plain example used by build tests.',
      entry: 'index.js',
      capabilities: [],
      size: {w: 1, h: 1},
    }),
  );
};

const injectedNimBuild = vi.fn(
  (options: {pluginDir: string; plugin: string; target: ProductTarget; outDir: string}) => {
    mkdirSync(options.outDir, {recursive: true});
    writeFileSync(join(options.outDir, 'mndw-backend'), Buffer.from('fake backend binary'));

    return {
      plugin: options.plugin,
      target: options.target,
      binaries: [{source: 'mndw-backend', destination: 'backend/main'}],
    };
  },
);

describe('example plugin distribution', () => {
  it('discovers every direct example directory with a manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-discovery-test-'));
    const sourceRoot = join(root, 'plugins', 'examples');

    mkdirSync(join(sourceRoot, 'zeta-plugin'), {recursive: true});
    mkdirSync(join(sourceRoot, 'alpha-plugin'), {recursive: true});
    mkdirSync(join(sourceRoot, 'not-a-plugin'), {recursive: true});
    writeFileSync(
      join(sourceRoot, 'zeta-plugin', 'manifest.json'),
      JSON.stringify({name: 'zeta-plugin'}),
    );
    writeFileSync(
      join(sourceRoot, 'alpha-plugin', 'manifest.json'),
      JSON.stringify({name: 'alpha-plugin'}),
    );

    try {
      expect(discoverExamplePlugins(sourceRoot).map((plugin) => plugin.name)).toEqual([
        'alpha-plugin',
        'zeta-plugin',
      ]);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('defines archives for known examples and every backend target', () => {
    expect(EXAMPLE_TARGETS).toEqual(['aarch64', 'mips', 'mipsel']);

    const names = expectedExampleArchiveNames();

    expect(names).toContain('device-traffic-widget.zip');
    expect(names).toContain('hello-widget.zip');
    expect(names).toContain('rci-device-name-widget.zip');

    for (const target of EXAMPLE_TARGETS) {
      expect(names).toContain(`smart-page-${target}.zip`);
      expect(names).toContain(`ping-widget-${target}.zip`);
      expect(names).toContain(`iperf-widget-${target}.zip`);
      expect(names).toContain(`traceroute-widget-${target}.zip`);
    }

    expect(names).not.toContain('traceroute-widget-cpp-aarch64.zip');
  });
});

describe('Nim example distribution', () => {
  it('reads required toolchains from the example-builder CLI arguments', () => {
    expect(requiredToolchainsFromArgs(['--require-nim'])).toEqual({requireNim: true, requireZig: false});
    expect(requiredToolchainsFromArgs(['--require-zig'])).toEqual({requireNim: false, requireZig: true});
    expect(requiredToolchainsFromArgs(['--require-nim', '--require-zig'])).toEqual({
      requireNim: true,
      requireZig: true,
    });
    expect(requiredToolchainsFromArgs([])).toEqual({requireNim: false, requireZig: false});
    expect(() => requiredToolchainsFromArgs(['--unknown'])).toThrow('unknown argument: --unknown');
  });

  it('accepts pnpm’s argument separator before required toolchain flags', () => {
    expect(requiredToolchainsFromArgs(['--', '--require-zig'])).toEqual({requireNim: false, requireZig: true});
  });
});

describe('C and C++ example distribution', () => {
  it('builds C and C++ archives for every product target when Zig is available', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-cc-found-'));
    const outputRoot = join(root, 'out');

    withNativeExamples(root);
    injectedNimBuild.mockClear();

    try {
      const names = await buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkZigToolchain: () => ({available: true, zig: '0.17.1'}),
        buildBackend: injectedNimBuild,
      });

      for (const language of ['c', 'cpp']) {
        for (const target of EXAMPLE_TARGETS) {
          expect(names).toContain(`${language}-demo-${target}.zip`);
          expect(readdirSync(outputRoot)).toContain(`${language}-demo-${target}.zip`);
        }
      }

      expect(injectedNimBuild).toHaveBeenCalledTimes(EXAMPLE_TARGETS.length * 2);
      expect(expectedExampleArchiveNames(join(root, 'plugins', 'examples'), undefined, {
        available: true,
        zig: '0.17.1',
      })).toContain('cpp-demo-mips.zip');
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('C and C++ examples without Zig', () => {
  it('skips C and C++ when Zig is unavailable while building plain examples', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-cc-missing-'));
    const outputRoot = join(root, 'out');
    const reason = 'Zig 0.17.1 is required (found missing)';
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    withNativeExamples(root);
    injectedNimBuild.mockClear();

    try {
      const names = await buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkZigToolchain: () => ({available: false, reason}),
        buildBackend: injectedNimBuild,
      });

      expect(log).toHaveBeenCalledWith(`skipped c-demo: ${reason}`);
      expect(log).toHaveBeenCalledWith(`skipped cpp-demo: ${reason}`);
      expect(names).toEqual(['plain-demo.zip']);
      expect(readdirSync(outputRoot)).toEqual(['plain-demo.zip']);
      expect(injectedNimBuild).not.toHaveBeenCalled();
      expect(expectedExampleArchiveNames(join(root, 'plugins', 'examples'), undefined, {
        available: false,
        reason,
      })).toEqual(['plain-demo.zip']);
    } finally {
      log.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('required Zig toolchain', () => {
  it('fails with --require-zig before changing the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-cc-required-'));
    const outputRoot = join(root, 'out');

    withNativeExamples(root);
    mkdirSync(outputRoot);
    writeFileSync(join(outputRoot, 'keep.txt'), 'existing output');

    try {
      await expect(buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkZigToolchain: () => ({available: false, reason: 'Zig 0.17.1 is required (found missing)'}),
        buildBackend: injectedNimBuild,
        requireZig: true,
      })).rejects.toThrow('Zig 0.17.1 is required (found missing)');
      expect(readdirSync(outputRoot)).toEqual(['keep.txt']);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('Nim build with a toolchain', () => {
  it('builds Nim archives when the injected toolchain check succeeds', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-nim-found-'));
    const outputRoot = join(root, 'out');

    withNimExamples(root);
    injectedNimBuild.mockClear();

    try {
      const names = await buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkNimToolchain: () => ({available: true, nim: '2.4.2', zig: '0.17.1'}),
        buildBackend: injectedNimBuild,
      });

      for (const target of EXAMPLE_TARGETS) {
        expect(names).toContain(`nim-demo-${target}.zip`);
        expect(readdirSync(outputRoot)).toContain(`nim-demo-${target}.zip`);
      }

      expect(expectedExampleArchiveNames(join(root, 'plugins', 'examples'), {
        available: true,
        nim: '2.4.2',
        zig: '0.17.1',
      })).toContain('nim-demo-aarch64.zip');
      expect(injectedNimBuild).toHaveBeenCalledTimes(EXAMPLE_TARGETS.length);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('Nim build without a toolchain', () => {
  it('skips unavailable Nim and still builds the other examples', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-nim-missing-'));
    const outputRoot = join(root, 'out');

    withNimExamples(root);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    injectedNimBuild.mockClear();

    try {
      const names = await buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkNimToolchain: () => ({available: false, reason: 'Nim 2.4.2 is required; install Nim 2.4.2 and retry'}),
        buildBackend: injectedNimBuild,
      });

      expect(log).toHaveBeenCalledWith(
        'skipped nim-demo: Nim 2.4.2 is required; install Nim 2.4.2 and retry',
      );
      expect(names).toEqual(['plain-demo.zip']);
      expect(readdirSync(outputRoot)).toEqual(['plain-demo.zip']);
      expect(expectedExampleArchiveNames(join(root, 'plugins', 'examples'), {
        available: false,
        reason: 'Nim 2.4.2 is required; install Nim 2.4.2 and retry',
      })).not.toContain('nim-demo-aarch64.zip');
      expect(injectedNimBuild).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('reports the found and required versions when the Nim check fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-nim-version-'));
    const outputRoot = join(root, 'out');

    withNimExamples(root);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      const names = await buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkNimToolchain: () => ({
          available: false,
          reason: 'Zig 0.17.1 is required (found version 0.16.0); install Zig 0.17.1 and retry',
        }),
        buildBackend: injectedNimBuild,
      });

      expect(log).toHaveBeenCalledWith(
        'skipped nim-demo: Zig 0.17.1 is required (found version 0.16.0); install Zig 0.17.1 and retry',
      );
      expect(names).toEqual(['plain-demo.zip']);
    } finally {
      log.mockRestore();
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('required Nim toolchain', () => {
  it('fails with --require-nim before changing the output directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-nim-required-'));
    const outputRoot = join(root, 'out');

    withNimExamples(root);
    mkdirSync(outputRoot);
    writeFileSync(join(outputRoot, 'keep.txt'), 'existing output');

    const check = () => ({available: false as const, reason: 'Nim 2.4.2 is required (found missing)'});

    try {
      await expect(buildExamplePlugins({
        repoRoot: root,
        outputRoot,
        checkNimToolchain: check,
        buildBackend: injectedNimBuild,
        requireNim: true,
      })).rejects.toThrow('Nim 2.4.2 is required (found missing)');
      expect(readdirSync(outputRoot)).toEqual(['keep.txt']);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});

describe('slow example plugin distribution', () => {
  it.skipIf(skipSlowTests)('publishes only zip files and removes stale output artifacts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-example-plugin-test-'));
    const outputRoot = join(root, 'example-plugins');

    mkdirSync(outputRoot);
    writeFileSync(join(outputRoot, 'stale-artifact.txt'), 'stale artifact');

    try {
      const expected = expectedExampleArchiveNames(undefined, checkNimToolchain(), checkZigToolchain());

      await buildExamplePlugins({outputRoot});

      expect(readdirSync(outputRoot).sort()).toEqual(expected.sort());
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  }, 300_000);
});
