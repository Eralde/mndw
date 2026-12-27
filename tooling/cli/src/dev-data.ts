import {
  type Stats,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {createHash, randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {basename, dirname, join, resolve} from 'node:path';

import {CliError} from './errors.js';

interface DevDataLockOwner {
  readonly cliPid: number;
  readonly daemonPid?: number;
  readonly phase?: 'starting' | 'running';
  readonly tempDirs?: readonly string[];
  readonly token: string;
}

export interface DevDataSession {
  readonly dataDir: string;
  addTemporaryDir(path: string): void;
  setDaemonPid(pid: number): void;
  markReady(): void;
  release(): void;
}

function parseDevDataLock(value: string): DevDataLockOwner | undefined {
  try {
    const parsed: unknown = JSON.parse(value);

    if (typeof parsed !== 'object' || parsed === null || !('token' in parsed) || typeof parsed.token !== 'string') {
      return undefined;
    }

    const cliPid = 'cliPid' in parsed && typeof parsed.cliPid === 'number'
      ? parsed.cliPid
      : 'pid' in parsed && typeof parsed.pid === 'number'
      ? parsed.pid
      : undefined;

    if (cliPid === undefined || !Number.isInteger(cliPid) || cliPid <= 0) {
      return undefined;
    }

    const daemonPid = 'daemonPid' in parsed
        && typeof parsed.daemonPid === 'number'
        && Number.isInteger(parsed.daemonPid)
        && parsed.daemonPid > 0
      ? parsed.daemonPid
      : undefined;
    const phase = 'phase' in parsed && (parsed.phase === 'starting' || parsed.phase === 'running')
      ? parsed.phase
      : undefined;
    const tempDirs = 'tempDirs' in parsed && Array.isArray(parsed.tempDirs)
        && parsed.tempDirs.every((path) => typeof path === 'string')
      ? parsed.tempDirs
      : undefined;

    return {cliPid, daemonPid, phase, tempDirs, token: parsed.token};
  } catch {
    return undefined;
  }
}

function processIsRunning(pid: number | undefined): boolean {
  if (pid === undefined) {
    return false;
  }

  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function removeOrphanedTemporaryDirs(owner: DevDataLockOwner | undefined): void {
  if (owner?.tempDirs === undefined) {
    return;
  }

  let temporaryRoot: string;

  try {
    temporaryRoot = realpathSync.native(tmpdir());
  } catch {
    return;
  }

  const ownedPrefixes = ['d-', 'mndw-dev-builtin-', 'mndw-dev-rci-state-', 'mndw-dev-rci-key-'];

  for (const path of owner.tempDirs) {
    const candidate = resolve(path);
    const name = basename(candidate);

    if (!ownedPrefixes.some((prefix) => name.startsWith(prefix))) {
      continue;
    }

    try {
      if (realpathSync.native(dirname(candidate)) !== temporaryRoot) {
        continue;
      }

      const stat = lstatSync(candidate);

      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        continue;
      }

      rmSync(candidate, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
    } catch {
      // Stale temporary data must not prevent a plugin from starting.
    }
  }
}

function notLockFileError(lockPath: string): CliError {
  return new CliError(`mndw dev: ${lockPath} is not a lock file of mndw dev. Delete it and try again.`);
}

function inspectLock(lockPath: string): {owner?: DevDataLockOwner; stat?: ReturnType<typeof lstatSync>} {
  try {
    const stat = lstatSync(lockPath);

    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw notLockFileError(lockPath);
    }

    return {owner: parseDevDataLock(readFileSync(lockPath, 'utf8')), stat};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }

    throw error;
  }
}

function activeLockError(lockPath: string, owner: DevDataLockOwner): CliError {
  if (processIsRunning(owner.cliPid)) {
    if (owner.phase === 'starting') {
      return new CliError(
        `mndw dev: another mndw dev is starting for this plugin (process ${owner.cliPid}). `
          + `Wait a moment and try again. If that process is not mndw dev, delete ${lockPath} and try again.`,
      );
    }

    return new CliError(
      `mndw dev: this plugin is already running in another mndw dev (process ${owner.cliPid}). Stop it first. `
        + `If that process is not mndw dev, delete ${lockPath} and try again.`,
    );
  }

  if (processIsRunning(owner.daemonPid)) {
    return new CliError(
      `mndw dev: a server from an earlier mndw dev still runs for this plugin (process ${owner.daemonPid}). `
        + 'Stop it and try again.',
    );
  }

  return new CliError('mndw dev: another mndw dev is starting for this plugin. Try again.');
}

function replaceStaleLock(lockPath: string, oldOwner: DevDataLockOwner, token: string): boolean {
  const oldTokenHash = createHash('sha256').update(oldOwner.token)
    .digest('hex')
    .slice(0, 24);
  const takeoverPath = `${lockPath}.${oldTokenHash}`;
  const temporaryPath = `${takeoverPath}.${token}.tmp`;
  let ownsTakeover = false;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      writeFileSync(
        temporaryPath,
        `${JSON.stringify({cliPid: process.pid, phase: 'starting', token})}\n`,
        {flag: 'wx', mode: 0o600},
      );
      linkSync(temporaryPath, takeoverPath);

      ownsTakeover = true;

      break;
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw cleanupError;
        }
      }

      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }

      const helperOwner = inspectLock(takeoverPath).owner;

      if (helperOwner === undefined || !processIsRunning(helperOwner.cliPid)) {
        try {
          unlinkSync(takeoverPath);
        } catch (cleanupError) {
          if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw cleanupError;
          }
        }

        continue;
      }

      throw new CliError('mndw dev: another mndw dev is starting for this plugin. Try again.');
    }
  }

  if (!ownsTakeover) {
    throw new CliError('mndw dev: another mndw dev is starting for this plugin. Try again.');
  }

  try {
    const current = inspectLock(lockPath).owner;

    if (current?.token !== oldOwner.token || inspectLock(takeoverPath).owner?.token !== token) {
      return false;
    }

    renameSync(takeoverPath, lockPath);

    return true;
  } finally {
    for (const path of [takeoverPath, temporaryPath]) {
      unlinkIfPresent(path);
    }
  }
}

