import {mkdtempSync, rmSync, statSync} from 'node:fs';
import {connect} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import crossSpawn from 'cross-spawn';

import {resolvePackagedDaemon as defaultResolvePackagedDaemon} from './daemon-binary.js';
import {CliError} from './errors.js';
import {type LoadedManifest, readManifest} from './manifest.js';
import {resolvePluginDir} from './paths.js';

const COMMAND_NAME = 'mndw test-backend';
/** A Unix socket path must fit `sun_path`: 104 bytes on macOS, 108 on Linux, one for the terminator. */
const SOCKET_PATH_LIMIT = 100;
const READY_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 50;
const STOP_GRACE_MS = 5_000;
const KILL_WAIT_MS = 2_000;

export type FileKind = 'file' | 'other' | 'missing';

export interface TestBackendOptions {
  /** The scenario file, as the user gave it. */
  readonly scenario: string;
  /** `--daemon <path>`. */
  readonly daemonBinary?: string;
  /** The command after `--`; absent or empty means "print the socket and run until stopped". */
  readonly command?: readonly string[];
}

/** The slice of a child process the supervisor uses. */
export interface TestBackendChild {
  /** Present for a child spawned with a piped stdin. */
  readonly stdin?: {end(): unknown; on(event: 'error', listener: () => void): unknown} | null;
  kill(signal?: NodeJS.Signals): unknown;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
}

/** Injectable boundaries so the supervisor is unit-testable without real processes, sockets or fs. */
export interface TestBackendDeps {
  readManifest?: (pluginDir: string) => LoadedManifest;
  makeTempDir?: (prefix: string) => string;
  removeDir?: (dir: string) => void;
  /** What a path is: a regular file (symlinks followed), something else, or nothing. */
  fileKind?: (path: string) => FileKind;
  env?: NodeJS.ProcessEnv;
  resolvePackagedDaemon?: (deps: {command: string}) => string;
  spawn?: (
    command: string,
    args: readonly string[],
    options: {env: NodeJS.ProcessEnv; stdio: 'inherit' | ['pipe', 'inherit', 'inherit']},
  ) => TestBackendChild;
  /** Resolves true when a connection to the Unix socket succeeds. */
  probe?: (socketPath: string) => Promise<boolean>;
  subscribeShutdown?: (handler: () => void) => () => void;
  /** Runs `handler` synchronously when the CLI process exits, whatever the path. */
  subscribeExit?: (handler: () => void) => () => void;
  write?: (line: string) => void;
}

interface Finished {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
}

interface Watched {
  readonly child: TestBackendChild;
  readonly finished: Promise<Finished>;
  isFinished(): boolean;
}

function defaultSpawn(
  command: string,
  args: readonly string[],
  options: {env: NodeJS.ProcessEnv; stdio: 'inherit' | ['pipe', 'inherit', 'inherit']},
): TestBackendChild {
  return crossSpawn(command, [...args], {env: options.env, stdio: options.stdio});
}

function defaultFileKind(path: string): FileKind {
  const info = statSync(path, {throwIfNoEntry: false});

  if (info === undefined) {
    return 'missing';
  }

  return info.isFile() ? 'file' : 'other';
}

function defaultProbe(socketPath: string): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = connect({path: socketPath});
    const done = (connected: boolean): void => {
      socket.destroy();
      resolveProbe(connected);
    };

    socket.setTimeout(1_000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function defaultSubscribeShutdown(handler: () => void): () => void {
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);

  return () => {
    process.off('SIGINT', handler);
    process.off('SIGTERM', handler);
  };
}

function defaultSubscribeExit(handler: () => void): () => void {
  process.on('exit', handler);

  return () => {
    process.off('exit', handler);
  };
}

function watch(child: TestBackendChild): Watched {
  let done = false;

  // The pipe is only a lifeline: nothing is written to it, and a host that is already gone must not make `end` throw.
  child.stdin?.on('error', () => undefined);

  const finished = new Promise<Finished>((resolveFinished) => {
    child.once(
      'exit',
      (code, signal) => {
        done = true;

        resolveFinished({code, signal});
      },
    );
    child.once(
      'error',
      (error) => {
        done = true;

        resolveFinished({code: null, signal: null, error});
      },
    );
  });

  return {child, finished, isFinished: () => done};
}

