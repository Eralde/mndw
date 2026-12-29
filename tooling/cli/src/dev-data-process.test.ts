import {type ChildProcess, spawn as spawnProcess} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {build} from 'esbuild';
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest';

import {acquireDevDataSession} from './dev-data.js';

interface Worker {
  readonly child: ChildProcess;
  output: string;
  readonly exited: Promise<{code: number | null; signal: NodeJS.Signals | null}>;
}

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const workerSource = `
import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const [dataModulePath, sessionModulePath, pluginDir, mode, markerPath] = process.argv.slice(1);
const {acquireDevDataSession} = await import(pathToFileURL(dataModulePath).href);
let session;
try {
  session = acquireDevDataSession(pluginDir);
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\\n');
  process.exit(2);
}
const tempDirs = process.env.MNDW_DEV_TEST_TEMP_DIRS;
if (tempDirs !== undefined) {
  for (const path of JSON.parse(tempDirs)) session.addTemporaryDir(path);
}
const daemonSource = String.raw\`
  import fs from 'node:fs';
  const mode = process.argv[1];
  if (mode === 'normal') {
    fs.writeFileSync(process.argv[2], 'started');
    setTimeout(() => process.exit(0), 100);
  } else if (mode === 'ignore') {
    process.on('SIGTERM', () => {});
    fs.writeFileSync(process.argv[2], 'started');
    setInterval(() => {}, 1000);
  } else {
    process.on('SIGTERM', () => setTimeout(() => process.exit(0), 700));
    fs.writeFileSync(process.argv[2], 'started');
    setInterval(() => {}, 1000);
  }
\`;

if (mode === 'acquire-only') {
  const daemon = spawn(process.execPath, ['-e', daemonSource, 'ignore', markerPath], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
  });
  if (daemon.pid === undefined) throw new Error('daemon did not get a process id');
  session.setDaemonPid(daemon.pid);
  while (!existsSync(markerPath)) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  process.stdout.write('READY ' + daemon.pid + '\\n');
  process.stdin.on('data', () => {
    const daemonExited = new Promise((resolveExit) => daemon.once('exit', resolveExit));
    if (process.platform !== 'win32') process.kill(-daemon.pid, 'SIGKILL');
    else daemon.kill('SIGKILL');
    void daemonExited.then(() => {
      session.release();
      process.stdout.write('DONE\\n', () => process.exit(0));
    });
  });
} else {
  const {runDevSession} = await import(pathToFileURL(sessionModulePath).href);
  let daemonPid;
  try {
    await runDevSession({
      repoRoot: process.cwd(),
      daemon: {command: process.execPath, args: ['-e', daemonSource, mode, markerPath]},
      listen: '127.0.0.1:19092',
      daemonUrl: 'http://127.0.0.1:19092',
      builtinDir: pluginDir,
      dataDir: session.dataDir,
      runtimeDir: pluginDir + '/runtime',
      userDir: session.dataDir + '/user-plugins',
      rciSessionStateDir: pluginDir + '/rci-state',
      rciSessionKeyDir: pluginDir + '/rci-key',
      env: process.env,
      onDaemonSpawn: (pid) => {
        daemonPid = pid;
        session.setDaemonPid(pid);
        process.stdout.write('DAEMON ' + pid + '\\n');
      },
      isReady: () => true,
      onDaemonReady: () => {
        session.markReady();
        process.stdout.write('READY ' + daemonPid + '\\n');
      },
      createWatcher: () => ({onChange: () => {}, close: async () => {}}),
      launchHost: () => ({exited: new Promise(() => {}), reload: () => {}, close: async () => {}}),
    }, {
      fetch: async () => {
        while (!existsSync(markerPath)) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 10));
        }

        return {ok: true, json: async () => ({})};
      },
      createReloadSentinel: () => ({path: pluginDir + '/sentinel', touch: () => {}, cleanup: () => {}}),
    });
    session.release();
    process.stdout.write('DONE\\n');
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : String(error)) + '\\n');
    process.exitCode = 2;
  }
}
`;

let processRoot = '';
let dataModulePath = '';
let sessionModulePath = '';

