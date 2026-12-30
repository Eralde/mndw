import {spawnSync} from 'node:child_process';
import {resolve} from 'node:path';

import {isMainModule} from '../lib/is-main-module.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

export const BUILD_VITEST_FILES: readonly string[] = [
  'build/angular-plugins-compiler.test.ts',
  'build/builtin-plugins.test.ts',
  'build/catalog-versions.test.ts',
  'build/catalog-text-style.test.ts',
  'build/ci/report-failed-packages.test.ts',
  'build/scripts/ci-test-scope.test.ts',
  'build/scripts/check-templates.test.ts',
  'build/scripts/eslint-cached-fix.test.ts',
  'build/dev/dev.integration.test.ts',
  'build/dev/dev.test.ts',
  'build/example-plugins.test.ts',
  'build/lib/is-main-module.test.ts',
  'build/mndw-core-fixtures.test.ts',
  'build/plugin-backends.test.ts',
  'build/release/changelog-section.test.ts',
  'build/packaging/build-ipk.test.ts',
  'build/packaging/run-busybox-tests.test.ts',
  'build/packaging/verify-ipk-eol.test.ts',
  'build/packaging/build-daemon-target.test.ts',
  'build/packaging/cleanup-script.test.ts',
  'build/packaging/device-layout.test.ts',
  'build/packaging/feed-assets.test.ts',
  'build/packaging/hook-scripts.test.ts',
  'build/packaging/init-script.test.ts',
  'build/packaging/lifecycle-scripts.test.ts',
  'build/packaging/lighttpd-install.test.ts',
  'build/packaging/precompress.test.ts',
  'build/packaging/push-ipk.test.ts',
  'build/targets.test.ts',
  'build/test-build.test.ts',
  'tooling/eslint/call-argument-layout.test.mjs',
  'tooling/eslint/style-rules.test.mjs',
];

export const BUILD_NODE_FILES: readonly string[] = [
  'build/artifacts/descriptor.test.ts',
  'build/contracts/generate-shared-deps.test.ts',
  'build/contracts/generate.test.ts',
  'build/csp-e2e/stage.test.ts',
  'build/csp-e2e/stub-router.test.ts',
  'build/index.test.ts',
  'build/packed-plugin-artifact.test.ts',
];

function run(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, {cwd: REPO_ROOT, stdio: 'inherit'});

  if (result.error !== undefined) {
    console.error(`Failed to start ${command}:`, result.error);

    return false;
  }

  return result.status === 0;
}

function runBuildTests(): void {
  let failed = false;
  const vitestPassed = run(
    'pnpm',
    [
      '--filter',
      '@mndw/palette-tools',
      'exec',
      'vitest',
      'run',
      '--root',
      '../..',
      ...BUILD_VITEST_FILES,
    ],
  );

  if (!vitestPassed) {
    failed = true;
  }

  for (const file of BUILD_NODE_FILES) {
    if (!run(process.execPath, ['--import', 'tsx', file])) {
      failed = true;
    }
  }

  if (!run('pnpm', ['--filter', '@mndw/ui', 'check:icons'])) {
    failed = true;
  }

  if (!run('sh', ['build/go-each-module-test.sh'])) {
    failed = true;
  }

  if (failed) {
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  runBuildTests();
}
