import {describe, expect, it, vi} from 'vitest';

import {CliError} from './errors.js';
import {MAX_CONTROL_PATH_BYTES, type SshMasterDeps, type SshRun, openSshMaster} from './dev-ssh.js';

function deps(run: SshRun, tmpdir = '/tmp'): SshMasterDeps & {removeDir: ReturnType<typeof vi.fn>} {
  return {
    run,
    tmpdir: () => tmpdir,
    makeDir: vi.fn((prefix: string) => `${prefix}Ab12Cd`),
    removeDir: vi.fn(),
  };
}

const ok: SshRun = () => Promise.resolve({status: 0, stderr: ''});

describe('openSshMaster', () => {
  it('opens one master with a key only, on a short control path, and runs true through it', async () => {
    const run = vi.fn(ok);
    const master = await openSshMaster('root@192.168.1.1:2222', deps(run));

    expect(master.controlPath).toBe('/tmp/mndw-ssh-Ab12Cd/m');
    expect(Buffer.byteLength(master.controlPath)).toBeLessThanOrEqual(MAX_CONTROL_PATH_BYTES);
    expect(run).toHaveBeenCalledTimes(1);

    const args = run.mock.calls[0]?.[0] ?? [];

    expect(args).toEqual(expect.arrayContaining(['ControlMaster=yes', 'BatchMode=yes', '-S', master.controlPath]));
    expect(args.slice(-4)).toEqual(['-p', '2222', 'root@192.168.1.1', 'true']);
    expect(JSON.parse(master.setting({program: 'traceroute', dir: '/src/p/test/scenarios'}))).toEqual({
      target: 'root@192.168.1.1:2222',
      control: '/tmp/mndw-ssh-Ab12Cd/m',
      record: {program: 'traceroute', dir: '/src/p/test/scenarios'},
    });
  });

  it('refuses a control path that a Unix socket cannot hold and names TMPDIR, before it runs ssh', async () => {
    const run = vi.fn(ok);
    const long = deps(run, `/var/folders/${'x'.repeat(80)}/T`);

    await expect(openSshMaster('root@router', long)).rejects.toThrow(/TMPDIR/);
    expect(run).not.toHaveBeenCalled();
    expect(long.removeDir).toHaveBeenCalledTimes(1);
  });

  it('stops with ssh\'s own message and the key requirement when the start check fails', async () => {
    const failing = deps(() => Promise.resolve({status: 255, stderr: 'root@router: Permission denied (publickey).\n'}));
    const opening = openSshMaster('root@router', failing);

    await expect(opening).rejects.toThrow(CliError);
    await expect(opening).rejects.toThrow(/Permission denied \(publickey\)[\s\S]*needs key-based SSH access/);
    expect(failing.removeDir).toHaveBeenCalledWith('/tmp/mndw-ssh-Ab12Cd');
  });

  it('names the missing OpenSSH client', async () => {
    const missing = deps(() => Promise.resolve({status: null, stderr: '', error: new Error('spawn ssh ENOENT')}));

    await expect(openSshMaster('root@router', missing)).rejects.toThrow(/OpenSSH client/);
  });

  it('takes off a port only in the 16-bit range, as the daemon does', async () => {
    const run = vi.fn(ok);

    await openSshMaster('root@router:99999', deps(run));

    expect(run.mock.calls[0]?.[0].slice(-2)).toEqual(['root@router:99999', 'true']);
    expect(run.mock.calls[0]?.[0]).not.toContain('-p');
  });

  it('refuses a target that ssh would read as an option', async () => {
    await expect(openSshMaster('-oProxyCommand=x', deps(ok))).rejects.toThrow(CliError);
  });

  it('closes the master and removes its directory once', async () => {
    const run = vi.fn(ok);
    const local = deps(run);
    const master = await openSshMaster('root@router', local);

    await master.close();
    await master.close();

    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]?.[0]).toEqual(['-S', '/tmp/mndw-ssh-Ab12Cd/m', '-O', 'exit', 'root@router']);
    expect(local.removeDir).toHaveBeenCalledTimes(1);
  });
});
