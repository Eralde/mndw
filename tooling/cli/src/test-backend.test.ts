import {EventEmitter} from 'node:events';
import {type ChildProcess, execFileSync, spawn as spawnProcess} from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {CliError} from './errors.js';
import {type LoadedManifest} from './manifest.js';
import {type TestBackendChild, type TestBackendDeps, type TestBackendOptions, runTestBackend} from './test-backend.js';

const PLUGIN_DIR = '/plug';
const DAEMON = '/opt/mndwd';
const SCENARIO = '/scn/scenario.json';

type Backend = Record<string, unknown>;

function manifestWith(backend: Backend | undefined): LoadedManifest {
  return {manifest: {name: 'my-plugin', backend}, path: `${PLUGIN_DIR}/manifest.json`,
    warnings: []} as unknown as LoadedManifest;
}

const LUA_BACKEND: Backend = {
  kind: 'service',
  protocolVersion: 3,
  runtime: 'embedded-lua',
  command: 'backend/main.lua',
  routes: [],
};

class FakeChild extends EventEmitter implements TestBackendChild {
  public readonly pid = 4242;
  public readonly signals: NodeJS.Signals[] = [];
  public exited = false;
  /** Everything done to the child, in order: `stdin.end` and the signals. */
  public readonly events: string[] = [];
  /** Like a `stdio: 'pipe'` stdin: it can be ended and listened to, and nothing here can write to it. */
  public readonly stdin: {end(): void; on(event: 'error', listener: () => void): void} | null;

  constructor(private readonly exitOn: readonly NodeJS.Signals[], piped = false) {
    super();

    this.stdin = piped
      ? {
        end: () => {
          this.events.push('stdin.end');
        },
        on: () => undefined,
      }
      : null;
  }

  public kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    this.events.push(signal);

    if (this.exitOn.includes(signal)) {
      this.finish(null, signal);
    }

    return true;
  }

  public finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (!this.exited) {
      this.exited = true;

      this.emit('exit', code, signal);
    }
  }
}

interface Harness {
  readonly deps: TestBackendDeps;
  readonly spawn: ReturnType<typeof vi.fn>;
  readonly probe: ReturnType<typeof vi.fn>;
  readonly created: string[];
  readonly removed: string[];
  readonly output: string[];
  readonly children: FakeChild[];
  readonly shutdown: {fire(): void};
  readonly hostExitHooks: Array<() => void>;
  readonly subscriptions: {shutdown: number; exit: number};
  host(): FakeChild;
  command(): FakeChild;
}

interface HarnessOptions {
  readonly manifest?: LoadedManifest;
  readonly env?: NodeJS.ProcessEnv;
  readonly existing?: readonly string[];
  readonly hostExitOn?: readonly NodeJS.Signals[];
  readonly commandExitOn?: readonly NodeJS.Signals[];
  readonly probe?: () => Promise<boolean>;
  readonly tempRoot?: string;
  readonly resolvePackagedDaemon?: TestBackendDeps['resolvePackagedDaemon'];
  readonly spawnError?: Error;
  /** Emitted as an async 'error' event on the child with this index (0 host, 1 command), as spawn does on POSIX. */
  readonly asyncError?: {readonly child: 0 | 1; readonly error: Error};
  readonly directories?: readonly string[];
}

function harness(config: HarnessOptions = {}): Harness {
  const created: string[] = [];
  const removed: string[] = [];
  const output: string[] = [];
  const children: FakeChild[] = [];
  const shutdownHandlers = new Set<() => void>();
  const hostExitHooks: Array<() => void> = [];
  const subscriptions = {shutdown: 0, exit: 0};
  const directories = new Set(config.directories ?? []);
  const existing = new Set(config.existing ?? [DAEMON, SCENARIO]);
  const probe = vi.fn(config.probe ?? (() => Promise.resolve(true)));
  const spawn = vi.fn((_command: string, _args: readonly string[], _spawnOptions: unknown) => {
    if (config.spawnError !== undefined && children.length === 1) {
      throw config.spawnError;
    }

    const child = new FakeChild(
      children.length === 0 ? config.hostExitOn ?? ['SIGTERM', 'SIGKILL'] : config.commandExitOn ?? ['SIGTERM'],
      children.length === 0,
    );

    children.push(child);

    if (config.asyncError?.child === children.length - 1) {
      const {error} = config.asyncError;

      queueMicrotask(() => child.emit('error', error));
    }

    // A command with no explicit signal behavior is a quick one that succeeds; the others are driven by the test.
    if (children.length === 2 && config.commandExitOn === undefined && config.asyncError?.child !== 1) {
      queueMicrotask(() => child.finish(0));
    }

    return child;
  });
  const deps: TestBackendDeps = {
    readManifest: () => config.manifest ?? manifestWith(LUA_BACKEND),
    makeTempDir: (prefix) => {
      const dir = `${config.tempRoot ?? '/t'}/${prefix}${created.length}`;

      created.push(dir);

      return dir;
    },
    removeDir: (dir) => {
      removed.push(dir);
    },
    fileKind: (path) => directories.has(path) ? 'other' : existing.has(path) ? 'file' : 'missing',
    env: config.env ?? {PATH: '/bin', KEEP: 'yes'},
    spawn,
    probe,
    resolvePackagedDaemon: config.resolvePackagedDaemon ?? (() => '/pkg/bin/mndwd'),
    subscribeShutdown: (handler) => {
      shutdownHandlers.add(handler);

      subscriptions.shutdown += 1;

      return () => {
        shutdownHandlers.delete(handler);

        subscriptions.shutdown -= 1;
      };
    },
    subscribeExit: (handler) => {
      hostExitHooks.push(handler);

      subscriptions.exit += 1;

      return () => {
        subscriptions.exit -= 1;
      };
    },
    write: (line) => output.push(line),
  };

  return {
    deps,
    spawn,
    probe,
    created,
    removed,
    output,
    children,
    shutdown: {
      fire: () => {
        for (const handler of [...shutdownHandlers]) {
          handler();
        }
      },
    },
    hostExitHooks,
    subscriptions,
    host: () => children[0],
    command: () => children[1],
  };
}