function claimDevDataLock(lockPath: string, token: string): DevDataLockOwner | undefined {
  const contents = `${JSON.stringify({cliPid: process.pid, phase: 'starting', token})}\n`;
  const temporaryPath = `${lockPath}.${token}.tmp`;
  let created = false;

  try {
    writeFileSync(temporaryPath, contents, {flag: 'wx', mode: 0o600});
    linkSync(temporaryPath, lockPath);

    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  } finally {
    unlinkIfPresent(temporaryPath);
  }

  if (created) {
    return undefined;
  }

  const current = inspectLock(lockPath);

  if (
    current.owner === undefined || processIsRunning(current.owner.cliPid) || processIsRunning(current.owner.daemonPid)
  ) {
    throw current.owner === undefined
      ? notLockFileError(lockPath)
      : activeLockError(lockPath, current.owner);
  }

  if (!replaceStaleLock(lockPath, current.owner, token)) {
    throw new CliError('mndw dev: another mndw dev is starting for this plugin. Try again.');
  }

  return current.owner;
}

function writeLock(lockPath: string, owner: DevDataLockOwner): void {
  const temporaryPath = `${lockPath}.${owner.token}.update`;

  writeFileSync(temporaryPath, `${JSON.stringify(owner)}\n`, {flag: 'wx', mode: 0o600});
  renameSync(temporaryPath, lockPath);
}

