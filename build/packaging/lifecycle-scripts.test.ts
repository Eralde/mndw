import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';
import {substituteControl} from './build-ipk.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const packagingRoot = path.join(repoRoot, 'build', 'packaging', 'ipk');
const fixtures: string[] = [];

const makeRoot = (): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-lifecycle-test-'));

  fixtures.push(root);
  fs.mkdirSync(path.join(root, 'etc', 'init.d'), {recursive: true});
  fs.mkdirSync(path.join(root, 'share', 'www', 'mndw'), {recursive: true});
  fs.mkdirSync(path.join(root, 'bin'), {recursive: true});
  fs.copyFileSync(
    path.join(repoRoot, 'build', 'packaging', 'files', 'opt', 'bin', 'mndw-paths.sh'),
    path.join(root, 'bin', 'mndw-paths.sh'),
  );

  return root;
};

const writeExecutable = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
};

const testEnvironment = (root: string, extraEnv: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => {
  const testBin = path.join(root, 'test-bin');
  const chownStub = path.join(testBin, 'chown');
  const chownMarker = path.join(root, 'chown-called');

  fs.mkdirSync(testBin, {recursive: true});
  fs.writeFileSync(chownStub, '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$MNDW_CHOWN_MARKER"\n');
  fs.chmodSync(chownStub, 0o755);

  return {
    ...process.env,
    PATH: `${testBin}:${process.env.PATH ?? ''}`,
    MNDW_ROOT: root,
    MNDW_CONFIG_FILE: path.join(root, 'etc', 'mndw.conf'),
    MNDW_TEMP_LOG_DIR: path.join(root, 'tmp'),
    MNDW_OPKG_STATUS_FILE: path.join(root, 'lib', 'opkg', 'status'),
    MNDW_USER_PLUGINS_DIR: '',
    MNDW_CHOWN_MARKER: chownMarker,
    MNDW_MNDWD_INIT: path.join(root, 'etc', 'init.d', 'S70mndwd'),
    MNDW_LIGHTTPD_INIT: path.join(root, 'etc', 'init.d', 'S80lighttpd'),
    ...extraEnv,
  };
};

const opkgProcessEnvironment = (root: string, args: string[]): NodeJS.ProcessEnv => {
  const procRoot = path.join(root, 'mock-proc');
  const parentRoot = path.join(procRoot, String(process.pid));

  fs.mkdirSync(parentRoot, {recursive: true});
  fs.writeFileSync(path.join(parentRoot, 'cmdline'), Buffer.from(['opkg', ...args, ''].join('\0')));

  return {MNDW_PROC_ROOT: procRoot};
};

const opkgAncestorEnvironment = (root: string, args: string[]): NodeJS.ProcessEnv => {
  const procRoot = path.join(root, 'mock-proc');
  const callerRoot = path.join(procRoot, String(process.pid));
  const opkgRoot = path.join(procRoot, '424242');

  fs.mkdirSync(callerRoot, {recursive: true});
  fs.mkdirSync(opkgRoot, {recursive: true});
  fs.writeFileSync(path.join(callerRoot, 'cmdline'), Buffer.from('sh\0postrm\0'));
  fs.writeFileSync(path.join(callerRoot, 'stat'), `${process.pid} (sh) S 424242 0\n`);
  fs.writeFileSync(path.join(opkgRoot, 'cmdline'), Buffer.from(['opkg', ...args, ''].join('\0')));

  return {MNDW_PROC_ROOT: procRoot};
};

const runScript = (
  scriptName: string,
  args: string[],
  root: string,
  extraEnv: NodeJS.ProcessEnv = {},
): ReturnType<typeof spawnSync> =>
  spawnSync(
    '/bin/sh',
    [path.join(packagingRoot, scriptName), ...args],
    {encoding: 'utf8', env: testEnvironment(root, extraEnv)},
  );

const runSubstitutedScript = (
  scriptName: string,
  args: string[],
  root: string,
  version: string,
  arch: string,
  extraEnv: NodeJS.ProcessEnv = {},
): ReturnType<typeof spawnSync> => {
  const scriptPath = path.join(root, `substituted-${scriptName}`);
  const template = fs.readFileSync(path.join(packagingRoot, scriptName), 'utf8');

  fs.writeFileSync(scriptPath, substituteControl(template, version, arch));
  fs.chmodSync(scriptPath, 0o755);

  return spawnSync('/bin/sh', [scriptPath, ...args], {encoding: 'utf8', env: testEnvironment(root, extraEnv)});
};

const writeRestartStub = (root: string, status = 0): string => {
  const marker = path.join(root, 'mndwd-restart');

  writeExecutable(
    path.join(root, 'etc', 'init.d', 'S70mndwd'),
    `#!/bin/sh\nprintf '%s\\n' "$1" >> "${marker}"\nexit ${status}\n`,
  );

  return marker;
};

const runConfiguredPostinst = (root: string, extraEnv: NodeJS.ProcessEnv = {}) =>
  runSubstitutedScript(
    'postinst',
    ['configure'],
    root,
    '0.0.4',
    'mipsel-3.4',
    {
      MNDW_STATE_DIR: path.join(root, 'var', 'mndw'),
      MNDW_FEED_CONF: path.join(root, 'etc', 'opkg', 'mndw-feed.conf'),
      ...extraEnv,
    },
  );

const expectPostinstSuccess = (result: ReturnType<typeof spawnSync>, restartMarker: string): void => {
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  expect(fs.readFileSync(restartMarker, 'utf8')).toBe('restart\n');
};

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

describe('preinst legacy migration', () => {
  it('moves legacy 80-mndw.conf to preserved state before unpack', () => {
    const root = makeRoot();
    const legacy = path.join(root, 'etc', 'lighttpd', 'conf.d', '80-mndw.conf');

    fs.mkdirSync(path.dirname(legacy), {recursive: true});
    fs.writeFileSync(legacy, 'user-edited legacy config\n');

    const result = runScript('preinst', ['upgrade'], root);
    const backup = path.join(root, 'var', 'lib', 'mndw', 'legacy', '80-mndw.conf');

    expect(result.status).toBe(0);
    expect(fs.existsSync(legacy)).toBe(false);
    expect(fs.readFileSync(backup, 'utf8')).toBe('user-edited legacy config\n');
    expect(result.stdout).toContain(backup);
  });

  it('does not overwrite an existing legacy backup', () => {
    const root = makeRoot();
    const legacy = path.join(root, 'etc', 'lighttpd', 'conf.d', '80-mndw.conf');
    const backup = path.join(root, 'var', 'lib', 'mndw', 'legacy', '80-mndw.conf');

    fs.mkdirSync(path.dirname(legacy), {recursive: true});
    fs.mkdirSync(path.dirname(backup), {recursive: true});
    fs.writeFileSync(legacy, 'new legacy\n');
    fs.writeFileSync(backup, 'old backup\n');

    expect(runScript('preinst', ['upgrade'], root).status).toBe(0);
    expect(fs.readFileSync(backup, 'utf8')).toBe('old backup\n');
    expect(fs.readFileSync(`${backup}.1`, 'utf8')).toBe('new legacy\n');
  });

  it('moves legacy user plugins into the durable root before upgrade', () => {
    const root = makeRoot();
    const legacyRoot = path.join(root, 'share', 'www', 'mndw', 'user-plugins');
    const pluginDir = path.join(legacyRoot, 'sample-plugin');

    fs.mkdirSync(pluginDir, {recursive: true});
    fs.writeFileSync(path.join(pluginDir, 'index.js'), 'export const version = 1;');
    fs.writeFileSync(path.join(pluginDir, 'manifest.json'), '{}');

    const result = runScript('preinst', ['upgrade'], root);
    const durableRoot = path.join(root, 'var', 'lib', 'mndw', 'user-plugins');

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.readFileSync(path.join(durableRoot, 'sample-plugin', 'index.js'), 'utf8'))
      .toBe('export const version = 1;');
    expect(fs.existsSync(legacyRoot)).toBe(false);
    expect(fs.statSync(durableRoot).mode % 0o1000).toBe(0o755);
  });

  it('keeps the legacy root when a stray file prevents best-effort teardown', () => {
    const root = makeRoot();
    const legacyRoot = path.join(root, 'share', 'www', 'mndw', 'user-plugins');
    const pluginDir = path.join(legacyRoot, 'sample-plugin');

    fs.mkdirSync(pluginDir, {recursive: true});
    fs.writeFileSync(path.join(pluginDir, 'index.js'), 'plugin');
    fs.writeFileSync(path.join(legacyRoot, 'stray-file'), 'keep');

    const result = runScript('preinst', ['upgrade'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'sample-plugin'))).toBe(true);
    expect(fs.existsSync(legacyRoot)).toBe(true);
    expect(fs.readFileSync(path.join(legacyRoot, 'stray-file'), 'utf8')).toBe('keep');
  });

  it('is idempotent when the legacy root has already been migrated', () => {
    const root = makeRoot();
    const legacyRoot = path.join(root, 'share', 'www', 'mndw', 'user-plugins');
    const pluginDir = path.join(legacyRoot, 'sample-plugin');

    fs.mkdirSync(pluginDir, {recursive: true});
    fs.writeFileSync(path.join(pluginDir, 'index.js'), 'plugin');

    expect(runScript('preinst', ['upgrade'], root).status).toBe(0);

    const second = runScript('preinst', ['upgrade'], root);

    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(
      fs.readFileSync(
        path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'sample-plugin', 'index.js'),
        'utf8',
      ),
    )
      .toBe('plugin');
  });

  it('moves update backup directories without filtering their names', () => {
    const root = makeRoot();
    const legacyBackup = path.join(
      root,
      'share',
      'www',
      'mndw',
      'user-plugins',
      'sample-plugin.previous-1.0.0',
      'index.js',
    );

    fs.mkdirSync(path.dirname(legacyBackup), {recursive: true});
    fs.writeFileSync(legacyBackup, 'backup');

    expect(runScript('preinst', ['upgrade'], root).status).toBe(0);
    expect(
      fs.readFileSync(
        path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'sample-plugin.previous-1.0.0', 'index.js'),
        'utf8',
      ),
    )
      .toBe('backup');
  });

  it('aborts without changing either copy on a legacy/durable collision', () => {
    const root = makeRoot();
    const legacyPlugin = path.join(root, 'share', 'www', 'mndw', 'user-plugins', 'sample-plugin', 'index.js');
    const durablePlugin = path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'sample-plugin', 'index.js');

    fs.mkdirSync(path.dirname(legacyPlugin), {recursive: true});
    fs.mkdirSync(path.dirname(durablePlugin), {recursive: true});
    fs.writeFileSync(legacyPlugin, 'legacy');
    fs.writeFileSync(durablePlugin, 'durable');

    const result = runScript('preinst', ['upgrade'], root);

    expect(result.status).not.toBe(0);
    expect(fs.readFileSync(legacyPlugin, 'utf8')).toBe('legacy');
    expect(fs.readFileSync(durablePlugin, 'utf8')).toBe('durable');
  });

  it.each(['preinst', 'postrm'])('does nothing to durable data when %s sees no legacy root', (scriptName) => {
    const root = makeRoot();
    const durableRoot = path.join(root, 'var', 'lib', 'mndw', 'user-plugins');
    const durableFile = path.join(durableRoot, 'existing', 'index.js');
    const stagingFile = path.join(root, 'var', 'lib', 'mndw', 'staging', 'pending.zip');
    const stateFile = path.join(root, 'var', 'lib', 'mndw', 'state.json');
    const policyFile = path.join(root, 'var', 'lib', 'mndw', 'lighttpd-port-policy');

    fs.mkdirSync(path.dirname(durableFile), {recursive: true});
    fs.mkdirSync(path.dirname(stagingFile), {recursive: true});
    fs.writeFileSync(durableFile, 'durable');
    fs.writeFileSync(stagingFile, 'staged');
    fs.writeFileSync(stateFile, '{"state":"keep"}');
    fs.writeFileSync(policyFile, 'mndw\n');
    fs.chmodSync(durableRoot, 0o700);

    const result = runScript(scriptName, [scriptName === 'preinst' ? 'upgrade' : 'remove'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.readFileSync(durableFile, 'utf8')).toBe('durable');
    expect(fs.readFileSync(stagingFile, 'utf8')).toBe('staged');
    expect(fs.readFileSync(stateFile, 'utf8')).toBe('{"state":"keep"}');
    expect(fs.readFileSync(policyFile, 'utf8')).toBe('mndw\n');
    expect(fs.statSync(durableRoot).mode % 0o1000).toBe(0o700);
    expect(fs.existsSync(path.join(root, 'share', 'www', 'mndw', 'user-plugins'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'chown-called'))).toBe(false);
  });
});