function options(overrides: Partial<TestBackendOptions> = {}): TestBackendOptions {
  return {scenario: SCENARIO, daemonBinary: DAEMON, ...overrides};
}

async function flush(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    await Promise.resolve();
  }
}

describe('runTestBackend: host command line', () => {
  it('starts a lua host with the scenario, the manifest and the script', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    const [command, args] = h.spawn.mock.calls[0] as [string, string[]];

    expect(command).toBe(DAEMON);
    expect(args).toEqual([
      'backend',
      'host',
      '--test',
      SCENARIO,
      '--manifest',
      `${PLUGIN_DIR}/manifest.json`,
      '--lua',
      `${PLUGIN_DIR}/backend/main.lua`,
    ]);
  });

  it('starts a native guest with --guest and puts backend.args after --', async () => {
    const h = harness({
      manifest: manifestWith({
        ...LUA_BACKEND,
        runtime: 'native-guest',
        command: 'backend/prog',
        args: ['--fast', '-x'],
      }),
    });

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    const args = h.spawn.mock.calls[0]?.[1] as string[];

    expect(args.slice(-5)).toEqual(['--guest', `${PLUGIN_DIR}/backend/prog`, '--', '--fast', '-x']);
  });

  it('makes the scenario path absolute', async () => {
    const h = harness({existing: [DAEMON, resolve(process.cwd(), 'rel.json')]});

    await runTestBackend(PLUGIN_DIR, options({scenario: 'rel.json', command: ['true']}), h.deps);

    expect(h.spawn.mock.calls[0]?.[1]).toContain(resolve(process.cwd(), 'rel.json'));
  });

  it('fails before spawning when the scenario file does not exist', async () => {
    const h = harness({existing: [DAEMON]});

    await expect(runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)).rejects.toThrow(
      /scenario.*\/scn\/scenario\.json/,
    );
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.created).toEqual([]);
  });
});

describe('runTestBackend: environment', () => {
  it('adds the host variables to the parent environment and drops the daemon-only ones', async () => {
    const h = harness({
      env: {
        PATH: '/bin',
        KEEP: 'yes',
        MNDW_RCI_SESSION_SOCKET: '/x',
        MNDW_HOST_DECLARATIONS: '{}',
      },
    });

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    const env = (h.spawn.mock.calls[0]?.[2] as {env: NodeJS.ProcessEnv}).env;
    const [dataDir, runtimeDir] = h.created;

    expect(env).toEqual({
      PATH: '/bin',
      KEEP: 'yes',
      MNDW_BACKEND_SOCKET: `${runtimeDir}/b.sock`,
      MNDW_BACKEND_PROTOCOL: '3',
      MNDW_PLUGIN_ID: 'my-plugin',
      MNDW_PLUGIN_DIR: PLUGIN_DIR,
      MNDW_PLUGIN_DATA_DIR: dataDir,
      MNDW_PLUGIN_RUNTIME_DIR: runtimeDir,
    });
  });

  it('creates the temp dirs with short prefixes', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    for (const dir of h.created) {
      expect(dir.split('/').pop()?.length).toBeLessThanOrEqual(4);
    }
  });

  it('refuses a socket path of 100 bytes or more and names TMPDIR', async () => {
    const h = harness({tempRoot: `/${'x'.repeat(100)}`});

    await expect(runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)).rejects.toThrow(/TMPDIR/);
    expect(h.spawn).not.toHaveBeenCalled();
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('counts the socket path in bytes', async () => {
    // 'я' is two bytes: a path under 100 characters can still be over 100 bytes.
    const h = harness({tempRoot: `/${'я'.repeat(45)}`});

    await expect(runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)).rejects.toThrow(/TMPDIR/);
  });

  it('gives the command the same environment plus MNDW_TEST_BACKEND_SOCKET', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['node', '-e', 'x']}), h.deps);

    const [command, args, spawnOptions] = h.spawn.mock.calls[1] as [string, string[], {env: NodeJS.ProcessEnv}];
    const hostEnv = (h.spawn.mock.calls[0]?.[2] as {env: NodeJS.ProcessEnv}).env;

    expect(command).toBe('node');
    expect(args).toEqual(['-e', 'x']);
    expect(spawnOptions.env).toEqual({...hostEnv, MNDW_TEST_BACKEND_SOCKET: hostEnv.MNDW_BACKEND_SOCKET});
  });
});

