import {createServer} from 'node:http';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';

import {type MockInstance, describe, expect, it, vi} from 'vitest';

import {createReloadSentinel, restartService} from './dev-reload.js';
import {type BackendWatchOptions, watchPluginBackend} from './dev.js';
import {type WatchHandle} from './watch.js';

function backendFixture(): {root: string; pluginDir: string; backendDir: string} {
  const root = mkdtempSync(join(tmpdir(), 'mndw-backend-integration-'));
  const pluginDir = join(root, 'plugin');
  const backendDir = join(pluginDir, 'backend');

  mkdirSync(join(backendDir, 'cmd', 'service'), {recursive: true});
  mkdirSync(join(backendDir, 'node_modules', 'dep'), {recursive: true});
  mkdirSync(join(backendDir, '.cache'), {recursive: true});
  writeFileSync(join(backendDir, 'go.mod'), 'module example.test/backend\n\ngo 1.22\n');
  writeFileSync(join(backendDir, 'cmd', 'service', 'main.go'), 'package main\n\nfunc main() {}\n');

  return {root, pluginDir, backendDir};
}

function serviceManifest(): BackendWatchOptions['manifest'] {
  return {
    name: 'integration-plugin',
    backend: {
      kind: 'service',
      protocolVersion: 1,
      command: 'backend/service',
      routes: [{id: 'status', transport: 'http', method: 'GET', path: 'status'}],
    },
  } as unknown as BackendWatchOptions['manifest'];
}

interface FakeDaemon {
  readonly requests: string[];
  readonly port: number;
  readonly restartHandled: Promise<void>;
  readonly close: () => Promise<void>;
}

/** Answers every request with 200 after 100 ms, except that, like mndwd, a POST without the CSRF header gets 403. */
async function fakeDaemon(): Promise<FakeDaemon> {
  const requests: string[] = [];
  let releaseRestart: () => void = () => undefined;
  const restartHandled = new Promise<void>((resolveRestart) => {
    releaseRestart = resolveRestart;
  });
  const server = createServer((request, response) => {
    if (request.method !== 'GET' && request.headers['x-mndw-csrf'] !== '1') {
      response.statusCode = 403;

      response.end();

      return;
    }

    requests.push(request.url ?? '');

    setTimeout(
      () => {
        response.statusCode = 200;

        response.end();
        releaseRestart();
      },
      100,
    );
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const address = server.address();

  return {
    requests,
    port: typeof address === 'object' && address !== null ? address.port : 0,
    restartHandled,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

/** Waits for the restart request, or fails at once with a captured rebuild error instead of the 30 s timeout. */
async function waitForRestartOrBuildFailure(
  requests: readonly string[],
  consoleError: MockInstance,
): Promise<void> {
  const messages = (): string[] => consoleError.mock.calls.map((args) => args.map(String).join(' '));
  const buildFailed = (): boolean => messages().some((message) => message.includes('Backend rebuild failed'));

  await vi.waitFor(
    () => {
      expect(requests.includes('/api/mgmt/restart') || buildFailed()).toBe(true);
    },
    {timeout: 30_000, interval: 100},
  );

  if (buildFailed()) {
    throw new Error(`backend rebuild failed before the restart: ${messages().join(' | ')} (go output above)`);
  }
}

describe('backend development watch integration', () => {
  it('rebuilds for a .go file directly in backend/, waits for restart HTTP 200, then writes the sentinel', async () => {
    if (spawnSync('go', ['version'], {stdio: 'ignore'}).status !== 0) {
      console.warn('Skipping backend watch integration: Go toolchain unavailable');

      return;
    }

    const fixture = backendFixture();
    const sentinel = createReloadSentinel(fixture.root);
    const restartServiceSpy = vi.fn(restartService);
    const {requests, port, restartHandled, close} = await fakeDaemon();
    const before = readFileSync(sentinel.path, 'utf8');
    let consoleError: MockInstance | undefined;
    let watcher: WatchHandle | undefined;

    try {
      vi.stubEnv('CHOKIDAR_USEPOLLING', '1');

      // Call-through: a later failure must still print its own message; the helper reads only build failures.
      consoleError = vi.spyOn(console, 'error');

      watcher = watchPluginBackend(
        {
          manifest: serviceManifest(),
          pluginSourceDir: fixture.pluginDir,
          pluginName: 'integration-plugin',
          daemonUrl: `http://127.0.0.1:${port}`,
        },
        {
          touchSentinel: () => sentinel.touch(),
          restartService: restartServiceSpy,
        },
      );

      const counted: string[] = [];

      watcher.onChange((changedPath) => counted.push(changedPath));

      await new Promise((resolveReady) => setTimeout(resolveReady, 500));

      // Not sources: chokidar must skip these folders.
      writeFileSync(join(fixture.backendDir, 'node_modules', 'dep', 'dep.go'), 'package dep\n');
      writeFileSync(join(fixture.backendDir, '.cache', 'cached.go'), 'package cached\n');

      const temporarySource = join(fixture.backendDir, '.editor.tmp');
      const helperPath = join(fixture.backendDir, 'helper.go');

      writeFileSync(temporarySource, 'package backend\n');
      renameSync(temporarySource, helperPath);

      await waitForRestartOrBuildFailure(requests, consoleError);

      expect(readFileSync(sentinel.path, 'utf8')).toBe(before);
      await restartHandled;
      await vi.waitFor(
        () => expect(readFileSync(sentinel.path, 'utf8')).toBe('1\n'),
        {
          timeout: 30_000,
          interval: 100,
        },
      );
      expect(existsSync(join(fixture.pluginDir, 'backend', 'service'))).toBe(true);
      expect(restartServiceSpy).toHaveBeenCalledTimes(1);
      expect(counted).toEqual([helperPath]);
    } finally {
      await watcher?.close();
      sentinel.cleanup();
      await close();
      rmSync(fixture.root, {recursive: true, force: true});
      consoleError?.mockRestore();
      vi.unstubAllEnvs();
    }
  }, 60_000);
});
