import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const scriptSource = path.join(repoRoot, 'build', 'packaging', 'push-ipk.sh');
const fixtures: string[] = [];
const version = '1.2.3-test+4';
const ipkName = `mndw_${version}_mipsel-3.4.ipk`;

const writeExecutable = (file: string, content: string): void => {
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o755);
};

const makeFixture = (): {root: string; script: string; bin: string; log: string; remotePackage: string} => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-push-ipk-'));
  const script = path.join(root, 'build', 'packaging', 'push-ipk.sh');
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'commands.log');
  const remotePackage = path.join(root, 'remote-package');

  fixtures.push(root);
  fs.mkdirSync(path.dirname(script), {recursive: true});
  fs.mkdirSync(bin, {recursive: true});
  fs.copyFileSync(scriptSource, script);
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({version}));
  writeExecutable(
    path.join(bin, 'ssh'),
    '#!/bin/sh\nset -eu\n'
      + 'printf "ssh" >> "$FAKE_LOG"; for arg do printf "\\t%s" "$arg" >> "$FAKE_LOG"; done; printf "\\n" >> "$FAKE_LOG"\n'
      + '[ "$#" -eq 6 ] && [ "$1" = -o ] && [ "$2" = BatchMode=yes ] && [ "$3" = -o ] && [ "$4" = ConnectTimeout=10 ] || exit 92\n'
      + 'command=$6\n'
      + 'case "$command" in "export PATH=/opt/sbin:/opt/bin:\\$PATH; "*) ;; *) exit 93 ;; esac\n'
      + 'if [ "${FAKE_SSH_FAIL_FIRST:-0}" = 1 ]; then printf "%s\\n" "Permission denied" >&2; exit 255; fi\n'
      + 'action=${command#*; }\n'
      + 'case "$action" in\n'
      + '  "opkg print-architecture") [ "${FAKE_ARCH_STATUS:-0}" -eq 0 ] || exit "$FAKE_ARCH_STATUS"; printf "%s\\n" "$FAKE_ARCH_OUTPUT" ;;\n'
      + '  "opkg install --force-reinstall "*) [ "${FAKE_INSTALL_STATUS:-0}" -eq 0 ] || exit "$FAKE_INSTALL_STATUS" ;;\n'
      + '  "rm -f /opt/tmp/"*) [ "${FAKE_CLEANUP_STATUS:-0}" -eq 0 ] || exit "$FAKE_CLEANUP_STATUS"; rm -f "$FAKE_REMOTE_PACKAGE" ;;\n'
      + '  *) exit 94 ;;\n'
      + 'esac\n',
  );
  writeExecutable(
    path.join(bin, 'scp'),
    '#!/bin/sh\nset -eu\n'
      + '[ "$#" -eq 7 ] && [ "$1" = -o ] && [ "$2" = BatchMode=yes ] && [ "$3" = -o ] && [ "$4" = ConnectTimeout=10 ] && [ "$5" = -O ] || exit 95\n'
      + 'printf "scp" >> "$FAKE_LOG"; for arg do printf "\\t%s" "$arg" >> "$FAKE_LOG"; done; printf "\\n" >> "$FAKE_LOG"\n'
      + '[ "${FAKE_SCP_STATUS:-0}" -eq 0 ] || exit "$FAKE_SCP_STATUS"\n'
      + 'cp "$6" "$FAKE_REMOTE_PACKAGE"\n',
  );
  writeExecutable(
    path.join(bin, 'pnpm'),
    '#!/bin/sh\nset -eu\n'
      + 'printf "pnpm" >> "$FAKE_LOG"; for arg do printf "\\t%s" "$arg" >> "$FAKE_LOG"; done; printf "\\n" >> "$FAKE_LOG"\n'
      + '[ "$1" = build-ipk ] && [ "$2" = --arch ] || exit 95\n'
      + '[ "${FAKE_BUILD_STATUS:-0}" -eq 0 ] || exit "$FAKE_BUILD_STATUS"\n'
      + 'case "$3" in\n'
      + '  aarch64) arch=aarch64-3.10 ;; mips) arch=mips-3.4 ;; mipsel) arch=mipsel-3.4 ;; *) exit 96 ;;\n'
      + 'esac\n'
      + 'mkdir -p out\n: > "out/mndw_${FAKE_VERSION}_${arch}.ipk"\n'
      + ': > "out/mndw_0.0.0_${arch}.ipk"\n',
  );

  return {root, script, bin, log, remotePackage};
};

