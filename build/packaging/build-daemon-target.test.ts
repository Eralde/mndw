import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';

import {buildDaemonTarget} from '../../daemon/mndwd/scripts/build-target.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
let outputDirectory: string | undefined;

const buildArguments = (): {args: readonly string[]; outputPath: string} => {
  const outputPathRoot = mkdtempSync(join(tmpdir(), 'mndw-daemon-build-test-'));
  const outputPath = join(outputPathRoot, 'mndwd');

  outputDirectory = outputPathRoot;

  let capturedArgs: readonly string[] = [];
  const spawn = ((_command: string, args: readonly string[]) => {
    capturedArgs = args;

    return {status: 0};
  }) as unknown as typeof spawnSync;

  buildDaemonTarget({
    repoRoot: REPO_ROOT,
    target: 'aarch64',
    outputPath,
    version: 'test',
    spawn,
  });

  return {args: capturedArgs, outputPath};
};

describe('buildDaemonTarget', () => {
  afterEach(() => {
    if (outputDirectory !== undefined) {
      rmSync(outputDirectory, {recursive: true, force: true});
    }

    outputDirectory = undefined;
  });

  it('builds with the HTTP/2 omission build tag', () => {
    const {args, outputPath} = buildArguments();

    expect(args).toEqual([
      'build',
      '-tags',
      'nethttpomithttp2',
      '-o',
      outputPath,
      '-ldflags',
      '-s -w -X main.version=test',
      './cmd/mndwd',
    ]);
  });
});
