import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {type TarFileEntry, buildIpk, writeTarGz} from './build-ipk.js';
import {main} from './verify-ipk-eol.js';

async function buildFixture(
  outDir: string,
  controlEntries: readonly TarFileEntry[],
  dataEntries: readonly TarFileEntry[],
): Promise<string> {
  const controlTar = path.join(outDir, 'control.tar.gz');
  const dataTar = path.join(outDir, 'data.tar.gz');

  await writeTarGz(controlEntries, controlTar);
  await writeTarGz(dataEntries, dataTar);

  return await buildIpk(dataTar, controlTar, outDir, '1.0.0', 'all');
}

async function runCheck(ipkPath: string): Promise<{status: number; output: string}> {
  const output: string[] = [];
  const status = await main([ipkPath], (line) => output.push(line), (line) => output.push(line));

  return {status, output: output.join('\n')};
}

describe('verify-ipk-eol', () => {
  let outDir: string;

  beforeEach(() => {
    outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-ipk-eol-'));
  });

  afterEach(() => {
    fs.rmSync(outDir, {recursive: true, force: true});
  });

  it('accepts a clean ipk and prints Architecture value bytes', async () => {
    const ipkPath = await buildFixture(
      outDir,
      [{name: './control', mode: 0o644, content: Buffer.from('Package: mndw\nArchitecture: all\n')}],
      [
        {name: './opt/bin/launch', mode: 0o755, content: Buffer.from('#!/bin/sh\necho ready\n')},
        {name: './opt/etc/mndw.conf', mode: 0o600, content: Buffer.from('workers=4\n')},
        {name: './opt/etc/ndm/hook', mode: 0o755, content: Buffer.from('hook\n')},
        {name: './opt/share/www/app.bin', mode: 0o644, content: Buffer.from([0x7f, 0x45, 0x0d, 0x0a])},
      ],
    );

    const result = await runCheck(ipkPath);

    expect(result.status).toBe(0);
    expect(result.output).toContain('Architecture value bytes (hex): 61 6c 6c');
    expect(result.output).toContain('No CR found in checked IPK files.');
  });

  it('reports CR in control, script, config, and NDMS entries and exits non-zero', async () => {
    const ipkPath = await buildFixture(
      outDir,
      [
        {name: './control', mode: 0o644, content: Buffer.from('Package: mndw\r\nArchitecture: aarch64-3.10\r\n')},
        {name: './preinst', mode: 0o755, content: Buffer.from('#!/bin/sh\r\nexit 0\r\n')},
      ],
      [
        {name: './opt/bin/launch', mode: 0o755, content: Buffer.from('#!/bin/sh\r\necho ready\r\n')},
        {name: './opt/etc/mndw.conf', mode: 0o600, content: Buffer.from('workers=4\r\n')},
        {name: './opt/etc/ndm/hook', mode: 0o755, content: Buffer.from('hook\r\n')},
        {name: './opt/share/www/app.bin', mode: 0o644, content: Buffer.from([0x7f, 0x45, 0x0d, 0x0a])},
      ],
    );

    const result = await runCheck(ipkPath);

    expect(result.status).toBe(1);
    expect(result.output).toContain('Architecture value bytes (hex): 61 61 72 63 68 36 34 2d 33 2e 31 30 0d');
    expect(result.output).toContain('CR in control.tar entry ./control');
    expect(result.output).toContain('CR in control.tar entry ./preinst');
    expect(result.output).toContain('CR in data.tar entry ./opt/bin/launch');
    expect(result.output).toContain('CR in data.tar entry ./opt/etc/mndw.conf');
    expect(result.output).toContain('CR in data.tar entry ./opt/etc/ndm/hook');
    expect(result.output).not.toContain('app.bin');
  });
});