const runPush = (
  fixture: ReturnType<typeof makeFixture>,
  args: string[],
  extraEnv: NodeJS.ProcessEnv = {},
) => {
  return spawnSync(
    '/bin/sh',
    [fixture.script, ...args],
    {
      cwd: fixture.root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: fixture.bin + path.delimiter + (process.env.PATH ?? ''),
        FAKE_LOG: fixture.log,
        FAKE_REMOTE_PACKAGE: fixture.remotePackage,
        FAKE_VERSION: version,
        FAKE_ARCH_OUTPUT: 'arch mipsel-3.4 50\narch mips-3.4 60',
        ...extraEnv,
      },
    },
  );
};

afterEach(() => {
  for (const root of fixtures.splice(0)) {
    fs.rmSync(root, {recursive: true, force: true});
  }
});

describe('push-ipk', () => {
  it('uses the first supported opkg architecture and removes the uploaded package after install', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, ['dev_1810']);
    const output = String(result.stdout) + '\n' + String(result.stderr);
    const remotePrefix = 'export PATH=/opt/sbin:/opt/bin:$PATH; ';

    const outputLines = output.trim().split('\n');

    expect(result.status, output).toBe(0);
    expect(output).toContain('push-ipk: arch: mipsel-3.4 → mipsel');
    expect(output).toContain(`push-ipk: built: out/${ipkName}`);
    expect(output).toContain(`push-ipk: uploaded: dev_1810:/opt/tmp/${ipkName}`);
    expect(output).toContain('push-ipk: installed');
    expect(outputLines.every((line) => line.startsWith('push-ipk:'))).toBe(true);
    expect(fs.readFileSync(fixture.log, 'utf8')).toBe(
      `ssh\t-o\tBatchMode=yes\t-o\tConnectTimeout=10\tdev_1810\t${remotePrefix}opkg print-architecture\n`
        + 'pnpm\tbuild-ipk\t--arch\tmipsel\n'
        + `scp\t-o\tBatchMode=yes\t-o\tConnectTimeout=10\t-O\tout/${ipkName}\tdev_1810:/opt/tmp/${ipkName}\n`
        + `ssh\t-o\tBatchMode=yes\t-o\tConnectTimeout=10\tdev_1810\t${remotePrefix}opkg install --force-reinstall /opt/tmp/${ipkName}\n`
        + `ssh\t-o\tBatchMode=yes\t-o\tConnectTimeout=10\tdev_1810\t${remotePrefix}rm -f /opt/tmp/${ipkName}\n`,
    );
    expect(fs.existsSync(fixture.remotePackage)).toBe(false);
  });

  it('stops before build and upload when the device has no supported architecture', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, ['dev_unknown'], {FAKE_ARCH_OUTPUT: 'arch mipsel 50'});
    const output = String(result.stdout) + '\n' + String(result.stderr);

    expect(result.status).not.toBe(0);
    expect(output).toContain('device has no supported opkg architecture');
    expect(fs.readFileSync(fixture.log, 'utf8')).toBe(
      'ssh\t-o\tBatchMode=yes\t-o\tConnectTimeout=10\tdev_unknown\texport PATH=/opt/sbin:/opt/bin:$PATH; opkg print-architecture\n',
    );
    expect(fs.existsSync(path.join(fixture.root, 'out'))).toBe(false);
    expect(fs.existsSync(fixture.remotePackage)).toBe(false);
  });

  it('preserves the uploaded package and install exit status when installation fails', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, ['dev_3811'], {FAKE_INSTALL_STATUS: '17'});
    const output = String(result.stdout) + '\n' + String(result.stderr);

    expect(result.status, output).toBe(17);
    expect(output).toContain(`push-ipk: install failed; package left at dev_3811:/opt/tmp/${ipkName}`);
    expect(fs.existsSync(fixture.remotePackage)).toBe(true);
    expect(fs.readFileSync(fixture.log, 'utf8')).not.toContain('rm -f /opt/tmp/');
  });

  it('shows usage and does not invoke tools when no host is supplied', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, []);
    const output = String(result.stdout) + '\n' + String(result.stderr);

    expect(result.status).toBe(2);
    expect(output).toContain('push-ipk: usage: pnpm push-ipk <host>');
    expect(fs.existsSync(fixture.log)).toBe(false);
  });
});

