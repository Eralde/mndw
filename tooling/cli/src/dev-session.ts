import {join} from 'node:path';

import crossSpawn from 'cross-spawn';

import {type ReloadSentinel, createReloadSentinel} from './dev-reload.js';
import {type WatchHandle} from './watch.js';

export interface DevSessionConfig {
  readonly repoRoot: string;
  readonly daemon: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
  };
  readonly listen: string;
  readonly daemonUrl: string;
  readonly builtinDir: string;
  readonly dataDir: string;
  readonly runtimeDir: string;
  readonly userDir: string;
  readonly rciSessionStateDir: string;
  readonly rciSessionKeyDir: string;
  readonly onDaemonSpawn?: (pid: number) => void;
  readonly env: NodeJS.ProcessEnv;
  /** Variables for the daemon alone, on top of `env`; the UI host never gets them. */
  readonly daemonEnv?: Readonly<Record<string, string>>;
  readonly hostDevice?: string;
  readonly sandboxPlugin?: string;
  /** Port for the workspace host's dev server; absent keeps the server's own default. */
  readonly uiPort?: number;
  readonly launchHost?: DevHostLauncher;
  readonly isReady: (payload: unknown) => boolean;
  readonly onDaemonReady?: () => void;
  readonly createWatcher: (context: {
    readonly daemonUrl: string;
    readonly touchSentinel: () => void;
  }) => WatchHandle;
}

export interface DevHostHandle {
  readonly exited: Promise<number | null>;
  reload(): void;
  close(): Promise<void>;
}

export type DevHostLauncher = (env: NodeJS.ProcessEnv) => DevHostHandle;

export interface DevSessionChild {
  readonly pid?: number;
  on(event: 'exit', listener: (code: number | null) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  kill(signal?: NodeJS.Signals): void;
}

export interface DevSessionDeps {
  readonly spawn?: (
    command: string,
    args: string[],
    options: {cwd?: string; detached?: boolean; env: NodeJS.ProcessEnv},
  ) => DevSessionChild;
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  readonly processGroupIsRunning?: (pid: number) => boolean;
  readonly subscribeShutdown?: (handler: () => void) => () => void;
  readonly createReloadSentinel?: (repoRoot: string) => ReloadSentinel;
  readonly fetch?: typeof fetch;
  readonly platform?: NodeJS.Platform;
}

export interface DevReadinessOptions {
  readonly baseUrl: string;
  readonly signal: AbortSignal;
  readonly isReady: (payload: unknown) => boolean;
  readonly timeoutMs?: number;
}

function asError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    return error;
  }

  if (typeof error === 'string') {
    return new Error(error);
  }

  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') {
    return new Error(String(error));
  }

  return new Error(fallback);
}

function timeoutError(baseUrl: string): Error {
  return new Error(`mndw dev: timed out waiting for mndwd at ${baseUrl}`);
}

function abortError(signal: AbortSignal): Error {
  return asError(signal.reason, 'mndw dev: daemon readiness aborted');
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolveDelay, rejectDelay) => {
    const state: {timer?: ReturnType<typeof setTimeout>} = {};

    const onAbort = (): void => {
      if (state.timer !== undefined) {
        clearTimeout(state.timer);
      }

      signal.removeEventListener('abort', onAbort);
      rejectDelay(abortError(signal));
    };
    const onTimer = (): void => {
      signal.removeEventListener('abort', onAbort);
      resolveDelay();
    };

    if (signal.aborted) {
      rejectDelay(abortError(signal));

      return;
    }

    state.timer = setTimeout(onTimer, ms);

    signal.addEventListener('abort', onAbort, {once: true});
  });
}