/** Resolves with `value` after `ms`, and gives the timer back so the caller can clear it. */
function timer<T>(ms: number, value: T): {promise: Promise<T>; clear(): void} {
  let handle: NodeJS.Timeout | undefined;
  const promise = new Promise<T>((resolveTimer) => {
    handle = setTimeout(() => resolveTimer(value), ms);
  });

  return {promise, clear: () => clearTimeout(handle)};
}

async function raceWithTimer<T>(ms: number, timeoutValue: T, ...others: Array<Promise<T>>): Promise<T> {
  const limit = timer(ms, timeoutValue);

  try {
    return await Promise.race([limit.promise, ...others]);
  } finally {
    limit.clear();
  }
}

/** A second shutdown signal: stop being polite. */
interface Escalation {
  readonly promise: Promise<'escalate'>;
  isSet(): boolean;
}

/**
 * SIGTERM, then SIGKILL after the grace period or at once when the user signals again. Returns once the child is
 * gone or the wait is spent.
 */
async function terminate(target: Watched, escalation: Escalation): Promise<void> {
  if (target.isFinished()) {
    return;
  }

  const exited = target.finished.then(() => 'exited' as const);

  // The lifeline first: a host that watches its stdin starts stopping at once, and does not wait for the signal.
  target.child.stdin?.end();

  if (!escalation.isSet()) {
    target.child.kill('SIGTERM');

    if (
      await raceWithTimer<'exited' | 'timeout' | 'escalate'>(STOP_GRACE_MS, 'timeout', exited, escalation.promise)
        === 'exited'
    ) {
      return;
    }
  }

  target.child.kill('SIGKILL');
  await raceWithTimer<'exited' | 'timeout'>(KILL_WAIT_MS, 'timeout', exited);
}

type DaemonSource = '--daemon' | 'MNDW_DAEMON_BINARY' | 'packaged';

function resolveDaemon(
  options: TestBackendOptions,
  env: NodeJS.ProcessEnv,
  fileKind: (path: string) => FileKind,
  resolvePackaged: (deps: {command: string}) => string,
): string {
  let path: string;
  let source: DaemonSource;

  if (options.daemonBinary !== undefined) {
    path = resolve(options.daemonBinary);
    source = '--daemon';
  } else if (env.MNDW_DAEMON_BINARY !== undefined && env.MNDW_DAEMON_BINARY !== '') {
    path = resolve(env.MNDW_DAEMON_BINARY);
    source = 'MNDW_DAEMON_BINARY';
  } else {
    path = resolvePackaged({command: COMMAND_NAME});
    source = 'packaged';
  }

  const kind = fileKind(path);

  if (kind !== 'file') {
    const hint = source === 'packaged'
      ? 'the mndwd package shipped with @mndw/cli has no binary here; pass --daemon <path> or set MNDW_DAEMON_BINARY'
      : `named by ${source}`;
    const problem = kind === 'missing' ? 'not found' : 'not a file';

    throw new CliError(`${COMMAND_NAME}: mndwd binary ${problem}: ${path} (${hint}; source: ${source})`);
  }

  return path;
}

interface ReadyWait {
  readonly probe: () => Promise<boolean>;
  readonly host: Watched;
  readonly hostFinished: Promise<unknown>;
  readonly signal: Promise<unknown>;
  readonly isSignalled: () => boolean;
}

/** Polls the socket for at most the ready timeout; the host exiting or a shutdown signal ends the wait early. */
async function waitReady(wait: ReadyWait): Promise<'ready' | 'host-exited' | 'signal' | 'timeout'> {
  let timedOut = false;
  const limit = timer(READY_TIMEOUT_MS, undefined);

  void limit.promise.then(() => {
    timedOut = true;
  });

  try {
    for (;;) {
      if (wait.host.isFinished()) {
        return 'host-exited';
      }

      if (wait.isSignalled()) {
        return 'signal';
      }

      if (timedOut) {
        return 'timeout';
      }

      if (await wait.probe()) {
        return 'ready';
      }

      await raceWithTimer<unknown>(READY_POLL_MS, undefined, wait.hostFinished, wait.signal, limit.promise);
    }
  } finally {
    limit.clear();
  }
}

interface HostedBackend {
  readonly protocolVersion: number;
  readonly runtime: 'native-guest' | 'embedded-lua';
  readonly command: string;
  readonly args: readonly string[];
}

