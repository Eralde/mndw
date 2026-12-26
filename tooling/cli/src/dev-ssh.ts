import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir as osTmpdir} from 'node:os';
import {join} from 'node:path';

import {CliError} from './errors.js';

/** The variable through which the dev daemon, and from it each plugin's host, learns the SSH target. */
export const DEV_EXEC_SSH_ENV = 'MNDW_DEV_EXEC_SSH';

/**
 * The longest control socket path that works everywhere: macOS holds 104 bytes in a socket address, with the
 * terminating NUL, and OpenSSH first binds the master to the path plus a 17-byte random suffix, then renames it.
 */
export const MAX_CONTROL_PATH_BYTES = 104 - 1 - 17;

/** A connection attempt that gets no answer gives up after this many seconds instead of TCP's minute or more. */
const CONNECT_TIMEOUT_SECONDS = 10;

/** After ssh exits, the time its stderr gets to finish; a master left in the background must not hold the CLI. */
const STDERR_GRACE_MS = 1_000;

export type SshRun = (args: readonly string[]) => Promise<{status: number | null; stderr: string; error?: Error}>;

export interface SshMasterDeps {
  readonly run?: SshRun;
  readonly tmpdir?: () => string;
  readonly makeDir?: (prefix: string) => string;
  readonly removeDir?: (dir: string) => void;
}

export interface SshRecord {
  readonly program: string;
  readonly dir: string;
}

/** One OpenSSH master connection for a dev session. */
export interface SshMaster {
  readonly controlPath: string;
  /** The value of {@link DEV_EXEC_SSH_ENV}: the target, the control socket and, with `--record`, what to record. */
  setting(record?: SshRecord): string;
  /** Ends the master connection and removes its socket directory. Safe to call twice. */
  close(): Promise<void>;
}

const runSsh: SshRun = (args) => {
  return new Promise((resolveRun) => {
    const child = spawn('ssh', [...args], {stdio: ['ignore', 'ignore', 'pipe']});
    let stderr = '';
    let status: number | null = null;
    let settled = false;
    const settle = (error?: Error): void => {
      if (!settled) {
        settled = true;

        child.stderr.destroy();
        resolveRun({status, stderr, error});
      }
    };

    child.stderr.setEncoding('utf8');
    child.stderr.on(
      'data',
      (chunk: string) => {
        stderr += chunk;
      },
    );
    child.on('error', settle);
    child.on('close', () => settle());
    child.on(
      'exit',
      (code) => {
        status = code;

        setTimeout(() => settle(), STDERR_GRACE_MS).unref();
      },
    );
  });
};

/**
 * Takes a trailing `:port` off `user@host:port` when it is a 16-bit number, as the daemon's remote runner does; any
 * other target stays whole, so both sides send ssh the same destination.
 */
function splitTarget(target: string): {destination: string; port?: string} {
  const match = /^([^:]+):(\d+)$/.exec(target);

  if (match?.[1] === undefined || match[2] === undefined || Number(match[2]) > 65_535) {
    return {destination: target};
  }

  return {destination: match[1], port: match[2]};
}

/**
 * Makes the control socket's directory right under TMPDIR, not under the session's directories, so that the path
 * stays short; a path that is still too long stops the command and names TMPDIR.
 */
function controlSocketDir(deps: SshMasterDeps, removeDir: (dir: string) => void): string {
  const dir = (deps.makeDir ?? mkdtempSync)(join((deps.tmpdir ?? osTmpdir)(), 'mndw-ssh-'));
  const controlPath = join(dir, 'm');
  const length = Buffer.byteLength(controlPath);

  if (length > MAX_CONTROL_PATH_BYTES) {
    removeDir(dir);

    throw new CliError(
      `mndw dev --ssh: the SSH control socket path ${controlPath} is ${length} bytes; a Unix socket allows `
        + `${MAX_CONTROL_PATH_BYTES} here. Set TMPDIR to a shorter directory, for example TMPDIR=/tmp.`,
    );
  }

  return dir;
}

/**
 * Opens the master connection of `mndw dev --ssh <user@router[:port]>` and runs `true` through it. Without a working
 * key it stops here, before anything else starts: BatchMode never asks for a password.
 */
export async function openSshMaster(target: string, deps: SshMasterDeps = {}): Promise<SshMaster> {
  const run = deps.run ?? runSsh;
  const removeDir = deps.removeDir ?? ((dir: string) => rmSync(dir, {recursive: true, force: true}));

  if (target === '' || target.startsWith('-') || /\s/.test(target)) {
    throw new CliError(`mndw dev --ssh: "${target}" is not an SSH destination; give user@router or user@router:port`);
  }

  const {destination, port} = splitTarget(target);
  const portArgs = port === undefined ? [] : ['-p', port];
  const dir = controlSocketDir(deps, removeDir);
  const controlPath = join(dir, 'm');

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }

    closed = true;

    try {
      await run(['-S', controlPath, '-O', 'exit', ...portArgs, destination]);
    } finally {
      removeDir(dir);
    }
  };

  const masterOptions = [
    'ControlMaster=yes',
    'ControlPersist=yes',
    'BatchMode=yes',
    `ConnectTimeout=${CONNECT_TIMEOUT_SECONDS}`,
  ];
  const check = await run([
    ...masterOptions.flatMap((option) => ['-o', option]),
    '-S',
    controlPath,
    ...portArgs,
    destination,
    'true',
  ]);

  if (check.status !== 0) {
    if (check.error !== undefined) {
      removeDir(dir);

      throw new CliError(`mndw dev --ssh needs an OpenSSH client on PATH: ${check.error.message}`);
    }

    await close().catch(() => undefined);

    const message = check.stderr.trim() || `ssh exited with code ${check.status ?? 'unknown'}`;

    throw new CliError(
      `mndw dev --ssh: could not run a command on ${target}: ${message}\n`
        + 'mndw dev --ssh needs key-based SSH access to the router; it never asks for a password.',
    );
  }

  return {
    controlPath,
    setting: (record) => JSON.stringify({target, control: controlPath, ...(record === undefined ? {} : {record})}),
    close,
  };
}