describe('upgrade phase guards', () => {
  it('does not stop mndwd during prerm upgrade', () => {
    const root = makeRoot();
    const marker = path.join(root, 'prerm-called');
    const script = fs.readFileSync(path.join(packagingRoot, 'prerm'), 'utf8');

    writeExecutable(path.join(root, 'etc', 'init.d', 'S70mndwd'), `#!/bin/sh\necho called > "${marker}"\n`);

    expect(script).toContain('[ "${1:-}" != "remove" ]');
    expect(runScript('prerm', ['upgrade'], root).status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('records approved user-plugin packages in prerm while mndwd still exists', () => {
    const root = makeRoot();
    const daemonPath = path.join(root, 'sbin', 'mndwd');

    writeExecutable(daemonPath, '#!/bin/sh\nprintf "plugin-safe sample-plugin\\n"\n');

    const result = runScript('prerm', ['remove'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.readFileSync(path.join(root, 'var', 'mndw', 'remove', 'plugin-packages'), 'utf8'))
      .toBe('plugin-safe sample-plugin\n');
    expect(fs.existsSync(path.join(root, 'var', 'mndw', 'remove', 'paths.sh'))).toBe(true);
  });

  it('continues removal when prerm cannot save its path handoff', () => {
    const missingRoot = makeRoot();
    const missingResult = runScript(
      'prerm',
      ['remove'],
      missingRoot,
      {
        MNDW_PATHS_FILE: path.join(missingRoot, 'missing-paths.sh'),
      },
    );

    expect(missingResult.status, `${missingResult.stdout}\n${missingResult.stderr}`).toBe(0);
    expect(missingResult.stderr).toContain('removal path list is missing');

    const blockedRoot = makeRoot();
    const handoffBlocker = path.join(blockedRoot, 'handoff-blocker');

    fs.writeFileSync(handoffBlocker, 'not a directory');

    const blockedResult = runScript(
      'prerm',
      ['remove'],
      blockedRoot,
      {
        MNDW_REMOVE_INFO_DIR: handoffBlocker,
      },
    );

    expect(blockedResult.status, `${blockedResult.stdout}\n${blockedResult.stderr}`).toBe(0);
    expect(blockedResult.stderr).toContain('could not create removal handoff directory');
  });

  it('does not delete or restart anything during postrm upgrade', () => {
    const root = makeRoot();
    const marker = path.join(root, 'postrm-called');
    const loader = path.join(root, 'etc', 'lighttpd', 'conf.d', '81-mndw.conf');
    const script = fs.readFileSync(path.join(packagingRoot, 'postrm'), 'utf8');

    fs.mkdirSync(path.dirname(loader), {recursive: true});
    fs.writeFileSync(loader, 'keep\n');
    writeExecutable(path.join(root, 'etc', 'init.d', 'S70mndwd'), `#!/bin/sh\necho called > "${marker}"\n`);
    writeExecutable(path.join(root, 'etc', 'init.d', 'S80lighttpd'), `#!/bin/sh\necho called > "${marker}"\n`);

    expect(script).toContain('[ "${1:-}" != "remove" ]');
    expect(runScript('postrm', ['upgrade'], root).status).toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(loader)).toBe(true);
  });
});

describe('postinst legacy log cleanup', () => {
  it('removes the legacy log during configure after upgrade', () => {
    const root = makeRoot();
    const legacyLog = path.join(root, 'var', 'log', 'mndwd.log');
    const restartMarker = writeRestartStub(root);

    fs.mkdirSync(path.dirname(legacyLog), {recursive: true});
    fs.writeFileSync(legacyLog, 'unbounded old log\n');

    const result = runScript('postinst', ['configure'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.existsSync(legacyLog)).toBe(false);
    expect(fs.readFileSync(restartMarker, 'utf8')).toBe('restart\n');
  });

  it('succeeds when the legacy log is already absent', () => {
    const root = makeRoot();
    const legacyLog = path.join(root, 'var', 'log', 'mndwd.log');
    const restartMarker = writeRestartStub(root);

    fs.mkdirSync(path.dirname(legacyLog), {recursive: true});

    const result = runScript('postinst', ['configure'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.existsSync(legacyLog)).toBe(false);
    expect(fs.readFileSync(restartMarker, 'utf8')).toBe('restart\n');
  });
});

describe('postinst front-door handoff', () => {
  it('creates the per-arch feed config once without invoking opkg', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const feedConfig = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');
    const cacheDir = path.join(root, 'var', 'mndw', 'opkg-cache');
    const opkgMarker = path.join(root, 'opkg-called');
    const opkg = path.join(root, 'test-bin', 'opkg');

    writeExecutable(opkg, `#!/bin/sh\necho called >> "${opkgMarker}"\nexit 99\n`);

    const first = runSubstitutedScript(
      'postinst',
      ['configure'],
      root,
      '0.0.4',
      'mipsel-3.4',
      {MNDW_FEED_CONF: feedConfig, MNDW_STATE_DIR: path.join(root, 'var', 'mndw')},
    );

    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    expect(fs.readFileSync(feedConfig, 'utf8')).toBe(
      'src/gz mndw https://eralde.github.io/mndw-opkg-feed/mipsel-3.4\n',
    );
    expect(fs.existsSync(cacheDir)).toBe(false);
    expect(fs.readFileSync(restartMarker, 'utf8')).toBe('restart\n');
    expect(fs.existsSync(opkgMarker)).toBe(false);

    fs.writeFileSync(feedConfig, 'user edit\n');

    const second = runSubstitutedScript(
      'postinst',
      ['configure'],
      root,
      '0.0.4',
      'mipsel-3.4',
      {MNDW_FEED_CONF: feedConfig, MNDW_STATE_DIR: path.join(root, 'var', 'mndw')},
    );

    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(fs.readFileSync(feedConfig, 'utf8')).toBe('user edit\n');
    expect(fs.readFileSync(restartMarker, 'utf8')).toBe('restart\nrestart\n');
    expect(fs.existsSync(opkgMarker)).toBe(false);
  });

  it('starts mndwd on a fresh install without invoking lighttpd', () => {
    const root = makeRoot();
    const marker = writeRestartStub(root);
    const lighttpdMarker = path.join(root, 'lighttpd-restart');

    writeExecutable(path.join(root, 'etc', 'init.d', 'S80lighttpd'), `#!/bin/sh\necho called > "${lighttpdMarker}"\n`);

    const result = runScript('postinst', ['configure'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.readFileSync(marker, 'utf8')).toBe('restart\n');
    expect(fs.existsSync(lighttpdMarker)).toBe(false);
    expect(result.stderr).not.toContain('opkg remove lighttpd');
  });

  it('propagates a failed mndwd restart', () => {
    const root = makeRoot();

    writeRestartStub(root, 7);

    const result = runScript('postinst', ['configure'], root);

    expect(result.status).toBe(7);
  });

  it('removes mndw lighttpd handoff markers once after a successful restart', () => {
    const root = makeRoot();
    const marker = writeRestartStub(root);
    const dataDir = path.join(root, 'var', 'lib', 'mndw');

    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(path.join(dataDir, 'lighttpd-port-policy'), 'mndw\n');
    fs.writeFileSync(path.join(dataDir, 'lighttpd-port'), '100\n');
    fs.writeFileSync(path.join(dataDir, 'lighttpd-runtime.conf'), 'runtime\n');
    fs.writeFileSync(path.join(dataDir, 'proxy-target.conf'), 'proxy\n');

    const first = runScript('postinst', ['configure'], root);
    const second = runScript('postinst', ['configure'], root);

    expect(first.status, `${first.stdout}\n${first.stderr}`).toBe(0);
    expect(second.status, `${second.stdout}\n${second.stderr}`).toBe(0);
    expect(first.stderr).toContain('opkg remove lighttpd');
    expect(second.stderr).not.toContain('opkg remove lighttpd');
    expect(fs.readFileSync(marker, 'utf8')).toBe('restart\nrestart\n');
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-port-policy'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-port'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-runtime.conf'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'proxy-target.conf'))).toBe(false);
  });

  it('suppresses removal notice for preserve policy while consuming seed on success', () => {
    const root = makeRoot();

    writeRestartStub(root);

    const dataDir = path.join(root, 'var', 'lib', 'mndw');

    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(path.join(dataDir, 'lighttpd-port-policy'), 'preserve\n');
    fs.writeFileSync(path.join(dataDir, 'lighttpd-port'), '100\n');

    const result = runScript('postinst', ['configure'], root);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('opkg remove lighttpd');
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-port-policy'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-port'))).toBe(false);
  });

  it('retains migration seed when mndwd restart fails', () => {
    const root = makeRoot();

    writeRestartStub(root, 7);

    const dataDir = path.join(root, 'var', 'lib', 'mndw');

    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(path.join(dataDir, 'lighttpd-port'), '100\n');

    const result = runScript('postinst', ['configure'], root);

    expect(result.status).toBe(7);
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-port'))).toBe(true);
  });

  it('tears down runtime and proxy markers without a policy notice', () => {
    const root = makeRoot();

    writeRestartStub(root);

    const dataDir = path.join(root, 'var', 'lib', 'mndw');

    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(path.join(dataDir, 'lighttpd-runtime.conf'), 'runtime\n');
    fs.writeFileSync(path.join(dataDir, 'proxy-target.conf'), 'proxy\n');

    const result = runScript('postinst', ['configure'], root);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('opkg remove lighttpd');
    expect(fs.existsSync(path.join(dataDir, 'lighttpd-runtime.conf'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'proxy-target.conf'))).toBe(false);
  });
});

describe('postinst installed slot', () => {
  const SLOT = ['installed', 'mndw-0.0.4.ipk'] as const;

  const statePath = (root: string, ...parts: string[]): string => path.join(root, 'var', 'mndw', ...parts);

  const writeTempDownload = (tmpRoot: string, dir: string, name: string, content: string): string => {
    const file = path.join(tmpRoot, dir, name);

    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.writeFileSync(file, content);

    return file;
  };

  const assertConfigured = (root: string, restartMarker: string): void => {
    expectPostinstSuccess(runConfiguredPostinst(root), restartMarker);
  };

  it('seeds the slot from the pending self-update package', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'pending', 'mndw-0.0.4.ipk');

    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(source, 'new');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'), 'utf8')).toBe('new');
    expect(fs.readFileSync(source, 'utf8')).toBe('new');
  });

  it('seeds the slot from a bootstrap download', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'pending', 'mndw_0.0.4_mipsel-3.4.ipk');

    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(source, 'boot');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'), 'utf8')).toBe('boot');
  });

  it('seeds the slot from a local IPK in the device temp directory', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = writeTempDownload(path.join(root, 'tmp'), '', 'mndw_0.0.4_mipsel-3.4.ipk', 'local');

    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, ...SLOT), 'utf8')).toBe('local');
    expect(fs.existsSync(source)).toBe(true);
  });

  it('seeds the slot from the rollback copy after a revert', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'rollback', 'mndw-0.0.4.ipk');

    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(source, 'old');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'), 'utf8')).toBe('old');
    expect(fs.readFileSync(source, 'utf8')).toBe('old');
  });

  it('seeds the slot from the legacy cache and removes the cache', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const cacheDir = statePath(root, 'opkg-cache');

    fs.mkdirSync(cacheDir, {recursive: true});
    fs.writeFileSync(path.join(cacheDir, 'mndw_0.0.4_mipsel-3.4.ipk'), 'cached');
    fs.writeFileSync(path.join(cacheDir, 'curl_8_mipsel-3.4.ipk'), 'unrelated');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'), 'utf8')).toBe('cached');
    expect(fs.existsSync(cacheDir)).toBe(false);
  });

  it('does not seed from an ambiguous legacy cache', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const cacheDir = statePath(root, 'opkg-cache');

    fs.mkdirSync(cacheDir, {recursive: true});
    fs.writeFileSync(path.join(cacheDir, 'mndw_0.0.4_mipsel-3.4.ipk'), 'first');
    fs.writeFileSync(path.join(cacheDir, 'mndw_0.0.4_aarch64-3.10.ipk'), 'second');
    assertConfigured(root, restartMarker);

    expect(fs.existsSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'))).toBe(false);
    expect(fs.existsSync(cacheDir)).toBe(false);
  });

  it('ignores a symlinked source', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'pending', 'mndw-0.0.4.ipk');
    const target = path.join(root, 'target.ipk');

    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(target, 'new');
    fs.symlinkSync(target, source);
    assertConfigured(root, restartMarker);

    expect(fs.existsSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'))).toBe(false);
  });

  it('seeds the slot from the opkg temp download', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = writeTempDownload(
      path.join(root, 'tmp'),
      'opkg-AbC123',
      'mndw_0.0.4_mipsel-3.4.ipk',
      'temp',
    );

    assertConfigured(root, restartMarker);
    fs.rmSync(path.dirname(source), {recursive: true});

    expect(fs.readFileSync(statePath(root, ...SLOT), 'utf8')).toBe('temp');
  });

  it('prefers the opkg download over a stale local file with the same version', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const localFile = path.join(root, 'tmp', 'mndw_0.0.4_mipsel-3.4.ipk');

    fs.mkdirSync(path.dirname(localFile), {recursive: true});
    fs.writeFileSync(localFile, 'stale local file');
    writeTempDownload(path.join(root, 'tmp'), 'opkg-AbC123', 'mndw_0.0.4_mipsel-3.4.ipk', 'feed download');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, ...SLOT), 'utf8')).toBe('feed download');
  });

  it('honors MNDW_OPKG_TMP', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);

    writeTempDownload(path.join(root, 'other-tmp'), 'opkg-AbC123', 'mndw_0.0.4_mipsel-3.4.ipk', 'temp');
    expectPostinstSuccess(
      runConfiguredPostinst(root, {MNDW_OPKG_TMP: path.join(root, 'other-tmp')}),
      restartMarker,
    );

    expect(fs.readFileSync(statePath(root, ...SLOT), 'utf8')).toBe('temp');
  });

  it('does not seed from two temp downloads', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);

    writeTempDownload(path.join(root, 'tmp'), 'opkg-AbC123', 'mndw_0.0.4_mipsel-3.4.ipk', 'first');
    writeTempDownload(path.join(root, 'tmp'), 'opkg-XyZ789', 'mndw_0.0.4_mipsel-3.4.ipk', 'second');
    assertConfigured(root, restartMarker);

    expect(fs.existsSync(statePath(root, ...SLOT))).toBe(false);
  });

  it('ignores a temp download in a symlinked directory', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const realDir = path.join(root, 'real');

    writeTempDownload(root, 'real', 'mndw_0.0.4_mipsel-3.4.ipk', 'temp');
    fs.mkdirSync(path.join(root, 'tmp'), {recursive: true});
    fs.symlinkSync(realDir, path.join(root, 'tmp', 'opkg-AbC123'));
    assertConfigured(root, restartMarker);

    expect(fs.existsSync(statePath(root, ...SLOT))).toBe(false);
  });

  it('ignores a symlinked temp download', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const target = path.join(root, 'target.ipk');
    const source = path.join(root, 'tmp', 'opkg-AbC123', 'mndw_0.0.4_mipsel-3.4.ipk');

    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(target, 'temp');
    fs.symlinkSync(target, source);
    assertConfigured(root, restartMarker);

    expect(fs.existsSync(statePath(root, ...SLOT))).toBe(false);
  });

  it('prefers the legacy cache over the temp download', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const cache = statePath(root, 'opkg-cache', 'mndw_0.0.4_mipsel-3.4.ipk');

    fs.mkdirSync(path.dirname(cache), {recursive: true});
    fs.writeFileSync(cache, 'cached');
    writeTempDownload(path.join(root, 'tmp'), 'opkg-AbC123', 'mndw_0.0.4_mipsel-3.4.ipk', 'temp');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, ...SLOT), 'utf8')).toBe('cached');
  });

  it('skips the temp download when the temp root is missing', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const result = runConfiguredPostinst(root);

    expectPostinstSuccess(result, restartMarker);
    expect(result.stderr).toBe('');
    expect(fs.existsSync(statePath(root, ...SLOT))).toBe(false);
  });

  it('seeds from the temp download when the restart fails', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root, 3);

    writeTempDownload(path.join(root, 'tmp'), 'opkg-AbC123', 'mndw_0.0.4_mipsel-3.4.ipk', 'temp');

    const result = runConfiguredPostinst(root);

    expect(result.status).toBe(3);
    expect(fs.readFileSync(restartMarker, 'utf8')).toBe('restart\n');
    expect(fs.readFileSync(statePath(root, ...SLOT), 'utf8')).toBe('temp');
  });

  it('keeps an existing slot', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const slot = statePath(root, 'installed', 'mndw-0.0.4.ipk');
    const source = statePath(root, 'pending', 'mndw-0.0.4.ipk');

    fs.mkdirSync(path.dirname(slot), {recursive: true});
    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(slot, 'kept');
    fs.writeFileSync(source, 'new');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(slot, 'utf8')).toBe('kept');
  });

  it('removes slots of other versions and temp files', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const installedDir = statePath(root, 'installed');

    fs.mkdirSync(installedDir, {recursive: true});
    fs.writeFileSync(path.join(installedDir, 'mndw-0.0.3.ipk'), 'old');
    fs.writeFileSync(path.join(installedDir, 'mndw-0.0.3.ipk.tmp'), 'partial');
    assertConfigured(root, restartMarker);

    expect(fs.readdirSync(installedDir)).toEqual([]);
  });

  it('copies when hard links are unavailable', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'pending', 'mndw-0.0.4.ipk');

    writeExecutable(path.join(root, 'test-bin', 'ln'), '#!/bin/sh\nexit 1\n');
    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(source, 'new');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(statePath(root, 'installed', 'mndw-0.0.4.ipk'), 'utf8')).toBe('new');
  });

  it('leaves no temp file when the copy fails', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'pending', 'mndw-0.0.4.ipk');
    const installedDir = statePath(root, 'installed');
    const cp = path.join(root, 'test-bin', 'cp');

    writeExecutable(path.join(root, 'test-bin', 'ln'), '#!/bin/sh\nexit 1\n');
    writeExecutable(cp, '#!/bin/sh\nfor target do :; done\nprintf partial > "$target"\nexit 1\n');
    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(source, 'new');
    assertConfigured(root, restartMarker);

    expect(fs.existsSync(path.join(installedDir, 'mndw-0.0.4.ipk'))).toBe(false);
    expect(fs.readdirSync(installedDir)).toEqual([]);
  });

  it('replaces a temp file left by an interrupted run', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const installedDir = statePath(root, 'installed');
    const rollback = statePath(root, 'rollback', 'mndw-0.0.4.ipk');
    const pending = statePath(root, 'pending', 'mndw-0.0.4.ipk');
    const temp = path.join(installedDir, 'mndw-0.0.4.ipk.tmp');

    fs.mkdirSync(installedDir, {recursive: true});
    fs.mkdirSync(path.dirname(rollback), {recursive: true});
    fs.mkdirSync(path.dirname(pending), {recursive: true});
    fs.writeFileSync(rollback, 'old');
    fs.linkSync(rollback, temp);
    fs.writeFileSync(pending, 'new');
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(path.join(installedDir, 'mndw-0.0.4.ipk'), 'utf8')).toBe('new');
    expect(fs.readFileSync(rollback, 'utf8')).toBe('old');
    expect(fs.readdirSync(installedDir)).toEqual(['mndw-0.0.4.ipk']);
  });

  it('removes only its own cache option from an existing feed config', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const feedConfig = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');

    fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
    fs.writeFileSync(
      feedConfig,
      'src/gz mndw X\noption cache /opt/var/mndw/opkg-cache\noption cache /mnt/my\n# note\n'
        + 'option cache /opt/var/mndw/opkg-cache\n',
    );
    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(feedConfig, 'utf8')).toBe('src/gz mndw X\noption cache /mnt/my\n# note\n');
  });

  it('does not rewrite a feed config without the cache option', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const feedConfig = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');
    const oldTime = new Date('2000-01-01T00:00:00.000Z');

    fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
    fs.writeFileSync(feedConfig, 'user edit\n');
    fs.utimesSync(feedConfig, oldTime, oldTime);

    const oldMtime = fs.statSync(feedConfig).mtimeMs;

    assertConfigured(root, restartMarker);

    expect(fs.readFileSync(feedConfig, 'utf8')).toBe('user edit\n');
    expect(fs.statSync(feedConfig).mtimeMs).toBe(oldMtime);
  });

  it('keeps the cache while the feed config still names it in another form', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const feedConfig = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');
    const cacheFile = statePath(root, 'opkg-cache', 'a.ipk');

    fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
    fs.mkdirSync(path.dirname(cacheFile), {recursive: true});
    fs.writeFileSync(feedConfig, 'src/gz mndw X\noption cache /opt/var/mndw/opkg-cache \n');
    fs.writeFileSync(cacheFile, 'package');

    const result = runConfiguredPostinst(root);

    expectPostinstSuccess(result, restartMarker);

    expect(fs.readFileSync(feedConfig, 'utf8')).toBe('src/gz mndw X\noption cache /opt/var/mndw/opkg-cache \n');
    expect(fs.readFileSync(cacheFile, 'utf8')).toBe('package');
    expect(result.stderr).toContain(feedConfig);
  });

  it('keeps the cache while another opkg config names it', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const feedConfig = path.join(root, 'etc', 'opkg', 'mndw-feed.conf');
    const opkgConfig = path.join(root, 'etc', 'opkg.conf');
    const cacheFile = statePath(root, 'opkg-cache', 'a.ipk');

    fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
    fs.mkdirSync(path.dirname(cacheFile), {recursive: true});
    fs.writeFileSync(feedConfig, 'src/gz mndw X\noption cache /opt/var/mndw/opkg-cache\n');
    fs.writeFileSync(opkgConfig, 'option cache /opt/var/mndw/opkg-cache\n');
    fs.writeFileSync(cacheFile, 'package');

    const result = runConfiguredPostinst(root);

    expectPostinstSuccess(result, restartMarker);

    expect(fs.readFileSync(feedConfig, 'utf8')).toBe('src/gz mndw X\n');
    expect(fs.readFileSync(opkgConfig, 'utf8')).toBe('option cache /opt/var/mndw/opkg-cache\n');
    expect(fs.readFileSync(cacheFile, 'utf8')).toBe('package');
    expect(result.stderr).toContain(opkgConfig);
  });

  it('skips the slot when the version token is unresolved', () => {
    const root = makeRoot();
    const restartMarker = writeRestartStub(root);
    const source = statePath(root, 'pending', 'mndw-__VERSION__.ipk');

    fs.mkdirSync(path.dirname(source), {recursive: true});
    fs.writeFileSync(source, 'unresolved');

    const result = runScript('postinst', ['configure'], root, {MNDW_STATE_DIR: statePath(root)});

    expectPostinstSuccess(result, restartMarker);
    expect(fs.existsSync(statePath(root, 'installed'))).toBe(false);
  });
});