function startWorker(pluginDir: string, mode: string, env: NodeJS.ProcessEnv = {}): Worker {
  const child = spawnProcess(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      workerSource,
      dataModulePath,
      sessionModulePath,
      pluginDir,
      mode,
      join(pluginDir, '.dev-data', `process-${process.pid}.marker`),
    ],
    {cwd: REPO_ROOT, env: {...process.env, ...env}, stdio: ['pipe', 'pipe', 'pipe']},
  );
  const worker: Worker = {
    child,
    output: '',
    exited: new Promise((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({code, signal}));
    }),
  };

  child.stdout?.on(
    'data',
    (chunk: Buffer) => {
      worker.output += chunk.toString('utf8');
    },
  );
  child.stderr?.on(
    'data',
    (chunk: Buffer) => {
      worker.output += chunk.toString('utf8');
    },
  );

  return worker;
}

async function waitForText(worker: Worker, text: string, timeoutMs = 10_000): Promise<void> {
  if (worker.output.includes(text)) {
    return;
  }

  await new Promise<void>((resolveText, rejectText) => {
    const timer = setTimeout(
      () => finish(new Error(`timed out waiting for ${JSON.stringify(text)}: ${worker.output}`)),
      timeoutMs,
    );
    const check = (): void => {
      if (worker.output.includes(text)) {
        finish();
      }
    };
    const onExit = (): void => finish(new Error(`worker exited before ${JSON.stringify(text)}: ${worker.output}`));
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      worker.child.stdout?.off('data', check);
      worker.child.stderr?.off('data', check);
      worker.child.off('exit', onExit);

      if (error === undefined) {
        resolveText();
      } else {
        rejectText(error);
      }
    };

    worker.child.stdout?.on('data', check);
    worker.child.stderr?.on('data', check);
    worker.child.once('exit', onExit);
    check();
  });
}

async function waitForReadyOrExit(worker: Worker): Promise<boolean> {
  try {
    await waitForText(worker, 'READY ');

    return true;
  } catch {
    await worker.exited;

    return false;
  }
}

function workerDaemonPid(worker: Worker): number {
  const result = worker.output.match(/(?:READY|DAEMON) (\d+)/);

  if (result?.[1] === undefined) {
    throw new Error(`worker did not report daemon pid: ${worker.output}`);
  }

  return Number(result[1]);
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  await vi.waitFor(() => expect(processIsRunning(pid)).toBe(false), {timeout: 5_000, interval: 25});
}

async function stopWorker(worker: Worker): Promise<void> {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
    await worker.exited;

    return;
  }

  worker.child.stdin?.write('stop\\n');
  await waitForText(worker, 'DONE');
  await worker.exited;
}

async function killWorkerAndDaemon(worker: Worker, signal: NodeJS.Signals): Promise<number> {
  const daemonPid = workerDaemonPid(worker);

  if (worker.child.pid !== undefined) {
    process.kill(worker.child.pid, signal);
  }

  await worker.exited;

  return daemonPid;
}

beforeAll(async () => {
  processRoot = mkdtempSync(join(import.meta.dirname, '..', '.dev-data-process-'));
  dataModulePath = join(processRoot, 'dev-data.mjs');
  sessionModulePath = join(processRoot, 'dev-session.mjs');

  await build({
    entryPoints: [resolve(import.meta.dirname, 'dev-data.ts')],
    outfile: dataModulePath,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
  });
  await build({
    entryPoints: [resolve(import.meta.dirname, 'dev-session.ts')],
    outfile: sessionModulePath,
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node22',
  });
});

afterAll(() => {
  if (processRoot !== '') {
    rmSync(processRoot, {recursive: true, force: true});
  }
});

