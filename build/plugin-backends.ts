import {chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync} from 'node:fs';
import {join, posix} from 'node:path';

import {buildBackend} from '../tooling/cli/src/backend-build.js';
import type {BuiltPluginBinary} from './index.js';
import type {ProductTarget} from './targets.js';
import {BUILTIN_BACKEND_NAMES} from './builtin-backends.js';

/**
 * Only a backend compiled into mndwd is covered by the IPK's THIRD_PARTY_LICENSES. A Go binary built here would carry
 * its own notice file in its output directory, and the IPK stages only the binaries, so that file would be dropped.
 * Fail instead of shipping the binary without its notices.
 */
function assertNotGoBackend(plugin: string, language: unknown): void {
  if (language === undefined || language === 'go') {
    throw new Error(
      `built-in plugin ${plugin} has a Go backend that is not compiled into mndwd; `
        + 'add it to BUILTIN_BACKEND_NAMES and the daemon dispatch table',
    );
  }
}

export function buildPluginBackends(
  repoRoot: string,
  target: ProductTarget,
  outputRoot: string,
  buildBackendFn: typeof buildBackend = buildBackend,
): BuiltPluginBinary[] {
  const binaries: BuiltPluginBinary[] = [];

  const builtinRoot = join(repoRoot, 'plugins/builtin');

  for (const plugin of readdirSync(builtinRoot).sort()) {
    const pluginDir = join(builtinRoot, plugin);

    if (!statSync(pluginDir).isDirectory() || !existsSync(join(pluginDir, 'package.json'))) {
      continue;
    }

    const packageJson = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')) as {
      readonly mndw?: {
        readonly backendBuildScript?: unknown;
        readonly backend?: {readonly binaryName?: unknown; readonly language?: unknown};
      };
    };

    if (typeof packageJson.mndw?.backendBuildScript !== 'string') {
      continue;
    }

    const pluginOutput = join(outputRoot, 'opt/share/www/mndw/plugins', plugin);
    const binaryName = packageJson.mndw?.backend?.binaryName;

    if (typeof binaryName === 'string' && BUILTIN_BACKEND_NAMES.some((name) => name === binaryName)) {
      const source = join(pluginOutput, binaryName);

      mkdirSync(pluginOutput, {recursive: true});
      writeFileSync(source, `#!/bin/sh\nexec /opt/sbin/mndwd backend ${binaryName} "$@"\n`);
      chmodSync(source, 0o755);
      binaries.push({
        plugin,
        source,
        destination: ['opt', 'share', 'www', 'mndw', 'plugins', plugin, 'backend', binaryName].join('/'),
      });

      continue;
    }

    assertNotGoBackend(plugin, packageJson.mndw?.backend?.language);

    const result = buildBackendFn({
      pluginDir,
      plugin,
      target,
      outDir: pluginOutput,
    });

    if (result === null) {
      continue;
    }

    for (const binary of result.binaries) {
      binaries.push({
        plugin,
        source: join(pluginOutput, binary.source),
        destination: posix.join('opt/share/www/mndw/plugins', plugin, binary.destination),
      });
    }
  }

  return binaries;
}
