// @vitest-environment node
import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {describe, expect, it} from 'vitest';

const fake = fileURLToPath(new URL('../fake-traceroute.sh', import.meta.url));

describe('the fake traceroute pid file', () => {
  it('defaults to the plugin runtime directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-fake-traceroute-'));
    const runtimeDir = join(root, 'runtime');
    mkdirSync(runtimeDir);
    const env = {...process.env, MNDW_PLUGIN_RUNTIME_DIR: runtimeDir};

    delete env.FAKE_TRACEROUTE_PID_FILE;

    try {
      const result = spawnSync(fake, ['pid.test'], {env, encoding: 'utf8'});

      expect(result.status).toBe(0);
      expect(readFileSync(join(runtimeDir, 'fake-traceroute.pid'), 'utf8')).toBe(`${result.pid}\n`);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });

  it('keeps an explicit pid-file override', () => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-fake-traceroute-'));
    const runtimeDir = join(root, 'runtime');
    const override = join(root, 'override.pid');
    mkdirSync(runtimeDir);
    const env = {
      ...process.env,
      MNDW_PLUGIN_RUNTIME_DIR: runtimeDir,
      FAKE_TRACEROUTE_PID_FILE: override,
    };

    try {
      const result = spawnSync(fake, ['pid.test'], {env, encoding: 'utf8'});

      expect(result.status).toBe(0);
      expect(readFileSync(override, 'utf8')).toBe(`${result.pid}\n`);
    } finally {
      rmSync(root, {recursive: true, force: true});
    }
  });
});
