import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {precompressWebRoot} from '../packaging/precompress.js';
import {type StubRouter, startStubRouter} from './stub-router.js';

const SCRIPT_DIR = __dirname;
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '../..');
export const RUNTIME_ROOT = path.join(REPO_ROOT, '.cache', 'csp-e2e');
export const NDW2_BASE_URL = 'http://127.0.0.1:4175';
export const NDW4_BASE_URL = 'http://127.0.0.1:4176';
export const NDW2_AFTER_LOAD_BASE_URL = 'http://127.0.0.1:4177';
export const NDW2_EVAL_BASE_URL = 'http://127.0.0.1:4178';
export const NDW2_LATE_BASE_URL = 'http://127.0.0.1:4179';
const HOST_PORTS = {ndw2: 4175, ndw4: 4176} as const;
const ROUTER_PORTS = {ndw2: 4185, ndw4: 4186} as const;
const CONTROL_PORTS = {ndw2: 4195, ndw4: 4196} as const;
const TEST_ROUTER_PORT = 4187;

// The daemon puts each plugin's Unix sockets under its runtime root, and a socket path holds 107 bytes at most on
// Linux. Under the checkout of a CI runner (`/home/runner/work/mndw/mndw/.cache/csp-e2e/run-<pid>/...`) the path of
// the terminal's ttyd socket is 108 bytes or more, and the terminal cannot start. So the runtime roots live in the
// temporary folder, as the ones of `mndw dev` do.
function socketRootOf(pid: number): string {
  return path.join(os.tmpdir(), `mndw-csp-${pid}`);
}

export interface StageResult {
  readonly root: string;
  readonly files: number;
  readonly bytesBefore: number;
  readonly bytesAfter: number;
}

export function stageWebRoot(hostDist: string, builtinDist: string, destination: string): StageResult {
  if (!fs.statSync(hostDist).isDirectory() || !fs.statSync(builtinDist).isDirectory()) {
    throw new Error('Host and builtin plugin build outputs must be directories');
  }

  fs.rmSync(destination, {recursive: true, force: true});
  fs.mkdirSync(destination, {recursive: true});
  fs.cpSync(hostDist, destination, {recursive: true});
  fs.cpSync(builtinDist, path.join(destination, 'plugins'), {recursive: true});

  const result = precompressWebRoot(destination);

  return {root: destination, ...result};
}

function copyTestPlugins(dataDir: string, foreignOrigin: string, names: readonly string[]): void {
  const userPluginsDir = path.join(dataDir, 'user-plugins');
  const sourcePluginsDir = path.join(SCRIPT_DIR, 'plugins');
  const pluginRecords: Record<string, unknown> = {};

  fs.mkdirSync(userPluginsDir, {recursive: true});

  for (const name of names) {
    const sourceDir = path.join(sourcePluginsDir, name);
    const manifestPath = path.join(sourceDir, 'manifest.json');

    if (!fs.statSync(sourceDir).isDirectory() || !fs.existsSync(manifestPath)) {
      continue;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const installedDir = path.join(userPluginsDir, name);

    fs.cpSync(sourceDir, installedDir, {recursive: true});

    const entry = typeof manifest.entry === 'string' ? path.join(installedDir, manifest.entry) : undefined;

    if (entry !== undefined && fs.existsSync(entry)) {
      const source = fs.readFileSync(entry, 'utf8');

      fs.writeFileSync(entry, source.replaceAll('__CSP_E2E_FOREIGN_ORIGIN__', foreignOrigin));
    }

    pluginRecords[name] = {
      name,
      source: 'upload',
      type: manifest.type,
      version: manifest.version,
      label: manifest.label,
      approval: 'approved',
      enabled: true,
      manifest,
      installedAt: '2026-01-01T00:00:00Z',
    };
  }

  const state = {version: 1, plugins: pluginRecords, audit: []};

  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(state, null, 2));
}

function runGoBuild(binaryPath: string): void {
  fs.mkdirSync(path.dirname(binaryPath), {recursive: true});
  execFileSync(
    'go',
    ['build', '-p', '2', '-o', binaryPath, './cmd/mndwd'],
    {
      cwd: path.join(REPO_ROOT, 'daemon', 'mndwd'),
      env: {...process.env, GOCACHE: path.join(REPO_ROOT, '.cache', 'go-build')},
      stdio: 'inherit',
    },
  );
}

function daemonArgs(
  protocol: 'ndw2' | 'ndw4',
  webRoot: string,
  root: string,
  routerOrigin: string,
  runtimeRoot: string,
  ports?: {frontend: number; control: number},
): string[] {
  const dataDir = path.join(root, 'data');
  const hostPort = ports?.frontend ?? HOST_PORTS[protocol];
  const controlPort = ports?.control ?? CONTROL_PORTS[protocol];

  fs.mkdirSync(dataDir, {recursive: true});
  fs.mkdirSync(path.join(dataDir, 'user-plugins'), {recursive: true});
  fs.writeFileSync(path.join(dataDir, 'frontend-port'), `${hostPort}\n`);

  return [
    '--dev',
    '--opkg',
    'stub',
    '--device-url',
    routerOrigin,
    '--controller-url',
    routerOrigin,
    '--listen',
    `127.0.0.1:${controlPort}`,
    '--frontend-listen',
    '127.0.0.1',
    '--frontend-dir',
    webRoot,
    '--builtin-plugins-dir',
    path.join(webRoot, 'plugins'),
    '--user-plugins-dir',
    path.join(dataDir, 'user-plugins'),
    '--data-dir',
    dataDir,
    '--plugin-runtime-root',
    runtimeRoot,
    '--rrd-dir',
    path.join(dataDir, 'rrd'),
    '--rci-session-state-dir',
    path.join(dataDir, 'rci-sessions'),
    '--rci-session-key-dir',
    path.join(dataDir, 'rci-keys'),
    '--log-file',
    path.join(dataDir, 'mndwd.log'),
    '--diagnostics-log-file',
    path.join(dataDir, 'mndwd.log'),
    '--diagnostics-crash-log-file',
    path.join(dataDir, 'mndwd-crash.log'),
    '--csp',
    'enforce',
  ];
}

