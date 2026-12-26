import {chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterEach, describe, expect, it, vi} from 'vitest';

import {cliPackageRoot} from './cli-package-root.js';
import {PRODUCT_TARGETS} from './go-target.js';
import {type BuildSpawn, type BuildSpawnResult, ZIG_TARGETS, checkZigToolchain} from './zig-toolchain.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('checkZigToolchain', () => {
  it('accepts only Zig 0.17.1, run from $ZIG', () => {
    vi.stubEnv('ZIG', '/toolchain/zig');

    const calls: Array<[string, string[]]> = [];
    const spawn: BuildSpawn = (command, args) => {
      calls.push([command, args]);

      return {status: 0, stdout: '0.17.1\n'};
    };

    expect(checkZigToolchain({spawn})).toEqual({available: true, zig: '0.17.1'});
    expect(calls).toEqual([['/toolchain/zig', ['version']]]);
  });

  it.each<{readonly name: string; readonly result: BuildSpawnResult; readonly message: string}>([
    {
      name: 'missing',
      result: {error: new Error('spawn zig ENOENT'), status: null},
      message: 'Zig 0.17.1 is required; install Zig 0.17.1 (ziglang.org archive or Homebrew) and retry',
    },
    {
      name: 'another version',
      result: {status: 0, stdout: '0.17.2'},
      message:
        'Zig 0.17.1 is required (found version 0.17.2); install Zig 0.17.1 (ziglang.org archive or Homebrew) and retry',
    },
  ])('reports a useful requirement when Zig is $name', ({result, message}) => {
    const spawn: BuildSpawn = () => result;

    expect(checkZigToolchain({spawn})).toEqual({available: false, reason: message});
  });
});

describe('zig-cc-wrapper.sh', () => {
  const wrapperTargets = [
    {target: 'native', args: ['cc']},
    ...PRODUCT_TARGETS.map((target) => {
      const {triple, cpu} = ZIG_TARGETS[target];

      return {target, args: ['cc', '-target', triple, ...(cpu === undefined ? [] : [`-mcpu=${cpu}`])]};
    }),
  ];

  it.each(wrapperTargets)('passes the Zig target table for $target', ({target, args}) => {
    const dir = mkdtempSync(join(tmpdir(), 'mndw-zig-wrapper-test-'));

    temporaryDirectories.push(dir);

    const capturePath = join(dir, 'args.txt');
    const zigPath = join(dir, 'zig');
    const wrapperPath = resolve(cliPackageRoot(), 'scripts/zig-cc-wrapper.sh');

    writeFileSync(zigPath, '#!/bin/sh\nprintf "%s\\n" "$@" > "$NIM_TEST_ZIG_ARGS"\n');
    chmodSync(zigPath, 0o755);

    const result = spawnSync(
      wrapperPath,
      ['-c', 'guest.c'],
      {
        cwd: dir,
        env: {
          ...process.env,
          MNDW_ZIG_TARGET: target,
          MNDW_ZIG: zigPath,
          NIM_TEST_ZIG_ARGS: capturePath,
        },
        encoding: 'utf8',
      },
    );

    expect(result.status).toBe(0);

    const captured = readFileSync(capturePath, 'utf8').trim();
    const forwardedArgs = captured.split('\n');

    expect(forwardedArgs).toEqual([...args, '-c', 'guest.c']);
  });
});