describe('dev data process coordination', () => {
  it('lets exactly one of four real starters take over a crashed lock for 40 rounds', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-race-'));
    const dataDir = join(pluginDir, '.dev-data');
    const lockPath = join(dataDir, '.lock');

    mkdirSync(dataDir);

    try {
      for (let round = 0; round < 40; round += 1) {
        writeFileSync(
          lockPath,
          JSON.stringify({cliPid: 2_147_483_647, daemonPid: 2_147_483_646, token: `crash-${round}`}),
        );
        rmSync(join(dataDir, `process-${process.pid}.marker`), {force: true});

        const workers = Array.from({length: 4}, () => startWorker(pluginDir, 'acquire-only'));
        const ready = await Promise.all(workers.map(waitForReadyOrExit));

        expect(ready.filter(Boolean), `round ${round}`).toHaveLength(1);
        expect(
          workers.filter((_, index) => !ready[index]).every((worker) => {
            return worker.output.includes('another mndw dev is starting for this plugin');
          }),
          `round ${round}: ${workers.map((worker) => worker.output).join(' | ')}`,
        ).toBe(true);

        const winner = workers[ready.findIndex(Boolean)];

        if (winner === undefined) {
          throw new Error(`round ${round} had no lock winner`);
        }

        await stopWorker(winner);
        await Promise.all(workers.filter((_, index) => !ready[index]).map((worker) => worker.exited));
        expect(existsSync(lockPath), `round ${round}`).toBe(false);
      }
    } finally {
      rmSync(pluginDir, {recursive: true, force: true});
    }
  }, 120_000);

  it('holds lock until a daemon exits after one Ctrl-C, and removes lock after normal daemon exit', async () => {
    const normalPlugin = mkdtempSync(join(tmpdir(), 'mndw-dev-normal-'));
    const normalWorker = startWorker(normalPlugin, 'normal');

    try {
      await waitForText(normalWorker, 'DONE');
      expect((await normalWorker.exited).code).toBe(0);

      const normalSession = acquireDevDataSession(normalPlugin);

      normalSession.release();

      const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-ctrlc-'));
      const worker = startWorker(pluginDir, 'graceful');

      try {
        await waitForText(worker, 'READY ');

        const daemonPid = workerDaemonPid(worker);

        process.kill(worker.child.pid as number, 'SIGINT');
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));

        expect(processIsRunning(daemonPid)).toBe(true);
        expect(existsSync(join(pluginDir, '.dev-data', '.lock'))).toBe(true);
        expect(() => acquireDevDataSession(pluginDir)).toThrow('already running in another mndw dev');

        await waitForText(worker, 'DONE');
        await worker.exited;
        expect(existsSync(join(pluginDir, '.dev-data', '.lock'))).toBe(false);
      } finally {
        if (worker.child.exitCode === null && worker.child.signalCode === null) {
          const daemonPid = workerDaemonPid(worker);

          worker.child.kill('SIGKILL');

          try {
            process.kill(-daemonPid, 'SIGKILL');
          } catch {
            // The process group may already have exited.
          }

          await worker.exited;
        }

        rmSync(pluginDir, {recursive: true, force: true});
      }
    } finally {
      rmSync(normalPlugin, {recursive: true, force: true});
    }
  }, 20_000);

  it.skipIf(process.platform === 'win32')('kills only its process group on the second Ctrl-C', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-ctrlc2-'));
    const worker = startWorker(pluginDir, 'ignore');

    try {
      await waitForText(worker, 'READY ');

      const daemonPid = workerDaemonPid(worker);

      process.kill(worker.child.pid as number, 'SIGINT');
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      expect(processIsRunning(daemonPid), worker.output).toBe(true);
      expect(worker.child.exitCode, worker.output).toBe(null);
      process.kill(worker.child.pid as number, 'SIGINT');
      await waitForText(worker, 'DONE');
      await worker.exited;
      await waitForProcessExit(daemonPid);
      expect(existsSync(join(pluginDir, '.dev-data', '.lock'))).toBe(false);
    } finally {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill('SIGKILL');
      }

      rmSync(pluginDir, {recursive: true, force: true});
    }
  }, 20_000);

  it.skipIf(process.platform === 'win32')(
    'refuses a second daemon after CLI SIGKILL and recovers after both exit',
    async () => {
      const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-kill-cli-'));
      const worker = startWorker(pluginDir, 'ignore');

      try {
        await waitForText(worker, 'READY ');

        const daemonPid = await killWorkerAndDaemon(worker, 'SIGKILL');

        expect(processIsRunning(daemonPid)).toBe(true);
        expect(() => acquireDevDataSession(pluginDir)).toThrow(
          `server from an earlier mndw dev still runs for this plugin (process ${daemonPid})`,
        );

        process.kill(-daemonPid, 'SIGKILL');
        await waitForProcessExit(daemonPid);

        const recovered = acquireDevDataSession(pluginDir);

        recovered.release();
      } finally {
        if (worker.child.exitCode === null && worker.child.signalCode === null) {
          worker.child.kill('SIGKILL');
        }

        rmSync(pluginDir, {recursive: true, force: true});
      }
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'allows one real session through symlinked plugin paths and another TMPDIR',
    async () => {
      const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-canonical-'));
      const linkPath = join(tmpdir(), `mndw-dev-sym-${process.pid}-${Date.now()}`);
      const firstTemp = mkdtempSync(join(tmpdir(), 'mndw-tmp-a-'));
      const secondTemp = mkdtempSync(join(tmpdir(), 'mndw-tmp-b-'));

      symlinkSync(pluginDir, linkPath, 'dir');

      const first = startWorker(pluginDir, 'acquire-only', {TMPDIR: firstTemp});

      try {
        await waitForText(first, 'READY ');

        const throughSymlink = startWorker(linkPath, 'acquire-only', {TMPDIR: secondTemp});
        const symlinkReady = await waitForReadyOrExit(throughSymlink);

        expect(symlinkReady).toBe(false);
        expect(throughSymlink.output).toContain('another mndw dev is starting for this plugin');

        const alternateTmp = startWorker(pluginDir, 'acquire-only', {TMPDIR: secondTemp});
        const tmpReady = await waitForReadyOrExit(alternateTmp);

        expect(tmpReady).toBe(false);
        expect(alternateTmp.output).toContain('another mndw dev is starting for this plugin');
        await stopWorker(first);
        await Promise.all([throughSymlink.exited, alternateTmp.exited]);
      } finally {
        if (first.child.exitCode === null && first.child.signalCode === null) {
          const daemonPid = workerDaemonPid(first);

          first.child.kill('SIGKILL');

          try {
            process.kill(-daemonPid, 'SIGKILL');
          } catch {
            // The process group may already have exited.
          }

          await first.exited;
        }

        rmSync(pluginDir, {recursive: true, force: true});
        rmSync(linkPath, {force: true});
        rmSync(firstTemp, {recursive: true, force: true});
        rmSync(secondTemp, {recursive: true, force: true});
      }
    },
    20_000,
  );

  it('names the lock and recovery action for an old lock with a foreign live PID', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-foreign-'));
    const dataDir = join(pluginDir, '.dev-data');
    const lockPath = join(dataDir, '.lock');

    mkdirSync(dataDir);
    writeFileSync(lockPath, JSON.stringify({pid: 1, token: 'foreign-process'}));

    try {
      const worker = startWorker(pluginDir, 'acquire-only');
      const result = await worker.exited;

      expect(result.code).not.toBe(0);
      expect(worker.output).toContain(`If that process is not mndw dev, delete ${lockPath} and try again.`);
    } finally {
      rmSync(pluginDir, {recursive: true, force: true});
    }
  });

  it.skipIf(process.platform === 'win32')('recovers when the CLI and its daemon are both SIGKILLed', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-kill-both-'));
    const orphanedTempDir = mkdtempSync(join(tmpdir(), 'mndw-dev-rci-key-orphan-'));
    const unrelatedTempDir = mkdtempSync(join(tmpdir(), 'unrelated-orphan-'));
    const outOfScopeDir = join(pluginDir, 'mndw-dev-rci-key-outside');

    mkdirSync(outOfScopeDir);

    const worker = startWorker(
      pluginDir,
      'ignore',
      {MNDW_DEV_TEST_TEMP_DIRS: JSON.stringify([orphanedTempDir, unrelatedTempDir, outOfScopeDir])},
    );

    try {
      await waitForText(worker, 'READY ');

      const daemonPid = await killWorkerAndDaemon(worker, 'SIGKILL');

      process.kill(-daemonPid, 'SIGKILL');
      await waitForProcessExit(daemonPid);

      const recovered = startWorker(pluginDir, 'normal');

      await waitForText(recovered, 'DONE');
      expect((await recovered.exited).code).toBe(0);

      expect(existsSync(orphanedTempDir)).toBe(false);
      expect(existsSync(unrelatedTempDir)).toBe(true);
      expect(existsSync(outOfScopeDir)).toBe(true);
    } finally {
      if (worker.child.exitCode === null && worker.child.signalCode === null) {
        worker.child.kill('SIGKILL');
      }

      rmSync(pluginDir, {recursive: true, force: true});
      rmSync(orphanedTempDir, {recursive: true, force: true});
      rmSync(unrelatedTempDir, {recursive: true, force: true});
    }
  }, 20_000);
});
