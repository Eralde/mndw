import {type SpawnSyncOptions} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';
import {type BackendBuildResult, backendScriptError, buildBackend, runBackendScript} from './backend-build.js';
import {CliError} from './errors.js';

const temporaryDirectories: string[] = [];

function pluginDirectory(script = 'build-backend'): string {
  const dir = mkdtempSync(join(tmpdir(), 'mndw-backend-hook-'));

  temporaryDirectories.push(dir);
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({mndw: {backendBuildScript: script}, scripts: {[script]: 'ignored'}}),
  );

  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('runBackendScript', () => {
  it.each([
    {lockfile: 'package-lock.json', command: 'npm'},
    {lockfile: 'pnpm-lock.yaml', command: 'pnpm'},
  ])('runs the script with $command run in a $lockfile project', ({lockfile, command}) => {
    const dir = mkdtempSync(join(tmpdir(), 'mndw-backend-hook-'));
    const calls: {
      command: string;
      args: readonly string[];
      cwd: SpawnSyncOptions['cwd'];
      stdio: SpawnSyncOptions['stdio'];
    }[] = [];
    const spawn = (spawnCommand: string, args: readonly string[], options: SpawnSyncOptions): {status: number} => {
      calls.push({command: spawnCommand, args, cwd: options.cwd, stdio: options.stdio});

      return {status: 0};
    };

    temporaryDirectories.push(dir);
    writeFileSync(join(dir, lockfile), '');
    vi.stubEnv('npm_config_user_agent', '');

    const result = runBackendScript('build-backend', [], {cwd: dir, spawn});

    expect(calls).toEqual([{command, args: ['run', 'build-backend'], cwd: dir, stdio: 'inherit'}]);
    expect(result).toEqual({status: 0, command: `${command} run build-backend`});
  });
});

describe('backendScriptError', () => {
  it.each([
    {
      result: {status: null, error: new Error('spawn npm ENOENT'), command: 'npm run build-backend'},
      message: 'backend build for demo could not start "npm run build-backend": spawn npm ENOENT',
    },
    {
      result: {status: 2, command: 'npm run build-backend'},
      message: 'backend build failed for demo ("npm run build-backend", exit 2)',
    },
    {
      result: {status: null, command: 'npm run build-backend'},
      message: 'backend build failed for demo ("npm run build-backend", killed by a signal)',
    },
    {
      result: {status: 1},
      message: 'backend build failed for demo (script "build-backend", exit 1)',
    },
    // cross-spawn reports `error: null`, not `undefined`, for a process that started and exited non-zero.
    {
      result: {error: null, status: 1},
      message: 'backend build failed for demo (script "build-backend", exit 1)',
    },
    {
      result: {error: null, status: 2, command: 'npm run build-backend'},
      message: 'backend build failed for demo ("npm run build-backend", exit 2)',
    },
  ])('formats failures with the tried command: $message', ({result, message}) => {
    const error = backendScriptError('backend build', 'demo', 'build-backend', result);

    expect(error).toBeInstanceOf(CliError);
    expect(error.message).toBe(message);
  });
});