function checkDataFolderStat(dataDir: string, dataStat: Pick<Stats, 'isDirectory' | 'isSymbolicLink'>): void {
  if (dataStat.isSymbolicLink()) {
    throw new CliError(
      `mndw dev: ${dataDir} is a symbolic link. mndw dev needs a real folder there: delete the link and try again.`,
    );
  }

  if (!dataStat.isDirectory()) {
    throw new CliError(`mndw dev: ${dataDir} is not a folder. Delete or rename it and try again.`);
  }
}

function verifyDataFolder(dataDir: string): void {
  checkDataFolderStat(dataDir, lstatSync(dataDir));
}

function removeDataContents(dataDir: string, lockPath: string): void {
  verifyDataFolder(dataDir);

  for (const entry of readdirSync(dataDir)) {
    const entryPath = join(dataDir, entry);

    if (entryPath !== lockPath) {
      rmSync(entryPath, {recursive: true, maxRetries: 10, retryDelay: 100});
    }
  }
}

function ensureDevDataDirectory(pluginRoot: string): string {
  const dataDir = join(pluginRoot, '.dev-data');
  let dataStat: ReturnType<typeof lstatSync> | undefined;

  try {
    dataStat = lstatSync(dataDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }

  if (dataStat === undefined) {
    mkdirSync(dataDir, {mode: 0o700});
  } else {
    checkDataFolderStat(dataDir, dataStat);
  }

  verifyDataFolder(dataDir);

  return dataDir;
}

/** Locks one plugin's private persistent data before a fresh start can remove its contents. */
export function acquireDevDataSession(pluginDir: string, fresh = false): DevDataSession {
  const pluginRoot = realpathSync.native(resolve(pluginDir));
  const dataDir = ensureDevDataDirectory(pluginRoot);
  const lockPath = join(dataDir, '.lock');
  const token = randomUUID();

  const tokenContents: DevDataLockOwner = {cliPid: process.pid, phase: 'starting', token};

  const previousOwner = claimDevDataLock(lockPath, token);

  removeOrphanedTemporaryDirs(previousOwner);

  let daemonPid: number | undefined;
  let phase: 'starting' | 'running' = 'starting';
  const temporaryDirs: string[] = [];
  const writeCurrentLock = (): void => {
    writeLock(lockPath, {...tokenContents, daemonPid, phase, tempDirs: temporaryDirs});
  };
  const release = (): void => {
    const owner = inspectLock(lockPath).owner;

    if (owner?.token === token) {
      unlinkSync(lockPath);
    }
  };

  try {
    verifyDataFolder(dataDir);

    if (fresh) {
      removeDataContents(dataDir, lockPath);
    }

    const ignorePath = join(dataDir, '.gitignore');

    rmSync(ignorePath, {recursive: true, force: true, maxRetries: 10, retryDelay: 100});
    writeFileSync(ignorePath, '*\n', {flag: 'wx'});

    return {
      dataDir,
      addTemporaryDir: (path) => {
        temporaryDirs.push(path);

        writeCurrentLock();
      },
      setDaemonPid: (nextDaemonPid) => {
        daemonPid = nextDaemonPid;

        writeCurrentLock();
      },
      markReady: () => {
        phase = 'running';

        writeCurrentLock();
      },
      release,
    };
  } catch (error) {
    release();

    throw error;
  }
}

export function stateBackupNames(dataDir: string): ReadonlySet<string> {
  if (!existsSync(dataDir)) {
    return new Set();
  }

  return new Set(readdirSync(dataDir).filter((entry) => entry.startsWith('state.json.bak-')));
}

export function warnAboutNewStateBackup(
  dataDir: string,
  previousBackups: ReadonlySet<string>,
  warn: (message: string) => void = console.warn,
): void {
  const backup = [...stateBackupNames(dataDir)].find((entry) => !previousBackups.has(entry));

  if (backup !== undefined) {
    warn(
      `[mndw dev] The saved settings could not be read, so this run starts with default ones. The old file is kept as ${backup}. To delete all saved data, use --fresh.`,
    );
  }
}
