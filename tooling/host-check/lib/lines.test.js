// @vitest-environment node
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

const lines = fileURLToPath(new URL('../lines.sh', import.meta.url));

describe('the line program pid file', () => {
  it('defaults to the plugin runtime directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-lines-'));
    const runtimeDir = join(root, 'runtime');
    mkdirSync(runtimeDir);
    const env = {...process.env, MNDW_PLUGIN_RUNTIME_DIR: runtimeDir};

    delete env.HOST_CHECK_PID_FILE;

    try {
      const result = spawnSync(lines, ['pid'], {env, encoding: 'utf8'});

      expect(result.status).toBe(0);
      expect(readFileSync(join(runtimeDir, 'lines.pid'), 'utf8')).toBe(`${result.pid}\n`);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('keeps an explicit pid-file override', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-lines-'));
    const runtimeDir = join(root, 'runtime');
    const override = join(root, 'override.pid');
    mkdirSync(runtimeDir);
    const env = {
      ...process.env,
      MNDW_PLUGIN_RUNTIME_DIR: runtimeDir,
      HOST_CHECK_PID_FILE: override,
    };

    try {
      const result = spawnSync(lines, ['pid'], {env, encoding: 'utf8'});

      expect(result.status).toBe(0);
      expect(readFileSync(override, 'utf8')).toBe(`${result.pid}\n`);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});