describe('runTestBackend: the daemon binary', () => {
  it('prefers --daemon over MNDW_DAEMON_BINARY and the packaged binary', async () => {
    const h = harness({
      env: {MNDW_DAEMON_BINARY: '/env/mndwd'},
      existing: [DAEMON, '/env/mndwd', '/pkg/bin/mndwd', SCENARIO],
    });

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    expect(h.spawn.mock.calls[0]?.[0]).toBe(DAEMON);
  });

  it('uses MNDW_DAEMON_BINARY when --daemon is absent', async () => {
    const h = harness({env: {MNDW_DAEMON_BINARY: '/env/mndwd'}, existing: ['/env/mndwd', '/pkg/bin/mndwd', SCENARIO]});

    await runTestBackend(PLUGIN_DIR, options({daemonBinary: undefined, command: ['true']}), h.deps);

    expect(h.spawn.mock.calls[0]?.[0]).toBe('/env/mndwd');
  });

  it('uses the packaged binary last and passes its command name', async () => {
    const resolvePackaged = vi.fn(() => '/pkg/bin/mndwd');
    const h = harness({existing: ['/pkg/bin/mndwd', SCENARIO], resolvePackagedDaemon: resolvePackaged});

    await runTestBackend(PLUGIN_DIR, options({daemonBinary: undefined, command: ['true']}), h.deps);

    expect(h.spawn.mock.calls[0]?.[0]).toBe('/pkg/bin/mndwd');
    expect(resolvePackaged).toHaveBeenCalledWith({command: 'mndw test-backend'});
  });

  it('ignores an empty MNDW_DAEMON_BINARY', async () => {
    const h = harness({env: {MNDW_DAEMON_BINARY: ''}, existing: ['/pkg/bin/mndwd', SCENARIO]});

    await runTestBackend(PLUGIN_DIR, options({daemonBinary: undefined, command: ['true']}), h.deps);

    expect(h.spawn.mock.calls[0]?.[0]).toBe('/pkg/bin/mndwd');
  });

  it.each([
    ['--daemon', {daemonBinary: '/gone/mndwd'}, {}, '/gone/mndwd'],
    ['MNDW_DAEMON_BINARY', {daemonBinary: undefined}, {MNDW_DAEMON_BINARY: '/gone/env'}, '/gone/env'],
    ['packaged', {daemonBinary: undefined}, {}, '/pkg/bin/mndwd'],
  ])('names the path and the source of a missing binary (%s)', async (source, optionOverrides, env, path) => {
    const h = harness({env, existing: [SCENARIO]});
    const error: unknown = await runTestBackend(PLUGIN_DIR, options({...optionOverrides, command: ['true']}), h.deps)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toContain(path);
    expect((error as Error).message).toContain(source);
    expect((error as Error).message).toMatch(/^mndw test-backend: /);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.created).toEqual([]);
  });
});

describe('runTestBackend: the plugin', () => {
  it.each([
    ['no backend', undefined, /backend/],
    ['an exec backend', {kind: 'exec', routes: []}, /backend\.kind/],
    ['a service without a runtime', {...LUA_BACKEND, runtime: undefined}, /backend\.runtime/],
    ['a native-standalone service', {...LUA_BACKEND, runtime: 'native-standalone'}, /native-guest.*embedded-lua/],
  ])('refuses %s', async (_name, backend, message) => {
    const h = harness({manifest: manifestWith(backend as Backend | undefined)});
    const error: unknown = await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toMatch(message);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.created).toEqual([]);
  });
});