describe('push-ipk ssh failures', () => {
  it('fails before build and upload when the first key-only ssh check fails', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, ['dev_1810'], {FAKE_SSH_FAIL_FIRST: '1'});
    const output = String(result.stdout) + '\n' + String(result.stderr);

    expect(result.status, output).toBe(255);
    expect(output).toContain('Permission denied');
    expect(output).toContain(
      'push-ipk: cannot log in to dev_1810 with an ssh key (BatchMode). Set up key login on the device\'s Entware ssh server first.',
    );
    expect(fs.readFileSync(fixture.log, 'utf8')).toBe(
      'ssh\t-o\tBatchMode=yes\t-o\tConnectTimeout=10\tdev_1810\texport PATH=/opt/sbin:/opt/bin:$PATH; opkg print-architecture\n',
    );
    expect(fs.existsSync(path.join(fixture.root, 'out'))).toBe(false);
    expect(fs.existsSync(fixture.remotePackage)).toBe(false);
  });

  it('reports architecture command failures separately from SSH key failures', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, ['dev_1810'], {FAKE_ARCH_STATUS: '127'});
    const output = String(result.stdout) + '\n' + String(result.stderr);

    expect(result.status, output).toBe(127);
    expect(output).toContain('push-ipk: opkg print-architecture failed on dev_1810 (exit 127)');
    expect(output).not.toContain('cannot log in');
    expect(fs.existsSync(path.join(fixture.root, 'out'))).toBe(false);
    expect(fs.existsSync(fixture.remotePackage)).toBe(false);
  });
});

describe('push-ipk failure handling', () => {
  it('warns when cleanup fails but reports successful install with exit zero', () => {
    const fixture = makeFixture();
    const result = runPush(fixture, ['dev_1810'], {FAKE_CLEANUP_STATUS: '44'});
    const output = String(result.stdout) + '\n' + String(result.stderr);
    const warning = `push-ipk: warning: installed but could not remove dev_1810:/opt/tmp/${ipkName}`;

    expect(result.status, output).toBe(0);
    expect(output).toContain(warning);
    expect(output).toContain('push-ipk: installed');
    expect(fs.existsSync(fixture.remotePackage)).toBe(true);
  });

  it('reports build and upload failures with the tool exit code', () => {
    const buildFixture = makeFixture();
    const buildResult = runPush(buildFixture, ['dev_1810'], {FAKE_BUILD_STATUS: '23'});
    const buildOutput = String(buildResult.stdout) + '\n' + String(buildResult.stderr);

    expect(buildResult.status, buildOutput).toBe(23);
    expect(buildOutput).toContain('push-ipk: build failed (exit 23)');
    expect(buildOutput).not.toContain('push-ipk: uploaded:');
    expect(fs.existsSync(buildFixture.remotePackage)).toBe(false);

    const scpFixture = makeFixture();
    const scpResult = runPush(scpFixture, ['dev_1810'], {FAKE_SCP_STATUS: '24'});
    const scpOutput = String(scpResult.stdout) + '\n' + String(scpResult.stderr);

    expect(scpResult.status, scpOutput).toBe(24);
    expect(scpOutput).toContain(`push-ipk: upload to dev_1810:/opt/tmp/${ipkName} failed (exit 24)`);
    expect(fs.existsSync(scpFixture.remotePackage)).toBe(false);
    expect(fs.readFileSync(scpFixture.log, 'utf8')).not.toContain('opkg install');
  });
});