describe('final removal', () => {
  it('removes app files and exits successfully when prerm did not save its path handoff', () => {
    const root = makeRoot();
    const appFile = path.join(root, 'share', 'www', 'mndw', 'index.html');

    fs.writeFileSync(appFile, 'app');

    const result = runScript(
      'postrm',
      ['remove'],
      root,
      {
        MNDW_PATHS_FILE: path.join(root, 'missing-paths.sh'),
        MNDW_REMOVE_PATHS_FILE: path.join(root, 'var', 'mndw', 'remove', 'paths.sh'),
      },
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.existsSync(appFile)).toBe(false);
    expect(result.stderr).toContain('removal path list is missing');
    expect(result.stderr).toContain('skipping temporary cleanup');
    expect(result.stdout).toBe('');
  });

  it('omits empty path and command output', () => {
    const root = makeRoot();
    const statusFile = path.join(root, 'lib', 'opkg', 'status');

    fs.mkdirSync(path.dirname(statusFile), {recursive: true});
    fs.writeFileSync(statusFile, '');

    const result = runScript('postrm', ['remove'], root, opkgProcessEnvironment(root, ['remove', 'mndw']));

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toBe('');
  });

  it('cleans temporary files but omits removal hints on force reinstall', () => {
    const root = makeRoot();
    const dataFile = path.join(root, 'var', 'lib', 'mndw', 'state.json');
    const temporaryFile = path.join(root, 'var', 'mndw', 'installed', 'mndw-0.7.0.ipk');
    const runtimeFile = path.join(root, 'tmp', 'mndw', 'plugin-runtime', 'backend.sock');
    const logFile = path.join(root, 'tmp', 'mndwd.log');

    fs.mkdirSync(path.dirname(dataFile), {recursive: true});
    fs.mkdirSync(path.dirname(temporaryFile), {recursive: true});
    fs.mkdirSync(path.dirname(runtimeFile), {recursive: true});
    fs.writeFileSync(dataFile, 'keep');
    fs.writeFileSync(temporaryFile, 'temporary');
    fs.writeFileSync(runtimeFile, 'temporary');
    fs.writeFileSync(logFile, 'temporary');

    const result = runScript(
      'postrm',
      ['remove'],
      root,
      opkgProcessEnvironment(root, ['install', '--force-reinstall', 'mndw']),
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).not.toContain('Remaining mndw data and feed paths:');
    expect(result.stdout).not.toContain('To remove mndw data and unused packages');
    expect(result.stdout).not.toContain('To remove the mndw feed');
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('keep');
    expect(fs.existsSync(temporaryFile)).toBe(false);
    expect(fs.existsSync(runtimeFile)).toBe(false);
    expect(fs.existsSync(logFile)).toBe(false);
  });

  it('orders package removals dependent-first with alphabetical ties', () => {
    const root = makeRoot();
    const statusFile = path.join(root, 'lib', 'opkg', 'status');

    fs.mkdirSync(path.dirname(statusFile), {recursive: true});
    fs.writeFileSync(
      statusFile,
      [
        'Package: chain-a',
        'Status: install user installed',
        'Auto-Installed: yes',
        'Depends: chain-b',
        '',
        'Package: chain-b',
        'Status: install user installed',
        'Auto-Installed: yes',
        'Depends: chain-c',
        '',
        'Package: chain-c',
        'Status: install user installed',
        'Auto-Installed: yes',
        '',
        'Package: chain-independent',
        'Status: install user installed',
        'Auto-Installed: yes',
        '',
      ].join('\n'),
    );

    const result = runScript(
      'postrm',
      ['remove'],
      root,
      {
        ...opkgAncestorEnvironment(root, ['remove', 'mndw']),
        MNDW_PACKAGE_DEPENDENCIES: 'chain-a chain-b chain-c chain-independent',
      },
    );

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('opkg remove chain-a chain-b chain-c chain-independent');
  });

  it('stops mndwd and removes app files without managing lighttpd', () => {
    const root = makeRoot();
    const daemonMarker = path.join(root, 'daemon-marker');
    const lighttpdMarker = path.join(root, 'lighttpd-marker');
    const loader = path.join(root, 'etc', 'lighttpd', 'conf.d', '81-mndw.conf');
    const runtime = path.join(root, 'var', 'lib', 'mndw', 'lighttpd-runtime.conf');
    const stateFile = path.join(root, 'var', 'lib', 'mndw', 'state.json');
    const keyFile = path.join(root, 'var', 'lib', 'mndw-secrets', 'controller.key');

    fs.mkdirSync(path.dirname(loader), {recursive: true});
    fs.mkdirSync(path.dirname(runtime), {recursive: true});
    fs.mkdirSync(path.dirname(keyFile), {recursive: true});
    fs.writeFileSync(loader, 'package-owned loader\n');
    fs.writeFileSync(runtime, 'generated runtime\n');
    fs.writeFileSync(stateFile, '{"state":"keep"}\n');
    fs.writeFileSync(keyFile, 'secret key\n');
    fs.writeFileSync(path.join(root, 'share', 'www', 'mndw', 'index.html'), 'host\n');
    fs.mkdirSync(path.join(root, 'var', 'run'), {recursive: true});
    fs.writeFileSync(path.join(root, 'var', 'run', 'mndwd.pid'), '123\n');
    writeExecutable(
      path.join(root, 'etc', 'init.d', 'S70mndwd'),
      '#!/bin/sh\nprintf \'%s\\n\' "$1" > "' + daemonMarker + '"\n',
    );
    writeExecutable(
      path.join(root, 'etc', 'init.d', 'S80lighttpd'),
      '#!/bin/sh\nprintf \'%s\\n\' "$1" > "' + lighttpdMarker + '"\n',
    );

    const result = runScript('postrm', ['remove'], root, opkgProcessEnvironment(root, ['remove', 'mndw']));

    expect(result.status).toBe(0);
    expect(fs.readFileSync(daemonMarker, 'utf8')).toBe('stop\n');
    expect(fs.existsSync(lighttpdMarker)).toBe(false);
    expect(fs.existsSync(loader)).toBe(true);
    expect(fs.existsSync(runtime)).toBe(true);
    expect(fs.readFileSync(stateFile, 'utf8')).toBe('{"state":"keep"}\n');
    expect(fs.readFileSync(keyFile, 'utf8')).toBe('secret key\n');
    expect(fs.existsSync(path.join(root, 'var', 'run', 'mndwd.pid'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'share', 'www', 'mndw'))).toBe(false);
    expect(result.stdout).toContain(
      `rm -rf '${path.join(root, 'var', 'lib', 'mndw')}' '${path.join(root, 'var', 'lib', 'mndw-secrets')}'`,
    );
    expect(result.stdout).not.toContain('To remove the mndw feed');
    expect(result.stdout).not.toContain(path.join(root, 'etc', 'opkg', 'mndw-feed.conf'));
  });

  it('offers auto-installed base dependencies and plugin packages that have no dependents', () => {
    const root = makeRoot();
    const dataFile = path.join(root, 'var', 'lib', 'mndw', 'state.json');
    const secretFile = path.join(root, 'var', 'lib', 'mndw-secrets', 'rci-session.key');
    const statusFile = path.join(root, 'lib', 'opkg', 'status');
    const daemonPath = path.join(root, 'sbin', 'mndwd');
    const temporaryFiles = [
      'var/mndw/self-update.lock',
      'var/mndw/installed/mndw-0.0.4.ipk',
      'tmp/mndw/plugin-runtime/backend.sock',
      'var/log/mndwd.crash.log',
      'var/log/mndwd.crash.log.1',
      'tmp/mndwd.log',
      'tmp/mndwd.log.1',
      'var/run/mndwd.pid',
      'var/run/mndwd-device-url',
      'share/doc/mndw',
    ];

    fs.mkdirSync(path.dirname(dataFile), {recursive: true});
    fs.mkdirSync(path.dirname(secretFile), {recursive: true});
    fs.writeFileSync(dataFile, 'preserve');
    fs.writeFileSync(secretFile, 'preserve');

    const feedPaths = [
      'etc/opkg/mndw-feed.conf',
      'etc/opkg/keys/mndw-test-key.pub',
      'var/opkg-lists/mndw',
      'var/opkg-lists/mndw.sig',
    ];

    for (const relativePath of feedPaths) {
      const file = path.join(root, relativePath);

      fs.mkdirSync(path.dirname(file), {recursive: true});
      fs.writeFileSync(file, 'preserve');
    }

    fs.mkdirSync(path.dirname(statusFile), {recursive: true});
    fs.writeFileSync(
      statusFile,
      [
        'Package: mndw',
        'Status: install user installed',
        'Depends: ca-bundle, ttyd, wget-ssl',
        '',
        'Package: ttyd',
        'Status: install user installed',
        'Auto-Installed: yes',
        '',
        'Package: wget-ssl',
        'Status: install user installed',
        '',
        'Package: ca-bundle',
        'Status: install user installed',
        '',
        'Package: plugin-safe',
        'Status: install user installed',
        '',
        'Package: plugin-shared',
        'Status: install user installed',
        '',
        'Package: other-app',
        'Status: install user installed',
        'Depends: plugin-shared',
        '',
      ].join('\n'),
    );
    writeExecutable(
      daemonPath,
      '#!/bin/sh\nprintf "plugin-safe user-plugin\\nplugin-shared user-plugin\\nnot-installed user-plugin\\n"\n',
    );

    for (const relativePath of temporaryFiles) {
      const file = path.join(root, relativePath);

      if (relativePath === 'share/doc/mndw') {
        fs.mkdirSync(file, {recursive: true});
      } else {
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, 'temporary');
      }
    }

    const beforeRemove = runScript('prerm', ['remove'], root);

    expect(beforeRemove.status, `${beforeRemove.stdout}\n${beforeRemove.stderr}`).toBe(0);

    const result = runScript(
      'postrm',
      ['remove'],
      root,
      {
        ...opkgProcessEnvironment(root, ['remove', 'mndw']),
        MNDW_FEED_KEY_ID: 'mndw-test-key',
      },
    );
    const dataCommand =
      `rm -rf '${path.join(root, 'var', 'lib', 'mndw')}' '${path.join(root, 'var', 'lib', 'mndw-secrets')}'`
      + ' && opkg remove plugin-safe ttyd';

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('preserve');
    expect(fs.readFileSync(secretFile, 'utf8')).toBe('preserve');
    expect(fs.existsSync(path.join(root, 'var', 'mndw'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'tmp', 'mndw'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'var', 'log', 'mndwd.crash.log'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'var', 'log', 'mndwd.crash.log.1'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'tmp', 'mndwd.log'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'tmp', 'mndwd.log.1'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'var', 'run', 'mndwd.pid'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'var', 'run', 'mndwd-device-url'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'share', 'doc', 'mndw'))).toBe(false);
    expect(result.stdout).toContain(`  ${path.join(root, 'var', 'lib', 'mndw')}`);
    expect(result.stdout).toContain(`  ${path.join(root, 'var', 'lib', 'mndw-secrets')}`);
    expect(result.stdout).not.toContain('plugin-shared');
    expect(result.stdout).not.toContain('not-installed');
    expect(result.stdout).not.toContain('ca-bundle');
    expect(result.stdout).not.toContain('wget-ssl');
    expect(result.stdout).toContain(dataCommand);
    expect(result.stdout).toContain(
      `rm -f '${path.join(root, 'etc', 'opkg', 'mndw-feed.conf')}' '${
        path.join(root, 'etc', 'opkg', 'keys', 'mndw-test-key.pub')
      }' '${path.join(root, 'var', 'opkg-lists', 'mndw')}' '${path.join(root, 'var', 'opkg-lists', 'mndw.sig')}'`,
    );
  });

  it.each([
    {title: 'user-installed', flag: [], dependent: [], offered: false},
    {title: 'marked Auto-Installed: no', flag: ['Auto-Installed: no'], dependent: [], offered: false},
    {title: 'auto-installed', flag: ['Auto-Installed: yes'], dependent: [], offered: true},
    {
      title: 'auto-installed with another dependent',
      flag: ['Auto-Installed: yes'],
      dependent: ['', 'Package: other-app', 'Status: install user installed', 'Depends: wget-ssl'],
      offered: false,
    },
  ])('decides a base package that a plugin also lists by its install flag: $title', ({flag, dependent, offered}) => {
    const root = makeRoot();
    const statusFile = path.join(root, 'lib', 'opkg', 'status');

    fs.mkdirSync(path.dirname(statusFile), {recursive: true});
    fs.writeFileSync(
      statusFile,
      [
        'Package: wget-ssl',
        'Status: install user installed',
        ...flag,
        ...dependent,
        '',
      ].join('\n'),
    );
    writeExecutable(path.join(root, 'sbin', 'mndwd'), '#!/bin/sh\nprintf "wget-ssl user-plugin\\n"\n');

    const beforeRemove = runScript('prerm', ['remove'], root);

    expect(beforeRemove.status, `${beforeRemove.stdout}\n${beforeRemove.stderr}`).toBe(0);

    const result = runScript('postrm', ['remove'], root, opkgProcessEnvironment(root, ['remove', 'mndw']));

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

    if (offered) {
      expect(result.stdout).toContain('opkg remove wget-ssl');
    } else {
      expect(result.stdout).not.toContain('wget-ssl');
    }
  });

  it('migrates legacy user plugins before removing the app root', () => {
    const root = makeRoot();
    const legacyPlugin = path.join(root, 'share', 'www', 'mndw', 'user-plugins', 'sample-plugin', 'index.js');
    const daemonMarker = path.join(root, 'daemon-marker');
    const lighttpdMarker = path.join(root, 'lighttpd-marker');

    fs.mkdirSync(path.dirname(legacyPlugin), {recursive: true});
    fs.writeFileSync(legacyPlugin, 'plugin');
    writeExecutable(path.join(root, 'etc', 'init.d', 'S70mndwd'), `#!/bin/sh\necho stop > "${daemonMarker}"\n`);
    writeExecutable(path.join(root, 'etc', 'init.d', 'S80lighttpd'), `#!/bin/sh\necho restart > "${lighttpdMarker}"\n`);

    const result = runScript('postrm', ['remove'], root);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(
      fs.readFileSync(
        path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'sample-plugin', 'index.js'),
        'utf8',
      ),
    )
      .toBe('plugin');
    expect(fs.existsSync(path.join(root, 'share', 'www', 'mndw'))).toBe(false);
    expect(fs.readFileSync(daemonMarker, 'utf8')).toBe('stop\n');
    expect(fs.existsSync(lighttpdMarker)).toBe(false);
  });

  it('aborts removal without changing either copy on a legacy/durable collision', () => {
    const root = makeRoot();
    const legacyPlugin = path.join(root, 'share', 'www', 'mndw', 'user-plugins', 'sample-plugin', 'index.js');
    const durablePlugin = path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'sample-plugin', 'index.js');

    fs.mkdirSync(path.dirname(legacyPlugin), {recursive: true});
    fs.mkdirSync(path.dirname(durablePlugin), {recursive: true});
    fs.writeFileSync(legacyPlugin, 'legacy');
    fs.writeFileSync(durablePlugin, 'durable');

    const result = runScript('postrm', ['remove'], root);

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(path.join(root, 'share', 'www', 'mndw', 'user-plugins'))).toBe(true);
    expect(fs.readFileSync(legacyPlugin, 'utf8')).toBe('legacy');
    expect(fs.readFileSync(durablePlugin, 'utf8')).toBe('durable');
  });

  describe('opkg cache left by mndw before 0.5.0', () => {
    const cacheLine = 'option cache /opt/var/mndw/opkg-cache\n';
    const setup = (root: string) => ({
      feedConfig: path.join(root, 'etc', 'opkg', 'mndw-feed.conf'),
      opkgConfig: path.join(root, 'etc', 'opkg.conf'),
      cacheFile: path.join(root, 'var', 'mndw', 'opkg-cache', 'a.ipk'),
    });
    const writeCache = (cacheFile: string): void => {
      fs.mkdirSync(path.dirname(cacheFile), {recursive: true});
      fs.writeFileSync(cacheFile, 'package');
    };

    it('drops the cache line from the feed config and deletes the folder', () => {
      const root = makeRoot();
      const {feedConfig, cacheFile} = setup(root);

      fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
      fs.writeFileSync(feedConfig, `src/gz mndw X\n# note\n${cacheLine}option cache /mnt/my\n`);
      writeCache(cacheFile);

      const result = runScript('postrm', ['remove'], root);

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(fs.readFileSync(feedConfig, 'utf8')).toBe('src/gz mndw X\n# note\noption cache /mnt/my\n');
      expect(fs.existsSync(path.dirname(cacheFile))).toBe(false);
    });

    it('leaves a feed config without the cache line byte for byte unchanged', () => {
      const root = makeRoot();
      const {feedConfig, cacheFile} = setup(root);
      const oldTime = new Date('2000-01-01T00:00:00.000Z');

      fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
      fs.writeFileSync(feedConfig, 'src/gz mndw X\nuser edit');
      fs.utimesSync(feedConfig, oldTime, oldTime);
      writeCache(cacheFile);

      const oldMtime = fs.statSync(feedConfig).mtimeMs;
      const result = runScript('postrm', ['remove'], root);

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(fs.readFileSync(feedConfig, 'utf8')).toBe('src/gz mndw X\nuser edit');
      expect(fs.statSync(feedConfig).mtimeMs).toBe(oldMtime);
      expect(fs.existsSync(path.dirname(cacheFile))).toBe(false);
    });

    it('removes the legacy cache and warns while opkg.conf still names it', () => {
      const root = makeRoot();
      const {feedConfig, opkgConfig, cacheFile} = setup(root);

      fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
      fs.writeFileSync(feedConfig, `src/gz mndw X\n${cacheLine}`);
      fs.writeFileSync(opkgConfig, cacheLine);
      writeCache(cacheFile);

      const result = runScript('postrm', ['remove'], root);

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(fs.readFileSync(feedConfig, 'utf8')).toBe('src/gz mndw X\n');
      expect(fs.readFileSync(opkgConfig, 'utf8')).toBe(cacheLine);
      expect(fs.existsSync(path.dirname(cacheFile))).toBe(false);
      expect(result.stderr).toContain(opkgConfig);
    });

    it('removes the folder when there is no feed config', () => {
      const root = makeRoot();
      const {feedConfig, cacheFile} = setup(root);

      writeCache(cacheFile);

      const result = runScript('postrm', ['remove'], root);

      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      expect(fs.existsSync(feedConfig)).toBe(false);
      expect(fs.existsSync(path.dirname(cacheFile))).toBe(false);
    });

    it('leaves the line and the folder alone on upgrade', () => {
      const root = makeRoot();
      const {feedConfig, cacheFile} = setup(root);

      fs.mkdirSync(path.dirname(feedConfig), {recursive: true});
      fs.writeFileSync(feedConfig, `src/gz mndw X\n${cacheLine}`);
      writeCache(cacheFile);

      expect(runScript('postrm', ['upgrade'], root).status).toBe(0);
      expect(fs.readFileSync(feedConfig, 'utf8')).toBe(`src/gz mndw X\n${cacheLine}`);
      expect(fs.existsSync(cacheFile)).toBe(true);
    });
  });

  it('preserves durable user-plugin and staging data on purge', () => {
    const root = makeRoot();
    const durableFile = path.join(root, 'var', 'lib', 'mndw', 'user-plugins', 'existing', 'index.js');
    const stagingFile = path.join(root, 'var', 'lib', 'mndw', 'staging', 'pending.zip');

    fs.mkdirSync(path.dirname(durableFile), {recursive: true});
    fs.mkdirSync(path.dirname(stagingFile), {recursive: true});
    fs.writeFileSync(durableFile, 'durable');
    fs.writeFileSync(stagingFile, 'staged');

    const result = runScript('postrm', ['purge'], root);

    expect(result.status).toBe(0);
    expect(fs.readFileSync(durableFile, 'utf8')).toBe('durable');
    expect(fs.readFileSync(stagingFile, 'utf8')).toBe('staged');
  });
});

describe('packaging conffiles', () => {
  it('keeps generated lighttpd files out of opkg conffiles', () => {
    const conffiles = fs.readFileSync(path.join(packagingRoot, 'conffiles'), 'utf8');

    expect(conffiles).toContain('/opt/etc/mndw.conf');
    expect(conffiles).not.toContain('80-mndw.conf');
    expect(conffiles).not.toContain('81-mndw.conf');
  });
});