function hostedBackend(manifest: LoadedManifest['manifest']): HostedBackend {
  const backend = manifest.backend;

  if (backend === undefined) {
    throw new CliError(`${COMMAND_NAME}: the manifest has no backend (backend.kind must be "service")`);
  }

  if (backend.kind !== 'service') {
    throw new CliError(
      `${COMMAND_NAME}: backend.kind is "${backend.kind}"; the test host runs only a hosted service `
        + '(backend.kind "service" with backend.runtime "native-guest" or "embedded-lua")',
    );
  }

  if (backend.runtime === undefined) {
    throw new CliError(
      `${COMMAND_NAME}: backend.runtime is not set (native-standalone); the test host runs only a hosted service `
        + '(backend.runtime "native-guest" or "embedded-lua")',
    );
  }

  if (backend.runtime === 'native-standalone') {
    throw new CliError(
      `${COMMAND_NAME}: backend.runtime is "native-standalone"; the test host runs only "native-guest" or "embedded-lua"`,
    );
  }

  return {
    protocolVersion: backend.protocolVersion,
    runtime: backend.runtime,
    command: backend.command,
    args: backend.args ?? [],
  };
}

/**
 * Runs `mndwd backend host --test` for one plugin and, with a command, that command against its socket.
 * Resolves with the exit code the CLI should use; a failure the user can act on is a `CliError`.
 * The host is stopped and the temp dirs are removed on every path.
 */
