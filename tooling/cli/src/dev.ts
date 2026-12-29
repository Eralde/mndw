import {existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import crossSpawn from 'cross-spawn';
import {CliError} from './errors.js';
import {restartService as defaultRestartService} from './dev-reload.js';
import {type DevHostLauncher, type DevSessionDeps, runDevSession} from './dev-session.js';
import {type DevDataSession, acquireDevDataSession, stateBackupNames, warnAboutNewStateBackup} from './dev-data.js';
import {resolvePackagedDaemon} from './daemon-binary.js';
import {DEV_EXEC_SSH_ENV, type SshMaster, openSshMaster as defaultOpenSshMaster} from './dev-ssh.js';
import {type GoBuildSpawn, buildGoBackend} from './go-backend-build.js';
import {cliPackageRoot} from './cli-package-root.js';
import {normalizeDeviceAddress} from './device-address.js';
import {detectFramework} from './framework.js';
import {type LoadedManifest, readManifest} from './manifest.js';
import {type BackendLanguage, readPluginPackage} from './plugin-package.js';
import {iconDevWarnings} from './plugin-icon.js';
import {resolvePluginDir} from './paths.js';
import {startPluginDevServer} from './dev-server/start.js';
import {
  readBackendBuildLanguage,
  runBuildBackendCommand as defaultRunBackendBuildCommand,
} from './backend-build-run.js';
import {type BuildOutcome, type WatchBuildOptions, type WatchHandle, watchAndBuild} from './watch.js';
import {createBackendWatchPolicy, isNativeBackendLanguage} from './watch-policy.js';

export interface DevOptions {
  /** Path to a prebuilt `mndwd` binary; required outside a source checkout. */
  readonly daemonBinary?: string;
  /** Listen/serve port for the local daemon (default 9090). */
  readonly port?: number;
  /** Forwarded to the host as `MNDW_HOST_DEVICE` (the Keenetic device to proxy `/rci`,`/auth` to). */
  readonly hostDevice?: string;
  /** Preferred CLI spelling for the device URL. */
  readonly addr?: string;
  /** Port of the local UI server, the prebuilt host's or the workspace host's (default 5173). */
  readonly uiPort?: number;
  /** Hidden switch for exercising the bundled dev host inside a source checkout. */
  readonly prebuiltHost?: boolean;
  /** Clear this plugin's persistent local development state before starting. */
  readonly fresh?: boolean;
  /** `user@router[:port]`: run the backend's system programs on the router over one SSH connection. */
  readonly ssh?: string;
  /** With `ssh`, save every run of this program as a scenario in the plugin's `test/scenarios/`. */
  readonly record?: string;
}

/** Injectable boundaries so the supervisor is unit-testable without real processes or fs. */
export interface DevDeps {
  readManifest?: (pluginDir: string) => LoadedManifest;
  makeTempDir?: (prefix: string) => string;
  symlinkDir?: (target: string, linkPath: string) => void;
  removeDir?: (dir: string) => void;
  findDaemonPackageDir?: () => string | null;
  resolvePackagedDaemon?: () => string;
  fileExists?: (path: string) => boolean;
  buildGoBackend?: (pluginSourceDir: string) => GoBuildResult;
  runBackendBuildCommand?: typeof defaultRunBackendBuildCommand;
  repoRoot?: string;
  watchBackend?: (options: WatchBuildOptions<GoBuildResult>) => WatchHandle;
  restartService?: typeof defaultRestartService;
  env?: NodeJS.ProcessEnv;
  session?: DevSessionDeps;
  platform?: NodeJS.Platform;
  cliPackageRoot?: () => string;
  launchHost?: DevHostLauncher;
  openSshMaster?: (target: string) => Promise<SshMaster>;
  acquireDevData?: (pluginDir: string, fresh: boolean) => DevDataSession;
}

/** Outcome of a Go backend build attempt. */
export interface GoBuildResult {
  readonly success: boolean;
  readonly skipped: boolean;
  readonly error?: string;
}

export interface DaemonLaunch {
  readonly command: string;
  readonly args: string[];
  readonly cwd?: string;
}

/**
 * Decides how to launch the daemon: `go run ./cmd/mndwd` in a source checkout, otherwise an
 * an installed platform binary or explicit `--daemon <mndwd-binary>` outside a source checkout.
 */
export function resolveDaemonLaunch(
  daemonArgs: string[],
  options: DevOptions,
  ctx: {
    daemonPackageDir: string | null;
    binaryExists: (path: string) => boolean;
    resolvePackagedDaemon?: () => string;
  },
): DaemonLaunch {
  if (options.daemonBinary !== undefined) {
    if (!ctx.binaryExists(options.daemonBinary)) {
      throw new CliError(`mndw dev: --daemon binary not found: ${options.daemonBinary}`);
    }

    return {command: options.daemonBinary, args: daemonArgs};
  }

  if (ctx.daemonPackageDir !== null) {
    return {command: 'go', args: ['run', './cmd/mndwd', ...daemonArgs], cwd: ctx.daemonPackageDir};
  }

  return {command: (ctx.resolvePackagedDaemon ?? resolvePackagedDaemon)(), args: daemonArgs};
}

/** Locates `daemon/mndwd` relative to this file, or null outside a source checkout. */
function defaultFindDaemonPackageDir(): string | null {
  const daemonDir = resolve(cliPackageRoot(), '..', '..', 'daemon', 'mndwd');

  return existsSync(join(daemonDir, 'go.mod')) ? daemonDir : null;
}

export function defaultSymlinkDir(
  platform: NodeJS.Platform,
  link: typeof symlinkSync = symlinkSync,
): (target: string, linkPath: string) => void {
  return (target, linkPath) => link(target, linkPath, platform === 'win32' ? 'junction' : 'dir');
}

function prebuiltHostLauncher(
  pluginDir: string,
  hostBundleDir: string,
  port: number,
  framework: ReturnType<typeof detectFramework>,
): DevHostLauncher {
  return (env) => {
    let serverHandle: Awaited<ReturnType<typeof startPluginDevServer>> | undefined;
    let resolveExit: (code: number | null) => void = () => undefined;
    let closing = false;
    const exited = new Promise<number | null>((resolveExitPromise) => {
      resolveExit = resolveExitPromise;
    });
    const starting = startPluginDevServer({
      pluginDir,
      hostBundleDir,
      port,
      deviceUrl: env.MNDW_HOST_DEVICE,
      daemonUrl: env.MNDW_DAEMON ?? 'http://127.0.0.1:9090',
      framework,
    }).then(async (handle) => {
      serverHandle = handle;

      if (closing) {
        await handle.close();
        resolveExit(0);
      }

      return handle;
    })
      .catch((error: unknown) => {
        resolveExit(1);
        throw error;
      });

    void starting.catch(() => undefined);

    return {
      exited,
      reload: () => serverHandle?.reload(),
      close: async () => {
        closing = true;

        try {
          const handle = await starting;

          await handle.close();
        } catch {
          // Startup failure is reported through `exited`; cleanup remains best-effort.
        }

        resolveExit(0);
      },
    };
  };
}

/**
 * Builds every command under a plugin's Go backend before daemon launch. Skips plugins without
 * a `backend/go.mod` or `backend/cmd` directory. Returns a result indicating success, skip, or failure.
 */
const defaultGoBuildSpawn: GoBuildSpawn = (command, args, options) => {
  return crossSpawn.sync(command, args, {cwd: options.cwd, env: options.env, stdio: 'inherit'});
};

export interface BackendWatchOptions {
  readonly manifest: LoadedManifest['manifest'];
  readonly pluginSourceDir: string;
  readonly pluginName: string;
  readonly daemonUrl: string;
  readonly backendLanguage?: BackendLanguage;
}

export interface BackendWatchDeps {
  readonly buildBackend?: (pluginSourceDir: string) => GoBuildResult;
  readonly watchBackend?: (options: WatchBuildOptions<GoBuildResult>) => WatchHandle;
  readonly restartService?: typeof defaultRestartService;
  readonly touchSentinel?: () => void;
  readonly fetch?: typeof fetch;
}

/**
 * What to watch for one backend. The shared policy keeps CLI and repository dev filtering consistent.
 */
function backendWatch(options: BackendWatchOptions): {paths: string[]; accept: (changedPath: string) => boolean} {
  const backend = options.manifest.backend;

  if (backend === undefined) {
    return {paths: [], accept: () => false};
  }

  const backendDir = join(options.pluginSourceDir, 'backend');
  const commands = new Set(
    (backend.kind === 'service' ? [backend.command] : backend.routes.map((route) => route.command))
      .map((command) => resolve(options.pluginSourceDir, command)),
  );
  const packageMetadata = readPluginPackage(options.pluginSourceDir);
  const hasBackendBuildScript = packageMetadata?.mndw?.backendBuildScript !== undefined;
  const policy = createBackendWatchPolicy({
    backendDir,
    commands: [...commands],
    runtime: backend.kind === 'service' ? backend.runtime : undefined,
    language: options.backendLanguage,
    backendBinaryName: hasBackendBuildScript ? packageMetadata?.mndw?.backend?.binaryName : undefined,
  });

  return {paths: policy.paths, accept: (changedPath) => policy.accepts(changedPath)};
}

function closedWatchHandle(): WatchHandle {
  return {onChange: () => undefined, close: () => Promise.resolve()};
}

/** Watches one plugin's declared backend sources and signals only after its artifact is live. */
export function watchPluginBackend(options: BackendWatchOptions, deps: BackendWatchDeps = {}): WatchHandle {
  if (options.manifest.backend === undefined) {
    return closedWatchHandle();
  }

  const buildBackend = deps.buildBackend ?? defaultBuildGoBackend;
  const watchBackend = deps.watchBackend ?? watchAndBuild;
  const restart = deps.restartService ?? defaultRestartService;
  const touchSentinel = deps.touchSentinel ?? (() => undefined);
  const fetchImpl = deps.fetch ?? fetch;
  const {paths, accept} = backendWatch(options);
  const backend: WatchBuildOptions<GoBuildResult> = {
    paths,
    accept,
    build: () =>
      Promise.resolve(buildBackend(options.pluginSourceDir)).then((result) => {
        if (!result.success) {
          throw new CliError(`mndw dev: backend rebuild failed: ${result.error ?? 'unknown error'}`);
        }

        return result;
      }),
    onResult: async (result: BuildOutcome<GoBuildResult>, context) => {
      if (!result.ok) {
        console.error(`[mndw dev] Backend rebuild failed: ${result.error.message}`);

        return;
      }

      if (!context.isCurrent()) {
        return;
      }

      if (options.manifest.backend?.kind === 'service') {
        const restarted = await restart(
          {
            daemonUrl: options.daemonUrl,
            pluginName: options.pluginName,
            timeoutMs: 5_000,
          },
          {fetch: fetchImpl},
        );

        if (!context.isCurrent()) {
          return;
        }

        if (!restarted) {
          console.error(`[mndw dev] Service restart failed for ${options.pluginName}; keeping last reload suppressed`);

          return;
        }
      }

      if (context.isCurrent()) {
        touchSentinel();
      }
    },
  };

  return watchBackend(backend);
}

export function defaultBuildGoBackend(
  pluginSourceDir: string,
  runBuild: GoBuildSpawn = defaultGoBuildSpawn,
): GoBuildResult {
  const backendDir = join(pluginSourceDir, 'backend');
  const goModPath = join(backendDir, 'go.mod');
  const cmdDir = join(backendDir, 'cmd');

  if (!existsSync(goModPath) || !existsSync(cmdDir)) {
    return {success: true, skipped: true};
  }

  const commandNames = readdirSync(cmdDir, {withFileTypes: true})
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  if (commandNames.length === 0) {
    return {success: true, skipped: true};
  }

  try {
    for (const commandName of commandNames) {
      buildGoBackend({
        plugin: basename(resolve(pluginSourceDir)),
        backendDir,
        binaryName: commandName,
        entryPackage: `./cmd/${commandName}`,
        spawn: runBuild,
      });
    }
  } catch (error) {
    return {success: false, skipped: false, error: error instanceof Error ? error.message : String(error)};
  }

  return {success: true, skipped: false};
}

function configuredBackendLanguage(pluginSourceDir: string): BackendLanguage | undefined {
  const packagePath = join(pluginSourceDir, 'package.json');

  return existsSync(packagePath) ? readBackendBuildLanguage(pluginSourceDir) : undefined;
}

/** Builds native backends without LTO during local iteration; release entry points keep the default on. */
export function defaultBuildBackend(
  pluginSourceDir: string,
  backendLanguage: BackendLanguage | undefined,
  runNativeBuild: typeof defaultRunBackendBuildCommand = defaultRunBackendBuildCommand,
): GoBuildResult {
  if (isNativeBackendLanguage(backendLanguage)) {
    try {
      runNativeBuild({pluginDir: pluginSourceDir, args: [], lto: false});

      return {success: true, skipped: false};
    } catch (error) {
      return {success: false, skipped: false, error: error instanceof Error ? error.message : String(error)};
    }
  }

  return defaultBuildGoBackend(pluginSourceDir);
}

const STARTUP_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

interface StartupSignals {
  stopIfSignaled(): void;
  release(): void;
}

/**
 * Keeps a signal from ending the CLI at once before the session takes over shutdown, and until the SSH master is
 * closed after it: the `finally` of {@link runDev} must still close the master and remove the temp dirs. The
 * terminal's Ctrl-C also reaches a foreground ssh or go build, which then fail; a signal that reached only the CLI
 * stops it before the daemon starts.
 */
function holdStartupSignals(): StartupSignals {
  let received: NodeJS.Signals | undefined;
  const listener = (signal: NodeJS.Signals): void => {
    received ??= signal;
  };

  for (const signal of STARTUP_SIGNALS) {
    process.on(signal, listener);
  }

  return {
    stopIfSignaled: () => {
      if (received !== undefined) {
        throw new CliError(`mndw dev: stopped by ${received} during startup`);
      }
    },
    release: () => {
      for (const signal of STARTUP_SIGNALS) {
        process.off(signal, listener);
      }
    },
  };
}

/** Whether the manifest's `exec:` entry lets the plugin start `program` by name. */
function execDeclares(manifest: LoadedManifest['manifest'], program: string): boolean {
  const exec = (manifest.capabilities ?? []).find((capability) => capability.startsWith('exec:'));
  const names = exec?.slice('exec:'.length).split(',') ?? [];

  return names.includes(program) || names.includes('*');
}

/**
 * Launches a full local development environment for one plugin: an isolated `mndwd --dev`
 * (serving the plugin's backend from a temp builtin root symlinked to its source) plus the
 * Vite host in sandbox mode (loading the plugin directly from source with HMR). Validates the
 * plugin first, preserves its dev data, tears both children down and removes only its own temp dirs on a shutdown
 * signal or either child exiting, and never copies source (symlink failure is fatal).
 */
export async function runDev(pluginDir: string, options: DevOptions = {}, deps: DevDeps = {}): Promise<void> {
  const repoRoot = deps.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const platform = deps.platform ?? process.platform;
  const loadManifest = deps.readManifest ?? readManifest;
  const makeTempDir = deps.makeTempDir ?? ((prefix) => mkdtempSync(join(tmpdir(), prefix)));
  const symlinkDir = deps.symlinkDir ?? defaultSymlinkDir(platform);
  const removeDir = deps.removeDir ?? ((dir) => rmSync(dir, {recursive: true, force: true}));
  const findDaemonPackageDir = deps.findDaemonPackageDir ?? defaultFindDaemonPackageDir;
  const fileExists = deps.fileExists ?? existsSync;
  const baseEnv = deps.env ?? process.env;

  // Validate before launching anything so a bad plugin fails fast with no side effects.
  const {manifest} = loadManifest(pluginDir);
  const pluginSourceDir = resolvePluginDir(pluginDir);
  const backendLanguage = manifest.backend === undefined ? undefined : configuredBackendLanguage(pluginSourceDir);
  const nativeBackend = isNativeBackendLanguage(backendLanguage);

  if (platform === 'win32' && manifest.backend !== undefined && !nativeBackend) {
    throw new CliError(
      'mndw dev: plugins with a backend need WSL on Windows. Open a WSL terminal and run mndw dev there.',
    );
  }

  if (options.record !== undefined && options.ssh === undefined) {
    throw new CliError('mndw dev: --record needs --ssh: it saves runs of a program on the router');
  }

  if (options.record !== undefined && (options.record === '' || options.record.includes('/'))) {
    throw new CliError(
      `mndw dev: --record takes a program name as the plugin declares it in exec:, not "${options.record}"`,
    );
  }

  if (options.record !== undefined && !execDeclares(manifest, options.record)) {
    console.warn(`[mndw dev] --record ${options.record}: the manifest's exec: does not declare it, so it never starts`);
  }

  for (const warning of iconDevWarnings(pluginSourceDir, manifest)) {
    console.warn(`[mndw dev] ${warning}`);
  }

  const skipNativeBuild = nativeBackend && platform !== 'linux';

  if (skipNativeBuild) {
    const languageName = backendLanguage === 'nim' ? 'Nim' : backendLanguage === 'cpp' ? 'C++' : 'C';

    console.warn(
      `[mndw dev] Native ${languageName} backend is not built on ${platform}; skipping backend builds. `
        + 'The frontend will still run.',
    );
  }

  const buildBackend = skipNativeBuild
    ? (): GoBuildResult => ({success: true, skipped: true})
    : deps.buildGoBackend
      ?? ((sourceDir: string) => defaultBuildBackend(sourceDir, backendLanguage, deps.runBackendBuildCommand));

  const pluginName = manifest.name;
  const framework = detectFramework(pluginSourceDir);
  const requestedDevice = options.addr ?? options.hostDevice;
  const hostDevice = requestedDevice === undefined
    ? baseEnv.MNDW_HOST_DEVICE
    : normalizeDeviceAddress(requestedDevice);
  const daemonPackageDir = findDaemonPackageDir();
  let launchHost = deps.launchHost;

  if (options.prebuiltHost === true || daemonPackageDir === null) {
    const hostBundleDir = join((deps.cliPackageRoot ?? cliPackageRoot)(), 'host-dev');

    if (!fileExists(join(hostBundleDir, 'index.html'))) {
      throw new CliError(
        `mndw dev: prebuilt host not found at ${hostBundleDir}; run pnpm --filter @mndw/cli build:host-dev`,
      );
    }

    launchHost ??= prebuiltHostLauncher(pluginSourceDir, hostBundleDir, options.uiPort ?? 5173, framework);
  }

  const port = options.port ?? 9090;
  const listen = `127.0.0.1:${port}`;
  const daemonUrl = `http://127.0.0.1:${port}`;
  const dataSession = (deps.acquireDevData ?? acquireDevDataSession)(pluginSourceDir, options.fresh === true);
  const dataDir = dataSession.dataDir;
  const previousBackups = stateBackupNames(dataDir);

  const tempDirs: string[] = [];
  const track = (dir: string): string => {
    tempDirs.push(dir);
    dataSession.addTemporaryDir(dir);

    return dir;
  };
  const cleanupDirs = (): void => {
    for (const dir of [...tempDirs].reverse()) {
      try {
        removeDir(dir);
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  const startupSignals = holdStartupSignals();
  let sshMaster: SshMaster | undefined;

  try {
    console.log(`[mndw dev] Data is kept in ${dataDir}`);

    if (options.fresh === true) {
      console.log('[mndw dev] Deleted the data of earlier runs (--fresh)');
    }

    // Opened before anything else starts, so a router that refuses the key stops the command with nothing to undo.
    sshMaster = options.ssh === undefined
      ? undefined
      : await (deps.openSshMaster ?? defaultOpenSshMaster)(options.ssh);

    startupSignals.stopIfSignaled();

    const daemonEnv: Record<string, string> = {};

    if (sshMaster !== undefined) {
      const record = options.record === undefined
        ? undefined
        : {program: options.record, dir: join(pluginSourceDir, 'test', 'scenarios')};

      daemonEnv[DEV_EXEC_SSH_ENV] = sshMaster.setting(record);

      console.log(`[mndw dev] Running system programs on ${options.ssh ?? ''} over SSH`);

      if (record !== undefined) {
        console.log(`[mndw dev] Recording runs of ${record.program} to ${record.dir}`);
      }
    }

    // The CLI owns this variable: one left in the shell must not send programs to a router without --ssh.
    const sessionEnv = {...baseEnv};

    delete sessionEnv[DEV_EXEC_SSH_ENV];

    const builtinDir = track(makeTempDir('mndw-dev-builtin-'));
    // Keep daemon-owned Unix socket paths below macOS's pathname limit when tmpdir() is nested.
    const runtimeDir = track(makeTempDir('d-'));
    const rciSessionStateDir = track(makeTempDir('mndw-dev-rci-state-'));
    const rciSessionKeyDir = track(makeTempDir('mndw-dev-rci-key-'));
    const userDir = join(dataDir, 'user-plugins');

    mkdirSync(userDir, {recursive: true});

    // Expose plugin to daemon as builtin via directory symlink to its source.
    try {
      symlinkDir(pluginSourceDir, join(builtinDir, pluginName));
    } catch (err) {
      throw new CliError(
        `mndw dev could not symlink the plugin into a temporary builtin root: ${(err as Error).message}. `
          + 'Symlinks are required (source is never copied).',
      );
    }

    // Build backend (if present) before daemon launch so service commands find their binaries.
    const buildResult = buildBackend(pluginSourceDir);

    if (!buildResult.success) {
      throw new CliError(`mndw dev: backend build failed: ${buildResult.error ?? 'unknown error'}`);
    }

    if (!buildResult.skipped) {
      console.log('[mndw dev] Built backend');
    }

    startupSignals.stopIfSignaled();

    const launch = resolveDaemonLaunch(
      [],
      options,
      {
        daemonPackageDir,
        binaryExists: fileExists,
        resolvePackagedDaemon: deps.resolvePackagedDaemon,
      },
    );

    let pluginIsDisabled = false;
    const isReady = (payload: unknown): boolean => {
      if (typeof payload !== 'object' || payload === null || !('plugins' in payload)) {
        return false;
      }

      if (!Array.isArray(payload.plugins)) {
        return false;
      }

      const plugin = payload.plugins.find((entry: unknown) => {
        return typeof entry === 'object' && entry !== null && 'name' in entry && entry.name === pluginName;
      });

      if (plugin === undefined) {
        return false;
      }

      pluginIsDisabled = typeof plugin === 'object'
        && plugin !== null
        && (plugin as {readonly enabled?: unknown}).enabled === false;

      return true;
    };

    await runDevSession(
      {
        repoRoot,
        daemon: launch,
        listen,
        daemonUrl,
        builtinDir,
        dataDir,
        runtimeDir,
        userDir,
        rciSessionStateDir,
        rciSessionKeyDir,
        onDaemonSpawn: (daemonPid) => dataSession.setDaemonPid(daemonPid),
        env: sessionEnv,
        daemonEnv,
        hostDevice,
        sandboxPlugin: pluginSourceDir,
        uiPort: options.uiPort,
        launchHost,
        isReady,
        onDaemonReady: () => {
          dataSession.markReady();
          warnAboutNewStateBackup(dataDir, previousBackups);

          if (pluginIsDisabled) {
            console.warn(
              `[mndw dev] ${pluginName} is switched off since an earlier run. Switch it on in Settings → Plugins, or use --fresh to delete all saved data.`,
            );
          }
        },
        createWatcher: ({daemonUrl: watcherDaemonUrl, touchSentinel}) => {
          return watchPluginBackend(
            {
              manifest: skipNativeBuild ? {...manifest, backend: undefined} : manifest,
              pluginSourceDir,
              pluginName,
              daemonUrl: watcherDaemonUrl,
              backendLanguage,
            },
            {
              buildBackend,
              touchSentinel,
              fetch: deps.session?.fetch,
              restartService: deps.restartService,
              watchBackend: deps.watchBackend,
            },
          );
        },
      },
      deps.session,
    );
  } finally {
    cleanupDirs();

    // The session is over: the master is not reused or reconnected.
    try {
      dataSession.release();
    } finally {
      try {
        await sshMaster?.close();
      } finally {
        startupSignals.release();
      }
    }
  }
}