async function waitForUrl(url: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);

      if (response.ok) {
        return;
      }

      lastError = new Error(`${url} returned HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Timed out waiting for ${url}: ${String(lastError)}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(
      () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      },
      2_000,
    ).unref();
  });
}

export async function startSuite(): Promise<() => Promise<void>> {
  const root = path.join(RUNTIME_ROOT, `run-${process.pid}`);
  const routers: StubRouter[] = [];
  const daemons: ChildProcess[] = [];
  const daemonBinary = path.join(RUNTIME_ROOT, 'mndwd');
  let ndw2WebRoot: string | undefined;

  const socketRoot = socketRootOf(process.pid);

  fs.rmSync(root, {recursive: true, force: true});
  fs.rmSync(socketRoot, {recursive: true, force: true});
  fs.mkdirSync(root, {recursive: true});

  let stopped: Promise<void> | undefined;

  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      await Promise.all(daemons.map((child) => stopChild(child)));
      await Promise.all(routers.map((router) => router.close()));
      fs.rmSync(root, {recursive: true, force: true});
      fs.rmSync(socketRoot, {recursive: true, force: true});
    })();

    return stopped;
  };

  try {
    runGoBuild(daemonBinary);

    for (const protocol of ['ndw2', 'ndw4'] as const) {
      const protocolRoot = path.join(root, protocol);
      const router = await startStubRouter({
        protocol,
        port: ROUTER_PORTS[protocol],
        fixtureRoot: REPO_ROOT,
      });

      routers.push(router);

      const staged = stageWebRoot(
        path.join(REPO_ROOT, 'frontend', 'host', 'dist'),
        path.join(REPO_ROOT, 'plugins', 'builtin', 'dist'),
        path.join(protocolRoot, 'webroot'),
      );

      if (protocol === 'ndw2') {
        ndw2WebRoot = staged.root;
      }

      const child = spawn(
        daemonBinary,
        daemonArgs(protocol, staged.root, protocolRoot, router.origin, path.join(socketRoot, protocol)),
        {
          cwd: REPO_ROOT,
          env: process.env,
          stdio: 'inherit',
        },
      );

      daemons.push(child);
    }

    if (ndw2WebRoot === undefined) {
      throw new Error('NDW2 web root was not staged');
    }

    const testRouter = await startStubRouter({
      protocol: 'ndw2',
      port: TEST_ROUTER_PORT,
      fixtureRoot: REPO_ROOT,
    });

    routers.push(testRouter);

    const testProfiles = [
      {
        root: 'after-load',
        frontendPort: 4177,
        controlPort: 4197,
        plugins: ['csp-after-load'],
      },
      {
        root: 'eval',
        frontendPort: 4178,
        controlPort: 4198,
        plugins: ['csp-eval-page', 'csp-eval-widget'],
      },
      {
        root: 'late',
        frontendPort: 4179,
        controlPort: 4199,
        plugins: ['csp-late-failure', 'csp-late-violation'],
      },
    ] as const;

    for (const profile of testProfiles) {
      const profileRoot = path.join(root, profile.root);

      copyTestPlugins(path.join(profileRoot, 'data'), testRouter.origin, profile.plugins);

      const child = spawn(
        daemonBinary,
        daemonArgs(
          'ndw2',
          ndw2WebRoot,
          profileRoot,
          testRouter.origin,
          path.join(socketRoot, profile.root),
          {frontend: profile.frontendPort, control: profile.controlPort},
        ),
        {
          cwd: REPO_ROOT,
          env: process.env,
          stdio: 'inherit',
        },
      );

      daemons.push(child);
    }

    await Promise.all([
      waitForUrl(NDW2_BASE_URL),
      waitForUrl(NDW4_BASE_URL),
      waitForUrl(NDW2_AFTER_LOAD_BASE_URL),
      waitForUrl(NDW2_EVAL_BASE_URL),
      waitForUrl(NDW2_LATE_BASE_URL),
    ]);

    return stop;
  } catch (error) {
    await stop();

    throw error;
  }
}

async function main(): Promise<void> {
  const stop = await startSuite();
  let shuttingDown = false;

  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    void stop().finally(() => process.exit(0));
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on(
    'exit',
    () => {
      if (!shuttingDown) {
        fs.rmSync(path.join(RUNTIME_ROOT, `run-${process.pid}`), {recursive: true, force: true});
        fs.rmSync(socketRootOf(process.pid), {recursive: true, force: true});
      }
    },
  );
  console.log(`CSP e2e servers ready at ${NDW2_BASE_URL} and ${NDW4_BASE_URL}`);
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename) {
  void main().catch((error: unknown) => {
    console.error(error);

    process.exitCode = 1;
  });
}