export async function runTestBackend(
  pluginDir: string,
  options: TestBackendOptions,
  deps: TestBackendDeps = {},
): Promise<number> {
  const loadManifest = deps.readManifest ?? readManifest;
  const makeTempDir = deps.makeTempDir ?? ((prefix) => mkdtempSync(join(tmpdir(), prefix)));
  const removeDir = deps.removeDir ?? ((dir) => rmSync(dir, {recursive: true, force: true}));
  const fileKind = deps.fileKind ?? defaultFileKind;
  const baseEnv = deps.env ?? process.env;
  const spawn = deps.spawn ?? defaultSpawn;
  const probe = deps.probe ?? defaultProbe;
  const subscribeShutdown = deps.subscribeShutdown ?? defaultSubscribeShutdown;
  const subscribeExit = deps.subscribeExit ?? defaultSubscribeExit;
  const write = deps.write ?? ((line: string) => void process.stdout.write(`${line}\n`));

  // Validate before creating anything so a bad invocation fails with no side effects.
  const {manifest, path: manifestPath} = loadManifest(pluginDir);
  const backend = hostedBackend(manifest);
  const pluginSourceDir = resolvePluginDir(pluginDir);
  const scenarioPath = resolve(options.scenario);

  const scenarioKind = fileKind(scenarioPath);

  if (scenarioKind !== 'file') {
    throw new CliError(
      `${COMMAND_NAME}: scenario file ${scenarioKind === 'missing' ? 'not found' : 'is not a file'}: ${scenarioPath}`,
    );
  }

  const daemon = resolveDaemon(
    options,
    baseEnv,
    fileKind,
    deps.resolvePackagedDaemon ?? ((resolveDeps) => defaultResolvePackagedDaemon(resolveDeps)),
  );
  const hostArguments = [
    'backend',
    'host',
    '--test',
    scenarioPath,
    '--manifest',
    resolve(manifestPath),
    backend.runtime === 'native-guest' ? '--guest' : '--lua',
    resolve(pluginSourceDir, backend.command),
    ...(backend.args.length > 0 ? ['--', ...backend.args] : []),
  ];
  const [commandName, ...commandArguments] = options.command ?? [];
  const tempDirs: string[] = [];
  const track = (dir: string): string => {
    tempDirs.push(dir);

    return dir;
  };
  // The first signal asks everything to stop; a second one means the user will not wait for the grace period.
  let signalCount = 0;
  let resolveSignal: () => void = () => undefined;
  let resolveEscalate: () => void = () => undefined;
  const signal = new Promise<'signal'>((resolveSignalPromise) => {
    resolveSignal = () => resolveSignalPromise('signal');
  });
  const escalation: Escalation = {
    promise: new Promise<'escalate'>((resolveEscalation) => {
      resolveEscalate = () => resolveEscalation('escalate');
    }),
    isSet: () => signalCount > 1,
  };
  let host: Watched | undefined;
  let unsubscribeExit: (() => void) | undefined;
  let unsubscribeShutdown: (() => void) | undefined;

  try {
    // Short prefixes keep the socket path under the Unix limit when tmpdir() is nested.
    const dataDir = track(makeTempDir('d-'));
    const runtimeDir = track(makeTempDir('r-'));
    const socketPath = join(runtimeDir, 'b.sock');
    const socketLength = Buffer.byteLength(socketPath);

    if (socketLength >= SOCKET_PATH_LIMIT) {
      throw new CliError(
        `${COMMAND_NAME}: the socket path ${socketPath} is ${socketLength} bytes; a Unix socket path must be under `
          + `${SOCKET_PATH_LIMIT}. Set TMPDIR to a shorter directory.`,
      );
    }

    // The test host reads its declarations from --manifest, so the daemon-only variables must not leak in.
    const env: NodeJS.ProcessEnv = {...baseEnv};

    delete env.MNDW_RCI_SESSION_SOCKET;
    delete env.MNDW_HOST_DECLARATIONS;
    Object.assign(
      env,
      {
        MNDW_BACKEND_SOCKET: socketPath,
        MNDW_BACKEND_PROTOCOL: String(backend.protocolVersion),
        MNDW_PLUGIN_ID: manifest.name,
        MNDW_PLUGIN_DIR: pluginSourceDir,
        MNDW_PLUGIN_DATA_DIR: dataDir,
        MNDW_PLUGIN_RUNTIME_DIR: runtimeDir,
      },
    );

    unsubscribeShutdown = subscribeShutdown(() => {
      signalCount += 1;

      if (signalCount === 1) {
        resolveSignal();
      } else {
        resolveEscalate();
      }
    });

    try {
      host = watch(spawn(daemon, hostArguments, {env, stdio: ['pipe', 'inherit', 'inherit']}));
    } catch (error) {
      throw new CliError(`${COMMAND_NAME}: could not start ${daemon}: ${(error as Error).message}`);
    }

    const startedHost = host;

    // The host's stdin is a pipe nothing writes to. Under --test the host exits at its EOF, which the kernel causes
    // when this process dies without unwinding (SIGKILL); `terminate` ends it on purpose first.
    // Last resort for an exit that does unwind through `process.exit`: SIGKILL the host.
    unsubscribeExit = subscribeExit(() => {
      if (!startedHost.isFinished()) {
        startedHost.child.kill('SIGKILL');
      }
    });

    const hostFinished = startedHost.finished.then((result) => ({host: result}));
    const hostExitCode = (result: Finished): number => result.code !== null && result.code !== 0 ? result.code : 1;

    // Ready: a connection to the socket succeeds.
    const ready = await waitReady({
      probe: () => probe(socketPath),
      host: startedHost,
      hostFinished,
      signal,
      isSignalled: () => signalCount > 0,
    });

    if (ready !== 'ready') {
      if (ready === 'host-exited') {
        const result = await startedHost.finished;

        if (result.error !== undefined) {
          throw new CliError(`${COMMAND_NAME}: could not start ${daemon}: ${result.error.message}`);
        }

        return hostExitCode(result);
      }

      if (ready === 'signal') {
        return 1;
      }

      throw new CliError(
        `${COMMAND_NAME}: the test host was not ready after ${READY_TIMEOUT_MS / 1_000} s `
          + `(no connection to ${socketPath})`,
      );
    }

    if (commandName === undefined) {
      write(`test host ready on ${socketPath}`);

      const outcome = await Promise.race([hostFinished, signal]);

      return outcome === 'signal' ? 0 : 1;
    }

    let command: Watched;

    try {
      command = watch(spawn(
        commandName,
        commandArguments,
        {
          env: {...env, MNDW_TEST_BACKEND_SOCKET: socketPath},
          stdio: 'inherit',
        },
      ));
    } catch (error) {
      throw new CliError(`${COMMAND_NAME}: could not run ${commandName}: ${(error as Error).message}`);
    }

    const commandFinished = command.finished.then((result) => ({command: result}));
    const outcome = await Promise.race([commandFinished, hostFinished, signal]);

    if (outcome === 'signal' || 'host' in outcome) {
      await terminate(command, escalation);

      return 1;
    }

    if (outcome.command.error !== undefined) {
      throw new CliError(`${COMMAND_NAME}: could not run ${commandName}: ${outcome.command.error.message}`);
    }

    return outcome.command.code ?? 1;
  } finally {
    // The listeners stay until the host is gone: a signal during the stop must escalate, not kill the CLI.
    try {
      if (host !== undefined) {
        await terminate(host, escalation);
      }
    } finally {
      unsubscribeShutdown?.();
      unsubscribeExit?.();

      for (const dir of [...tempDirs].reverse()) {
        try {
          removeDir(dir);
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
}