describe('buildBackend', () => {
  it('skips plugins without a compiled backend hook', () => {
    const dir = pluginDirectory();

    writeFileSync(join(dir, 'package.json'), JSON.stringify({scripts: {build: 'ignored'}}));

    expect(buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir: join(dir, 'out')})).toBeNull();
  });

  it('invokes hook with target and output directory and validates its artifact manifest', () => {
    const dir = pluginDirectory();
    const outDir = join(dir, 'out');
    const calls: string[][] = [];

    writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
    vi.stubEnv('npm_config_user_agent', '');

    const spawn = (command: string, args: readonly string[]): {status: number; error?: Error} => {
      calls.push([command, ...args]);
      mkdirSync(outDir, {recursive: true});
      writeFileSync(join(outDir, 'mndsd'), 'binary');
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        JSON.stringify({
          plugin: 'demo',
          target: 'mipsel',
          binaries: [{source: 'mndsd', destination: 'backend/mndsd'}],
        }),
      );

      return {status: 0};
    };

    const result = buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn});

    expect(calls[0]).toEqual(['pnpm', 'run', 'build-backend', '--', '--target', 'mipsel', '--out-dir', outDir]);
    expect(result).toEqual<BackendBuildResult>({
      plugin: 'demo',
      target: 'mipsel',
      binaries: [{source: 'mndsd', destination: 'backend/mndsd'}],
    });
  });

  it('rejects repeated members in backend-artifact.json', () => {
    const dir = pluginDirectory();
    const outDir = join(dir, 'out');
    const spawn = (): {status: number} => {
      mkdirSync(outDir, {recursive: true});
      writeFileSync(join(outDir, 'mndsd'), 'binary');
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        '{"plugin":"demo","plugin":"other","target":"mipsel","binaries":[]}',
      );

      return {status: 0};
    };

    expect(() => buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn}))
      .toThrow('backend-artifact.json: "plugin" is written twice');
  });

  it.each([
    {userAgent: 'npm/10.0.0 node/v22.0.0', command: 'npm'},
    {userAgent: 'yarn/4.0.0 node/v22.0.0', command: 'yarn'},
  ])('uses the invoking package manager from $userAgent', ({userAgent, command}) => {
    const dir = pluginDirectory();
    const outDir = join(dir, 'out');
    const calls: {command: string; args: readonly string[]; cwd?: SpawnSyncOptions['cwd']}[] = [];

    vi.stubEnv('npm_config_user_agent', userAgent);

    const spawn = (spawnCommand: string, args: readonly string[], options: SpawnSyncOptions): {status: number} => {
      calls.push({command: spawnCommand, args, cwd: options.cwd});
      mkdirSync(outDir, {recursive: true});
      writeFileSync(join(outDir, 'mndsd'), 'binary');
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        JSON.stringify({plugin: 'demo', target: 'mipsel', binaries: [{source: 'mndsd', destination: 'backend/mndsd'}]}),
      );

      return {status: 0};
    };

    buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn});

    expect(calls[0]).toEqual({
      command,
      args: ['run', 'build-backend', '--', '--target', 'mipsel', '--out-dir', outDir],
      cwd: dir,
    });
  });

  it('rejects failed hooks, wrong targets, and traversal outputs', () => {
    const dir = pluginDirectory();
    const outDir = join(dir, 'out');

    expect(() =>
      buildBackend({
        pluginDir: dir,
        plugin: 'demo',
        target: 'mipsel',
        outDir,
        spawn: () => ({status: 1}),
      })
    ).toThrow('backend build failed');

    writeFileSync(join(dir, 'yarn.lock'), '');
    vi.stubEnv('npm_config_user_agent', '');

    expect(() =>
      buildBackend({
        pluginDir: dir,
        plugin: 'demo',
        target: 'mipsel',
        outDir,
        spawn: () => ({status: null, error: new Error('spawn yarn ENOENT')}),
      })
    ).toThrow('backend build for demo could not start "yarn run build-backend": spawn yarn ENOENT');

    const wrongTargetSpawn = (): {status: number} => {
      mkdirSync(outDir, {recursive: true});
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        JSON.stringify({plugin: 'demo', target: 'aarch64', binaries: []}),
      );

      return {status: 0};
    };

    expect(() => buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn: wrongTargetSpawn}))
      .toThrow(
        'target mismatch',
      );

    const traversalSpawn = (): {status: number} => {
      mkdirSync(outDir, {recursive: true});
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        JSON.stringify({
          plugin: 'demo',
          target: 'mipsel',
          binaries: [{source: '../escape', destination: 'backend/escape'}],
        }),
      );

      return {status: 0};
    };

    expect(() => buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn: traversalSpawn}))
      .toThrow(
        'malformed backend artifact',
      );
  });

  it('rejects valid artifacts that point to a missing file or directory', () => {
    const dir = pluginDirectory();
    const outDir = join(dir, 'out');
    const writeArtifact = (): void => {
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        JSON.stringify({
          plugin: 'demo',
          target: 'mipsel',
          binaries: [{source: 'backend/demo', destination: 'backend/demo'}],
        }),
      );
    };

    const missingSpawn = (): {status: number} => {
      mkdirSync(outDir, {recursive: true});
      writeArtifact();

      return {status: 0};
    };

    expect(() => buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn: missingSpawn}))
      .toThrow('source is outside output directory');

    const directorySpawn = (): {status: number} => {
      mkdirSync(join(outDir, 'backend', 'demo'), {recursive: true});
      writeArtifact();

      return {status: 0};
    };

    expect(() => buildBackend({pluginDir: dir, plugin: 'demo', target: 'mipsel', outDir, spawn: directorySpawn}))
      .toThrow('source is outside output directory');
  });
});