describe('runTestBackend: running a command', () => {
  it('passes the exit code of the command through and stops the host', async () => {
    const h = harness({commandExitOn: []});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

    await flush();
    expect(h.children).toHaveLength(2);
    h.command().finish(3);

    await expect(run).resolves.toBe(3);
    expect(h.host().signals).toEqual(['SIGTERM']);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('returns 0 for a command that succeeds', async () => {
    const h = harness({commandExitOn: []});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

    await flush();
    expect(h.children).toHaveLength(2);
    h.command().finish(0);

    await expect(run).resolves.toBe(0);
  });

  it('returns 1 when the command dies by a signal', async () => {
    const h = harness({commandExitOn: []});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

    await flush();
    expect(h.children).toHaveLength(2);
    h.command().finish(null, 'SIGSEGV');

    await expect(run).resolves.toBe(1);
  });

  it('throws a CliError naming the command when it cannot be started, and still stops the host', async () => {
    const h = harness({spawnError: new Error('spawn nope ENOENT')});

    await expect(runTestBackend(PLUGIN_DIR, options({command: ['nope']}), h.deps)).rejects.toThrow(/nope/);
    expect(h.host().signals).toEqual(['SIGTERM']);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('does not print the ready line', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);
    expect(h.output).toEqual([]);
  });

  it('kills the command and returns 1 when the host dies while the command runs', async () => {
    const h = harness({commandExitOn: ['SIGTERM']});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

    await flush();
    expect(h.children).toHaveLength(2);
    h.host().finish(9);

    await expect(run).resolves.toBe(1);
    expect(h.command().signals).toEqual(['SIGTERM']);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('kills the command and returns 1 on SIGINT, and stops the host', async () => {
    const h = harness({commandExitOn: ['SIGTERM']});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

    await flush();
    expect(h.children).toHaveLength(2);
    h.shutdown.fire();

    await expect(run).resolves.toBe(1);
    expect(h.command().signals).toEqual(['SIGTERM']);
    expect(h.host().signals).toEqual(['SIGTERM']);
  });
});

describe('runTestBackend: without a command', () => {
  it('prints the ready line and runs until a shutdown signal, then stops the host', async () => {
    const h = harness();
    const run = runTestBackend(PLUGIN_DIR, options(), h.deps);

    await flush();
    expect(h.output).toHaveLength(1);
    expect(h.output[0]).toBe(`test host ready on ${h.created[1]}/b.sock`);
    expect(h.host().signals).toEqual([]);

    h.shutdown.fire();

    await expect(run).resolves.toBe(0);
    expect(h.host().signals).toEqual(['SIGTERM']);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('returns 1 when the host dies on its own', async () => {
    const h = harness();
    const run = runTestBackend(PLUGIN_DIR, options(), h.deps);

    await flush();
    expect(h.output).toHaveLength(1);
    h.host().finish(2);

    await expect(run).resolves.toBe(1);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });
});

describe('runTestBackend: readiness', () => {
  it('prints nothing of its own and exits with the host code when the host exits first', async () => {
    const h = harness({probe: () => Promise.resolve(false)});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    await flush();
    h.host().finish(7);

    await expect(run).resolves.toBe(7);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it.each([[0], [null]])('returns 1 when the host exits before ready with %s', async (code) => {
    const h = harness({probe: () => Promise.resolve(false)});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    await flush();
    h.host().finish(code, code === null ? 'SIGKILL' : null);

    await expect(run).resolves.toBe(1);
  });

  it('streams the host stderr to its own stderr', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    expect((h.spawn.mock.calls[0]?.[2] as {stdio: unknown}).stdio).toEqual(['pipe', 'inherit', 'inherit']);
    expect((h.spawn.mock.calls[1]?.[2] as {stdio: unknown}).stdio).toBe('inherit');
  });

  describe('with fake timers', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('stops the host and throws a CliError after 10 s without a connection', async () => {
      const h = harness({probe: () => Promise.resolve(false)});
      const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);
      const assertion = expect(run).rejects.toThrow(/not ready after 10 s/);

      await vi.advanceTimersByTimeAsync(9_900);
      expect(h.host().signals).toEqual([]);

      await vi.advanceTimersByTimeAsync(200);
      await assertion;
      await run.catch((error: unknown) => expect(error).toBeInstanceOf(CliError));
      expect(h.host().signals).toEqual(['SIGTERM']);
      expect(h.spawn).toHaveBeenCalledTimes(1);
      expect([...h.removed].sort()).toEqual([...h.created].sort());
    });

    it('sends SIGKILL when the host ignores SIGTERM for 5 s', async () => {
      const h = harness({hostExitOn: ['SIGKILL'], commandExitOn: []});
      const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

      await vi.advanceTimersByTimeAsync(0);
      await flush();
      expect(h.children).toHaveLength(2);
      h.command().finish(0);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.host().signals).toEqual(['SIGTERM']);

      await vi.advanceTimersByTimeAsync(4_900);
      expect(h.host().signals).toEqual(['SIGTERM']);
      expect(h.removed).toEqual([]);

      await vi.advanceTimersByTimeAsync(200);
      await expect(run).resolves.toBe(0);
      expect(h.host().signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect([...h.removed].sort()).toEqual([...h.created].sort());
    });

    it('does not send SIGKILL to a host that exits on SIGTERM', async () => {
      const h = harness();
      const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

      await vi.advanceTimersByTimeAsync(10_000);
      await run;
      expect(h.host().signals).toEqual(['SIGTERM']);
    });
  });
});

describe('runTestBackend: the default file check', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  function realFiles(): {dir: string; file: string; scenario: string} {
    const dir = mkdtempSync(join(tmpdir(), 'tb-kind-'));
    const file = join(dir, 'mndwd');
    const scenario = join(dir, 'scenario.json');

    dirs.push(dir);
    writeFileSync(file, '');
    writeFileSync(scenario, '{}');

    return {dir, file, scenario};
  }

  it.each([
    ['a directory', (files: ReturnType<typeof realFiles>) => files.dir, /not a file/],
    ['a missing path', (files: ReturnType<typeof realFiles>) => join(files.dir, 'gone'), /not found/],
  ])('refuses %s as --daemon, on the real file system', async (_name, pick, message) => {
    const files = realFiles();
    const h = harness();

    await expect(
      runTestBackend(
        PLUGIN_DIR,
        {scenario: files.scenario, daemonBinary: pick(files), command: ['true']},
        {
          ...h.deps,
          fileKind: undefined,
        },
      ),
    ).rejects.toThrow(message);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('accepts a regular file as --daemon and as the scenario', async () => {
    const files = realFiles();
    const h = harness();

    await runTestBackend(
      PLUGIN_DIR,
      {scenario: files.scenario, daemonBinary: files.file, command: ['true']},
      {
        ...h.deps,
        fileKind: undefined,
      },
    );
    expect(h.spawn.mock.calls[0]?.[0]).toBe(files.file);
  });
});

describe('runTestBackend: the stdin lifeline', () => {
  it('gives the host a piped stdin, never writes to it, and ends it before the first signal', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    expect((h.spawn.mock.calls[0]?.[2] as {stdio: unknown}).stdio).toEqual(['pipe', 'inherit', 'inherit']);
    expect(h.host().events).toEqual(['stdin.end', 'SIGTERM']);
    expect(h.command().events).toEqual([]);
  });

  it('ends the host stdin when the host ignores SIGTERM too, before escalating', async () => {
    vi.useFakeTimers();

    try {
      const h = harness({hostExitOn: ['SIGKILL']});
      const run = runTestBackend(PLUGIN_DIR, options(), h.deps);

      await vi.advanceTimersByTimeAsync(0);
      h.shutdown.fire();
      await vi.advanceTimersByTimeAsync(5_100);
      await run;

      expect(h.host().events).toEqual(['stdin.end', 'SIGTERM', 'SIGKILL']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not touch the stdin of a host that has already exited', async () => {
    const h = harness({probe: () => Promise.resolve(false)});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    await flush();
    h.host().finish(7);
    await run;

    expect(h.host().events).toEqual([]);
  });
});

describe('runTestBackend: leaving nothing behind', () => {
  it('kills the host when the CLI process exits without going through the normal path', async () => {
    const h = harness();
    const run = runTestBackend(PLUGIN_DIR, options(), h.deps);

    await flush();
    expect(h.output).toHaveLength(1);
    expect(h.hostExitHooks).toHaveLength(1);

    h.hostExitHooks[0]?.();
    expect(h.host().signals).toEqual(['SIGKILL']);

    h.shutdown.fire();
    await run;
  });

  it('removes the temp dirs when the host cannot be started', async () => {
    const h = harness();

    h.spawn.mockImplementationOnce(() => {
      throw new Error('spawn EACCES');
    });

    await expect(runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)).rejects.toThrow(CliError);
    expect(h.created).toHaveLength(2);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });
});

describe('runTestBackend: failures that arrive as async events and signals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the command and stops the host when the command fails to spawn asynchronously', async () => {
    const h = harness({asyncError: {child: 1, error: new Error('spawn nope ENOENT')}});
    const error: unknown = await runTestBackend(PLUGIN_DIR, options({command: ['nope']}), h.deps)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toBe('mndw test-backend: could not run nope: spawn nope ENOENT');
    expect(h.host().signals).toEqual(['SIGTERM']);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('names the daemon when the host fails to spawn asynchronously', async () => {
    const h = harness({asyncError: {child: 0, error: new Error('spawn /opt/mndwd EACCES')}, probe: () =>
      Promise.resolve(false)});
    const error: unknown = await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toBe('mndw test-backend: could not start /opt/mndwd: spawn /opt/mndwd EACCES');
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('returns 1 within one poll when a signal arrives before the host is ready', async () => {
    const h = harness({probe: () => Promise.resolve(false)});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);
    let result: number | undefined;

    void run.then((code) => {
      result = code;
    });
    await vi.advanceTimersByTimeAsync(120);
    expect(result).toBeUndefined();

    h.shutdown.fire();
    await vi.advanceTimersByTimeAsync(60);

    expect(result).toBe(1);
    expect(h.host().signals).toEqual(['SIGTERM']);
    expect(h.spawn).toHaveBeenCalledTimes(1);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('SIGKILLs the host at once on a second signal while it is being stopped', async () => {
    const h = harness({hostExitOn: ['SIGKILL']});
    const run = runTestBackend(PLUGIN_DIR, options(), h.deps);

    await vi.advanceTimersByTimeAsync(0);
    h.shutdown.fire();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.host().signals).toEqual(['SIGTERM']);

    h.shutdown.fire();
    await expect(run).resolves.toBe(0);
    expect(h.host().signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('SIGKILLs the command and the host at once on a second signal in command mode', async () => {
    const h = harness({hostExitOn: ['SIGKILL'], commandExitOn: ['SIGKILL']});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['check']}), h.deps);

    await vi.advanceTimersByTimeAsync(0);
    expect(h.children).toHaveLength(2);
    h.shutdown.fire();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.command().signals).toEqual(['SIGTERM']);

    h.shutdown.fire();
    await expect(run).resolves.toBe(1);
    expect(h.command().signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(h.host().signals).toContain('SIGKILL');
    expect([...h.removed].sort()).toEqual([...h.created].sort());
  });

  it('keeps listening for signals until the host is gone, then unsubscribes', async () => {
    const h = harness({hostExitOn: ['SIGKILL']});
    const run = runTestBackend(PLUGIN_DIR, options(), h.deps);

    await vi.advanceTimersByTimeAsync(0);
    expect(h.subscriptions).toEqual({shutdown: 1, exit: 1});
    h.shutdown.fire();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.subscriptions).toEqual({shutdown: 1, exit: 1});

    await vi.advanceTimersByTimeAsync(5_000);
    await run;
    expect(h.subscriptions).toEqual({shutdown: 0, exit: 0});
  });

  it('polls until the socket accepts a connection', async () => {
    let attempts = 0;
    const h = harness({probe: () => Promise.resolve(++attempts >= 3)});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    await vi.advanceTimersByTimeAsync(200);
    await run;

    expect(h.probe).toHaveBeenCalledTimes(3);
    expect(h.probe).toHaveBeenCalledWith(`${h.created[1]}/b.sock`);
  });
});

describe('runTestBackend: limits and the files it is given', () => {
  // The socket is `<root>/r-1/b.sock`: 11 bytes after the root.
  it.each([
    [88, 99, 'accepted'],
    [89, 100, 'refused'],
  ])('a socket path of %i+11=%i bytes is %s', async (rootLength, _total, verdict) => {
    const h = harness({tempRoot: `/${'x'.repeat(rootLength - 1)}`});
    const run = runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);

    if (verdict === 'accepted') {
      await expect(run).resolves.toBe(0);
    } else {
      await expect(run).rejects.toThrow(/TMPDIR/);
    }
  });

  it('unsubscribes from signals and process exit after a normal run', async () => {
    const h = harness();

    await runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps);
    expect(h.subscriptions).toEqual({shutdown: 0, exit: 0});
  });

  it.each([
    ['--daemon', {daemonBinary: '/build'}, {}],
    ['MNDW_DAEMON_BINARY', {daemonBinary: undefined}, {MNDW_DAEMON_BINARY: '/build'}],
  ])('refuses a directory given as the binary (%s)', async (source, optionOverrides, env) => {
    const h = harness({env, directories: ['/build'], existing: [SCENARIO]});
    const error: unknown = await runTestBackend(PLUGIN_DIR, options({...optionOverrides, command: ['true']}), h.deps)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(CliError);
    expect((error as Error).message).toContain('not a file');
    expect((error as Error).message).toContain('/build');
    expect((error as Error).message).toContain(source);
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('refuses a directory given as the scenario', async () => {
    const h = harness({directories: [SCENARIO]});

    await expect(runTestBackend(PLUGIN_DIR, options({command: ['true']}), h.deps)).rejects.toThrow(/not a file/);
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

describe('mndw test-backend with a fake daemon', () => {
  const CLI = resolve(import.meta.dirname, 'index.ts');
  const CLI_ROOT = resolve(import.meta.dirname, '..');
  // The CLI starts through `node --import tsx`, which transforms its sources on every cold start; on a loaded CI
  // runner that start alone took close to 10 s. These limits only end a hung run: a passing run never waits for them.
  const CLI_START_LIMIT_MS = 30_000;
  const CLI_RUN_LIMIT_MS = CLI_START_LIMIT_MS + 10_000;
  const TEST_LIMIT_MS = CLI_RUN_LIMIT_MS + 5_000;
  const spawned: ChildProcess[] = [];
  let root = '';
  let record = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tb-e2e-'));
    record = join(root, 'record.json');
  });

  afterEach(() => {
    for (const child of spawned.splice(0)) {
      child.kill('SIGKILL');
    }

    // A failing run must not leave the fake daemon behind: it would hold its socket until its own timer fires.
    try {
      const {pid} = JSON.parse(readFileSync(record, 'utf8')) as {pid: number};

      process.kill(pid, 'SIGKILL');
    } catch {
      // No record, or the daemon is already gone.
    }

    rmSync(root, {recursive: true, force: true});
  });

  function fixture(): {pluginDir: string; daemon: string; scenario: string} {
    const pluginDir = join(root, 'plugin');
    const daemon = join(root, 'fake-mndwd');
    const scenario = join(root, 'scenario.json');

    mkdirSync(join(pluginDir, 'src'), {recursive: true});
    mkdirSync(join(pluginDir, 'backend'));
    writeFileSync(join(pluginDir, 'src/index.ts'), 'export {}');
    writeFileSync(join(pluginDir, 'backend/main.lua'), '-- script');
    writeFileSync(scenario, '{}');
    writeFileSync(
      join(pluginDir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        name: 'e2e-plugin',
        version: '0.1.0',
        type: 'page',
        label: 'E2E',
        route: '/e2e',
        entry: 'index.js',
        backend: {
          kind: 'service',
          protocolVersion: 1,
          runtime: 'embedded-lua',
          command: 'backend/main.lua',
          routes: [{id: 'r', transport: 'http', method: 'GET', path: 'r'}],
        },
      }),
    );
    // The fake daemon records its argv, environment and pid, listens on the socket, exits on SIGTERM, and gives up
    // by itself after 20 s so that a broken run cannot leave it behind for long.
    writeFileSync(
      daemon,
      `#!/usr/bin/env node
const fs = require('node:fs');
const net = require('node:net');
const stdinStat = fs.fstatSync(0);
const stdinKind = stdinStat.isFIFO() ? 'fifo' : stdinStat.isSocket() ? 'socket' : 'other';
fs.writeFileSync(process.env.TB_RECORD, JSON.stringify({argv: process.argv.slice(2), env: process.env, pid: process.pid, stdinKind}));
const server = net.createServer((socket) => {
  const opened = Date.now();
  socket.on('error', () => undefined).resume();
  socket.on('close', () => fs.appendFileSync(process.env.TB_RECORD + '.conn', (Date.now() - opened) + '\\n'));
});
server.listen(process.env.MNDW_BACKEND_SOCKET);
let sigtermAt;
const stop = (why) => () => {
  fs.writeFileSync(process.env.TB_RECORD + '.exit', why);
  server.close(() => process.exit(0));
};
const stamp = (name, at = Date.now()) => fs.writeFileSync(process.env.TB_RECORD + '.' + name, String(at));
const stopOnStdin = () => {
  stamp('stdin-at');

  // The harness reads the SIGTERM stamp too. A host that ignores SIGTERM can see EOF before the signal callback
  // runs, so wait for it (the CLI sends the signal right after EOF) instead of racing the exit.
  if (process.env.TB_IGNORE_SIGTERM && sigtermAt === undefined) {
    const limit = Date.now() + 1000;
    const waitForSigterm = () => {
      if (sigtermAt !== undefined || Date.now() >= limit) {
        stop('stdin')();
        return;
      }

      setTimeout(waitForSigterm, 5);
    };

    waitForSigterm();

    return;
  }

  stop('stdin')();
};
const onSigterm = () => {
  sigtermAt = Date.now();
  stamp('sigterm-at', sigtermAt);
};
process.on('SIGTERM', process.env.TB_IGNORE_SIGTERM ? onSigterm : stop('sigterm'));
process.stdin.on('end', stopOnStdin);
process.stdin.on('error', stopOnStdin);
process.stdin.resume();
setTimeout(() => process.exit(9), 20000);
`,
    );
    chmodSync(daemon, 0o755);

    return {pluginDir, daemon, scenario};
  }

  interface Run {
    readonly child: ChildProcess;
    readonly output: () => {stdout: string; stderr: string};
    readonly closed: Promise<number | null>;
    /** Resolves at the child's `exit`, which does not wait for output pipes an orphan may still hold open. */
    readonly exited: Promise<void>;
    waitForStdout(text: string): Promise<void>;
  }

  /** Starts the CLI itself (not through the tsx wrapper), so that a signal sent to it reaches the CLI. */
  function runCli(args: string[], extraEnv: NodeJS.ProcessEnv = {}, holdStdin = false): Run {
    // A FIFO opened for reading and writing never reaches EOF, and the test lets go of it right after the spawn. So
    // when the CLI dies, nothing closes this stdin for a host that inherited it: only the lifeline can stop the host.
    // (A pipe made by spawn would reach EOF in the test process when the CLI dies, and hide a missing lifeline.)
    let stdin: number | 'pipe' = 'pipe';

    if (holdStdin) {
      const fifo = join(root, 'cli-stdin');

      execFileSync('mkfifo', [fifo]);

      stdin = openSync(fifo, 'r+');
    }

    const child = spawnProcess(
      process.execPath,
      ['--import', 'tsx', CLI, ...args],
      {
        stdio: [stdin, 'pipe', 'pipe'],
        cwd: CLI_ROOT,
        env: {...process.env, TMPDIR: root, TB_RECORD: record, ...extraEnv},
      },
    );

    if (typeof stdin === 'number') {
      closeSync(stdin);
    }

    let stdout = '';
    let stderr = '';
    const watchers = new Set<() => void>();

    spawned.push(child);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on(
      'data',
      (chunk: string) => {
        stdout += chunk;

        watchers.forEach((notify) => notify());
      },
    );
    child.stderr?.on(
      'data',
      (chunk: string) => {
        stderr += chunk;
      },
    );

    const closed = new Promise<number | null>((resolveClosed) => {
      const limit = setTimeout(() => child.kill('SIGKILL'), CLI_RUN_LIMIT_MS);

      child.once(
        'close',
        (status) => {
          clearTimeout(limit);
          resolveClosed(status);
        },
      );
    });

    const exited = new Promise<void>((resolveExited) => {
      child.once('exit', () => resolveExited());
    });

    return {
      child,
      closed,
      exited,
      output: () => ({stdout, stderr}),
      waitForStdout: (text) =>
        new Promise<void>((resolveWait, rejectWait) => {
          const limit = setTimeout(
            () => rejectWait(new Error(`no "${text}" in stdout: ${stdout} ${stderr}`)),
            CLI_START_LIMIT_MS,
          );
          const check = (): void => {
            if (stdout.includes(text)) {
              clearTimeout(limit);
              watchers.delete(check);
              resolveWait();
            }
          };

          watchers.add(check);
          check();
        }),
    };
  }

  async function waitUntil(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 100 && !condition(); attempt += 1) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }

    expect(condition()).toBe(true);
  }

  function recorded(): {argv: string[]; env: Record<string, string>; pid: number; stdinKind: string} {
    return JSON.parse(readFileSync(record, 'utf8')) as ReturnType<typeof recorded>;
  }

  it('starts the host, runs the command, passes its exit code and leaves no host behind', async () => {
    const {pluginDir, daemon, scenario} = fixture();
    const script = 'const s=require("net").connect(process.env.MNDW_TEST_BACKEND_SOCKET,()=>{s.end();process.exit(3)});'
      + 's.on("error",()=>process.exit(4))';
    const run = runCli([
      'test-backend',
      pluginDir,
      '--scenario',
      scenario,
      '--daemon',
      daemon,
      '--',
      'node',
      '-e',
      script,
    ]);
    const status = await run.closed;

    expect(run.output().stderr).toBe('');
    expect(status).toBe(3);

    const info = recorded();

    expect(info.argv).toEqual([
      'backend',
      'host',
      '--test',
      scenario,
      '--manifest',
      join(pluginDir, 'manifest.json'),
      '--lua',
      join(pluginDir, 'backend/main.lua'),
    ]);
    expect(info.env.MNDW_PLUGIN_ID).toBe('e2e-plugin');
    expect(info.env.MNDW_PLUGIN_DIR).toBe(pluginDir);
    expect(info.env.MNDW_BACKEND_PROTOCOL).toBe('1');
    expect(() => process.kill(info.pid, 0)).toThrow(/ESRCH/);
    expect(existsSync(info.env.MNDW_BACKEND_SOCKET ?? '')).toBe(false);
    expect(existsSync(info.env.MNDW_PLUGIN_RUNTIME_DIR ?? '')).toBe(false);
    expect(existsSync(info.env.MNDW_PLUGIN_DATA_DIR ?? '')).toBe(false);
  }, TEST_LIMIT_MS);

  it(
    'without a command, stops the host and removes its files on SIGTERM, with the real signal and probe wiring',
    async () => {
      const {pluginDir, daemon, scenario} = fixture();
      const run = runCli(['test-backend', pluginDir, '--scenario', scenario, '--daemon', daemon]);

      await run.waitForStdout('test host ready on ');
      // The probe connects before the fake daemon accepts; stopping it earlier would drop the connection unseen.
      await waitUntil(() => existsSync(`${record}.conn`));
      run.child.kill('SIGTERM');

      const status = await run.closed;
      const info = recorded();

      expect(run.output().stderr).toBe('');
      expect(status).toBe(0);
      expect(run.output().stdout).toBe(`test host ready on ${info.env.MNDW_BACKEND_SOCKET}\n`);

      // The probe must hang up as soon as it has connected, not hold the host's accept loop until a timeout.
      const [probeLifetime = Number.POSITIVE_INFINITY] = readFileSync(`${record}.conn`, 'utf8').split('\n')
        .map(Number);

      expect(probeLifetime).toBeLessThan(500);
      expect(() => process.kill(info.pid, 0)).toThrow(/ESRCH/);
      expect(existsSync(info.env.MNDW_BACKEND_SOCKET ?? '')).toBe(false);
      expect(existsSync(info.env.MNDW_PLUGIN_RUNTIME_DIR ?? '')).toBe(false);
      expect(existsSync(info.env.MNDW_PLUGIN_DATA_DIR ?? '')).toBe(false);
    },
    TEST_LIMIT_MS,
  );

  it('ends the host stdin at stop: a host that ignores SIGTERM still exits, through the pipe', async () => {
    const {pluginDir, daemon, scenario} = fixture();
    const run = runCli(
      ['test-backend', pluginDir, '--scenario', scenario, '--daemon', daemon],
      {
        TB_IGNORE_SIGTERM: '1',
      },
    );

    await run.waitForStdout('test host ready on ');
    await waitUntil(() => existsSync(`${record}.conn`));
    run.child.kill('SIGTERM');

    expect(await run.closed).toBe(0);
    // The fake host writes this file only from its stdin 'end' handler: SIGTERM is a no-op under TB_IGNORE_SIGTERM
    // and SIGKILL cannot run code, so 'stdin' proves the host went on EOF, not on the 5 s SIGKILL grace period.
    expect(readFileSync(`${record}.exit`, 'utf8')).toBe('stdin');

    // The two stamps come from the fake's own clock, and the CLI sends both back to back, with no process start in
    // between. A loaded runner cannot stretch that gap; an EOF only after the grace period would.
    const sigtermAt = Number(readFileSync(`${record}.sigterm-at`, 'utf8'));
    const stdinAt = Number(readFileSync(`${record}.stdin-at`, 'utf8'));

    expect(Math.abs(stdinAt - sigtermAt)).toBeLessThan(2_500);
    expect(['fifo', 'socket']).toContain(recorded().stdinKind);
    expect(() => process.kill(recorded().pid, 0)).toThrow(/ESRCH/);
  }, TEST_LIMIT_MS);

  it('the host exits by itself when the CLI is SIGKILLed', async () => {
    const {pluginDir, daemon, scenario} = fixture();
    const run = runCli(['test-backend', pluginDir, '--scenario', scenario, '--daemon', daemon], {}, true);

    await run.waitForStdout('test host ready on ');
    run.child.kill('SIGKILL');
    await run.exited;
    await waitUntil(() => {
      try {
        process.kill(recorded().pid, 0);

        return false;
      } catch {
        return true;
      }
    });
    expect(readFileSync(`${record}.exit`, 'utf8')).toBe('stdin');
  }, TEST_LIMIT_MS);
});
