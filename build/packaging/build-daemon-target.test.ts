import {spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';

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
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('preserves the HTTP/2 omission build tag when no extra tags are set', () => {
    vi.stubEnv('MNDW_EXTRA_GO_TAGS', undefined);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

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
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('extra Go tags:'));
  });

  it('appends valid extra Go tags and reports them', () => {
    vi.stubEnv('MNDW_EXTRA_GO_TAGS', 'hostproto,other_tag');

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const {args} = buildArguments();

    const tagIndex = args.indexOf('-tags');

    expect(args.slice(tagIndex, tagIndex + 2)).toEqual(['-tags', 'nethttpomithttp2,hostproto,other_tag']);
    expect(log).toHaveBeenCalledExactlyOnceWith('extra Go tags: hostproto,other_tag');
  });

  it('rejects extra Go tags containing characters outside Go tag names', () => {
    vi.stubEnv('MNDW_EXTRA_GO_TAGS', 'hostproto,bad-tag');

    const spawn = vi.fn(() => ({status: 0}));
    const outputPathRoot = mkdtempSync(join(tmpdir(), 'mndw-daemon-build-test-'));

    outputDirectory = outputPathRoot;

    expect(() =>
      buildDaemonTarget({
        repoRoot: REPO_ROOT,
        target: 'aarch64',
        outputPath: join(outputPathRoot, 'mndwd'),
        version: 'test',
        spawn: spawn as unknown as typeof spawnSync,
      })
    ).toThrow(/MNDW_EXTRA_GO_TAGS/);
    expect(spawn).not.toHaveBeenCalled();
  });
});