export function buildDevDaemonArgs(config: DevSessionConfig): string[] {
  const args = [
    '--listen',
    config.listen,
    '--dev',
    '--opkg',
    'stub',
    '--builtin-plugins-dir',
    config.builtinDir,
    '--data-dir',
    config.dataDir,
    '--user-plugins-dir',
    config.userDir,
    '--rci-session-state-dir',
    config.rciSessionStateDir,
    '--rci-session-key-dir',
    config.rciSessionKeyDir,
  ];

  // A flag beats MNDW_RRD_DIR in mndwd, so the flag is left out when the author set the variable for the daemon. An
  // empty variable counts as unset there, and so here.
  const daemonVariables = {...config.env, ...config.daemonEnv};

  if ((daemonVariables.MNDW_RRD_DIR ?? '') === '') {
    // The default folder cannot be made on a normal computer, and every project would share it.
    args.push('--rrd-dir', join(config.dataDir, 'rrd'));
  }

  if (config.hostDevice !== undefined) {
    args.push('--controller-url', config.hostDevice);
    args.push('--device-url', config.hostDevice);
  }

  return args;
}

/**
 * Arguments after the script name reach the script's last command, `vite`. The host listens on 127.0.0.1 like the
 * daemon and the prebuilt host do: Vite's default `localhost` is `::1` alone on a machine that lists it first, and
 * then `http://127.0.0.1:<port>` is refused while browsers still reach `http://localhost:<port>`.
 */
export function buildDevHostArgs(config: DevSessionConfig): string[] {
  const args = ['--filter', '@mndw/host', 'dev', '--host', '127.0.0.1'];

  if (config.uiPort !== undefined) {
    args.push('--port', String(config.uiPort), '--strictPort');
  }

  return args;
}

export function buildDevHostEnv(config: DevSessionConfig, sentinelPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...config.env,
    MNDW_DAEMON: config.daemonUrl,
    MNDW_BUILTIN_PLUGINS_DIR: config.builtinDir,
    MNDW_USER_PLUGINS_DIR: config.userDir,
    MNDW_DEV_RELOAD_SENTINEL: sentinelPath,
  };

  if (config.sandboxPlugin === undefined) {
    delete env.MNDW_SANDBOX_PLUGIN;
  } else {
    env.MNDW_SANDBOX_PLUGIN = config.sandboxPlugin;
  }

  if (config.hostDevice === undefined) {
    delete env.MNDW_HOST_DEVICE;
  } else {
    env.MNDW_HOST_DEVICE = config.hostDevice;
  }

  return env;
}

export async function waitForDevDaemon(
  options: DevReadinessOptions,
  fetchDaemon: typeof fetch = fetch,
): Promise<void> {
  if (options.signal.aborted) {
    throw abortError(options.signal);
  }

  const timeoutMs = options.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const remaining = deadline - Date.now();

    if (remaining <= 0) {
      throw timeoutError(options.baseUrl);
    }

    const request = new AbortController();
    const timer = setTimeout(() => request.abort(), remaining);
    const abortRequest = (): void => request.abort(options.signal.reason);

    options.signal.addEventListener('abort', abortRequest, {once: true});

    try {
      const response = await fetchDaemon(`${options.baseUrl}/api/mgmt/list`, {signal: request.signal});

      if (response.ok) {
        const payload: unknown = await response.json();

        if (
          !options.signal.aborted
          && !request.signal.aborted
          && Date.now() < deadline
          && options.isReady(payload)
        ) {
          return;
        }
      }
    } catch (_error) {
      if (options.signal.aborted) {
        throw abortError(options.signal);
      }

      if (request.signal.aborted) {
        throw timeoutError(options.baseUrl);
      }

      // The daemon is not ready yet; continue polling until the deadline.
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', abortRequest);
    }

    if (options.signal.aborted) {
      throw abortError(options.signal);
    }

    const remainingAfterResponse = deadline - Date.now();

    if (remainingAfterResponse <= 0) {
      throw timeoutError(options.baseUrl);
    }

    await delay(Math.min(250, remainingAfterResponse), options.signal);
  }
}

function defaultSpawn(
  command: string,
  args: string[],
  options: {cwd?: string; detached?: boolean; env: NodeJS.ProcessEnv},
): DevSessionChild {
  return crossSpawn(
    command,
    args,
    {
      cwd: options.cwd,
      detached: options.detached,
      env: options.env,
      stdio: 'inherit',
    },
  );
}

// SIGHUP too: the children run in process groups of their own, so a closed terminal reaches only this process.
const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function defaultSubscribeShutdown(handler: () => void): () => void {
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, handler);
  }

  return () => {
    for (const signal of SHUTDOWN_SIGNALS) {
      process.off(signal, handler);
    }
  };
}

function defaultKillProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
  process.kill(processGroupId, signal);
}

interface ChildRecord {
  readonly child: DevSessionChild;
  readonly role: 'daemon' | 'host';
  markExited(): void;
}

export async function runDevSession(config: DevSessionConfig, deps: DevSessionDeps = {}): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const spawn = deps.spawn ?? defaultSpawn;
  const killProcessGroup = deps.killProcessGroup ?? defaultKillProcessGroup;
  const children: ChildRecord[] = [];
  const exitedChildren = new Set<DevSessionChild>();
  const processGroupIsRunning = deps.processGroupIsRunning ?? ((pid) => {
    if (platform === 'win32') {
      return children.some((record) => record.child.pid === pid && !exitedChildren.has(record.child));
    }

    try {
      process.kill(pid, 0);

      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        return true;
      }
    }

    try {
      process.kill(-pid, 0);

      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  });
  const subscribeShutdown = deps.subscribeShutdown ?? defaultSubscribeShutdown;
  const makeReloadSentinel = deps.createReloadSentinel ?? createReloadSentinel;
  const fetchDaemon = deps.fetch ?? fetch;
  const readinessAbort = new AbortController();
  let reloadSentinel: ReloadSentinel | undefined;
  let hostHandle: DevHostHandle | undefined;
  let watcher: WatchHandle | undefined;
  let unsubscribeShutdown: (() => void) | undefined;
  let terminal = false;
  let terminalCause: Error | undefined;
  let terminalChild: DevSessionChild | undefined;
  let forceShutdown = false;
  let resolveFinished: () => void = () => undefined;
  let rejectFinished: (error: unknown) => void = () => undefined;
  const finished = new Promise<void>((resolveFinishedPromise, rejectFinishedPromise) => {
    resolveFinished = resolveFinishedPromise;
    rejectFinished = rejectFinishedPromise;
  });

  // Each child leads its own process group: `go run` and pnpm start the real server as their own child, and
  // signaling only the leader would leave that server running.
  const terminate = (record: ChildRecord, signal: NodeJS.Signals = 'SIGTERM'): void => {
    try {
      if (platform !== 'win32' && record.child.pid !== undefined) {
        killProcessGroup(-record.child.pid, signal);
      } else {
        record.child.kill(signal);
      }
    } catch {
      // A child or process group may have vanished before teardown reached it.
    }
  };

  const waitForProcessGroups = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;

    while (children.some((record) => record.child.pid !== undefined && processGroupIsRunning(record.child.pid))) {
      if (Date.now() >= deadline) {
        return false;
      }

      await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 50));
    }

    return true;
  };

  const forceTerminate = (): void => {
    if (forceShutdown) {
      return;
    }

    forceShutdown = true;

    for (const record of children) {
      terminate(record, 'SIGKILL');
    }
  };

  const drainChildren = async (): Promise<void> => {
    if (await waitForProcessGroups(5_000)) {
      return;
    }

    forceTerminate();
    await waitForProcessGroups(5_000);
  };

  const cleanupResources = async (): Promise<void> => {
    let cleanupFailure: Error | undefined;

    const recordCleanupFailure = (error: unknown, fallback: string): void => {
      if (cleanupFailure === undefined) {
        cleanupFailure = asError(error, fallback);
      }
    };

    try {
      await watcher?.close();
    } catch (error) {
      recordCleanupFailure(error, 'mndw dev: failed to close watcher');
    }

    try {
      await hostHandle?.close();
    } catch (error) {
      recordCleanupFailure(error, 'mndw dev: failed to close host');
    }

    try {
      reloadSentinel?.cleanup();
    } catch (error) {
      recordCleanupFailure(error, 'mndw dev: failed to clean reload sentinel');
    }

    try {
      unsubscribeShutdown?.();
    } catch (error) {
      recordCleanupFailure(error, 'mndw dev: failed to unsubscribe shutdown handlers');
    }

    if (terminalCause !== undefined) {
      throw terminalCause;
    }

    if (cleanupFailure !== undefined) {
      throw cleanupFailure;
    }
  };

  const beginShutdown = (stoppedChild?: DevSessionChild, cause?: Error): void => {
    if (terminal) {
      return;
    }

    terminal = true;
    terminalCause = cause;
    terminalChild = stoppedChild;

    readinessAbort.abort(cause);

    for (const record of children) {
      if (record.child !== stoppedChild) {
        terminate(record);
      }
    }

    // Defer resource cleanup one microtask so synchronous fake callbacks that fire during
    // acquisition can finish recording the acquired resource before cleanup inspects it.
    const cleanupPromise = drainChildren().then(cleanupResources);

    cleanupPromise.then(resolveFinished, rejectFinished);
  };

  const makeChildRecord = (child: DevSessionChild, role: ChildRecord['role']): ChildRecord => {
    return {child, role, markExited: () => exitedChildren.add(child)};
  };

  const attachChild = (record: ChildRecord): void => {
    record.child.on(
      'exit',
      (code) => {
        record.markExited();

        const cause = code === 0
          ? undefined
          : new Error(`mndw dev: ${record.role} exited with code ${code ?? 'unknown'}`);

        beginShutdown(record.child, cause);
      },
    );
    record.child.on(
      'error',
      (error) => {
        record.markExited();
        beginShutdown(record.child, asError(error, `mndw dev: ${record.role} failed`));
      },
    );
  };

  try {
    reloadSentinel = makeReloadSentinel(config.repoRoot);

    let shutdownSignals = 0;

    unsubscribeShutdown = subscribeShutdown(() => {
      shutdownSignals += 1;

      if (shutdownSignals > 1) {
        forceTerminate();

        return;
      }

      beginShutdown();
    });

    if (terminal) {
      await finished;

      return;
    }

    const daemon = makeChildRecord(
      spawn(
        config.daemon.command,
        [...config.daemon.args, ...buildDevDaemonArgs(config)],
        {
          cwd: config.daemon.cwd,
          detached: platform !== 'win32',
          env: {...config.env, ...config.daemonEnv, MNDW_PLUGIN_RUNTIME_ROOT: config.runtimeDir},
        },
      ),
      'daemon',
    );

    children.push(daemon);

    if (daemon.child.pid !== undefined) {
      config.onDaemonSpawn?.(daemon.child.pid);
    }

    attachChild(daemon);

    if (terminal) {
      if (terminalChild !== daemon.child) {
        terminate(daemon);
      }

      await finished;

      return;
    }

    await waitForDevDaemon(
      {
        baseUrl: config.daemonUrl,
        signal: readinessAbort.signal,
        isReady: config.isReady,
      },
      fetchDaemon,
    );

    config.onDaemonReady?.();

    if (terminal) {
      await finished;

      return;
    }

    const hostEnv = buildDevHostEnv(config, reloadSentinel.path);

    if (config.launchHost !== undefined) {
      hostHandle = config.launchHost(hostEnv);
      void hostHandle.exited.then(
        (code) => {
          const cause = code === 0
            ? undefined
            : new Error(`mndw dev: host exited with code ${code ?? 'unknown'}`);

          beginShutdown(undefined, cause);
        },
        (error: unknown) => {
          beginShutdown(undefined, asError(error, 'mndw dev: host failed'));
        },
      );
    } else {
      const host = makeChildRecord(
        spawn(
          'pnpm',
          buildDevHostArgs(config),
          {
            cwd: config.repoRoot,
            detached: platform !== 'win32',
            env: hostEnv,
          },
        ),
        'host',
      );

      children.push(host);
      attachChild(host);

      if (terminal) {
        if (terminalChild !== host.child) {
          terminate(host);
        }

        await finished;

        return;
      }
    }

    watcher = config.createWatcher({
      daemonUrl: config.daemonUrl,
      touchSentinel: () => {
        if (hostHandle !== undefined) {
          hostHandle.reload();
        } else {
          reloadSentinel?.touch();
        }
      },
    });
  } catch (error) {
    if (!terminal) {
      beginShutdown(undefined, asError(error, 'mndw dev: session failed'));
    }
  }

  await finished;
}
