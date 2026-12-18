// @vitest-environment node
import {spawn, spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {WebSocketServer} from 'ws';

import {compareHop, cpuShares, parseSnapshot, voidReasons} from './hop.js';

const script = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));

// The routers run BusyBox ash; where BusyBox exists here too, the scripts are run with it.
const SHELL = spawnSync('busybox', ['sh', '-c', 'true']).status === 0 ? ['busybox', 'sh'] : ['sh'];

const runShell = (args, env = {}) => {
  const [command, ...prefix] = SHELL;

  return spawnSync(command, [...prefix, ...args], {encoding: 'utf8', env: {PATH: process.env.PATH, ...env}});
};

/** One fake `/proc/<pid>`: `[pid, ppid, comm, state, utime, stime, argv]`. */
const writeProcess = (root, [pid, ppid, comm, state, utime, stime, argv]) => {
  const fields = [state, ppid, pid, pid, 0, -1, 0, 0, 0, 0, 0, utime, stime, 0, 0, 20, 0, 1, 0, 1];

  mkdirSync(join(root, String(pid)), {recursive: true});
  writeFileSync(join(root, String(pid), 'stat'), `${pid} (${comm}) ${fields.join(' ')}\n`);
  writeFileSync(join(root, String(pid), 'cmdline'), argv.map((part) => `${part}\0`).join(''));
};

const runAsync = (command, args, env) =>
  new Promise((resolve) => {
    const child = spawn(command, args, {env});
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => resolve({status, stdout, stderr}));
  });

describe('the device scripts', () => {
  it.each(['measure.sh', 'negative.sh', 'procs.sh'])('%s parses', (name) => {
    const result = runShell(['-n', script(name)]);

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});

// An ssh session's PATH finds the firmware's /bin/sh first, which has no `-s`: the kit must name Entware's shell.
// The fake ssh logs its arguments and fails the way that shell does.
describe('the shell on the router', () => {
  let root;
  let env;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-router-shell-'));
    mkdirSync(join(root, 'bin'));
    writeFileSync(
      join(root, 'bin', 'ssh'),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >>"$SSH_LOG"\ncat >/dev/null\necho \'Invalid option "-s"\' >&2\nexit 2\n',
      {mode: 0o755},
    );
    env = {PATH: `${join(root, 'bin')}:${process.env.PATH}`, SSH_LOG: join(root, 'ssh.log')};
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  const sshCalls = () => spawnSync('cat', [env.SSH_LOG], {encoding: 'utf8'}).stdout.trim().split('\n');

  it('negative.sh pipes procs.sh to /opt/bin/sh and stops before the cases when that fails', () => {
    const result = spawnSync('sh', [
      script('negative.sh'),
      '--ssh',
      'r',
      '--url',
      'http://127.0.0.1:9',
      '--plugin',
      'tw',
      '--route',
      'stream',
    ], {
      encoding: 'utf8',
      env,
    });

    expect(sshCalls()).toEqual(['r /opt/bin/sh -s -- tw']);
    expect(result.stdout).toContain('procs.sh on r failed (status 2): Invalid option "-s"');
    expect(result.stdout).toContain('FAIL preflight tw');
    expect(result.status).toBe(1);
  });

  it('hop.js pipes procs.sh to /opt/bin/sh', () => {
    const result = spawnSync(
      process.execPath,
      [script('hop.js'), '--ssh', 'r', '--url', 'http://127.0.0.1:9', '--plugin', 'tw', '--route', 'stream'],
      {encoding: 'utf8', env},
    );

    expect(sshCalls()).toEqual(['r /opt/bin/sh -s -- --uptime tw']);
    expect(result.stderr).toContain('procs.sh on r failed: Invalid option "-s"');
    expect(result.status).toBe(1);
  });
});

// A fake /proc: the daemon 100, a native plugin `tw-nim` (host, guest, a shell running lines.sh with a sleep below
// it), a Lua host of a plugin whose name starts the same, a Go service, and a process outside the daemon's tree.
const PROCESSES = [
  [100, 1, 'mndwd', 'S', 50, 25, ['/opt/sbin/mndwd', '--frontend-dir', '/opt/share/www/mndw']],
  [200, 100, 'host', 'S', 7, 3, ['/opt/sbin/mndwd', 'backend', 'host', '--guest', '/p/tw-nim/backend/tw-nim']],
  [201, 200, 'tw-nim', 'S', 2, 1, ['/p/tw-nim/backend/tw-nim']],
  [202, 200, 'sh', 'S', 0, 0, ['sh', '/p/tw-nim/backend/lines.sh', 'hang']],
  [203, 202, 'odd) S 9 (name', 'S', 1, 1, ['sleep', '3600']],
  [300, 100, 'host', 'S', 4, 4, ['/opt/sbin/mndwd', 'backend', 'host', '--lua', '/p/tw-nim-1/backend/main.lua']],
  [301, 300, 'sh', 'Z', 0, 0, []],
  [400, 100, 'tw', 'S', 9, 9, ['/p/tw/backend/tw']],
  [500, 1, 'ash', 'S', 0, 0, ['ash']],
];

describe('procs.sh', () => {
  let root;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'mndw-procs-'));

    for (const entry of PROCESSES) {
      writeProcess(root, entry);
    }

    writeFileSync(join(root, 'uptime'), '12345.67 999.00\n');
  });

  afterEach(() => {
    rmSync(root, {recursive: true, force: true});
  });

  const procs = (...args) => runShell([script('procs.sh'), ...args], {PROC_ROOT: root, MNDWD_PID: '100'});
  const lines = (result) => result.stdout.trim().split('\n').map((line) => line.replace(/ cmd=.*$/, '')).sort();

  it('lists the daemon tree with roles, ticks and plugins', () => {
    const result = procs();

    expect(result.status).toBe(0);
    expect(lines(result)).toEqual([
      'role=child pid=202 ppid=200 state=S ticks=0 plugin=tw-nim',
      'role=child pid=203 ppid=202 state=S ticks=2 plugin=tw-nim',
      'role=child pid=301 ppid=300 state=Z ticks=0 plugin=tw-nim-1',
      'role=daemon pid=100 ppid=1 state=S ticks=75 plugin=-',
      'role=guest pid=201 ppid=200 state=S ticks=3 plugin=tw-nim',
      'role=host pid=200 ppid=100 state=S ticks=10 plugin=tw-nim',
      'role=host pid=300 ppid=100 state=S ticks=8 plugin=tw-nim-1',
      'role=service pid=400 ppid=100 state=S ticks=18 plugin=tw',
    ]);
  });

  it('keeps one plugin by its exact name, with the uptime first', () => {
    const result = procs('--uptime', 'tw-nim');
    const snapshot = parseSnapshot(result.stdout);

    expect(result.stdout.split('\n')[0]).toBe('uptime=12345.67');
    expect(snapshot.uptime).toBe(12345.67);
    expect(snapshot.processes.map(({role, pid}) => `${role} ${pid}`).sort()).toEqual([
      'child 202',
      'child 203',
      'daemon 100',
      'guest 201',
      'host 200',
    ]);
  });

  it('tells a live pid, a zombie and a fake pid apart', () => {
    const result = procs('--alive', '203', '301', '99999');

    expect(result.stdout.trim().split('\n')).toEqual([
      'pid=203 alive state=S',
      'pid=301 alive state=Z',
      'pid=99999 gone',
    ]);
    expect(result.status).toBe(1);
  });

  it('succeeds once every pid is gone', () => {
    const result = procs('--alive', '99998', '99999');

    expect(result.stdout.trim().split('\n')).toEqual(['pid=99998 gone', 'pid=99999 gone']);
    expect(result.status).toBe(0);
  });

  it('refuses --alive without a pid, so an empty list never reads as all gone', () => {
    const result = procs('--alive');

    expect(result.stdout).toBe('');
    expect(result.status).toBe(2);
  });

  it('refuses a daemon pid without a process', () => {
    const result = runShell([script('procs.sh')], {PROC_ROOT: root, MNDWD_PID: '99999'});

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('99999');
  });
});

const snapshot = (uptime, entries) => ({
  uptime,
  processes: entries.map(([role, pid, ticks]) => ({role, pid, ticks, plugin: 'p'})),
});

describe('the hop arithmetic', () => {
  it('turns tick differences into shares of one core, the daemon apart', () => {
    const before = snapshot(100, [['daemon', 1, 1000], ['host', 2, 50], ['guest', 3, 10], ['child', 4, 0]]);
    const after = snapshot(130, [['daemon', 1, 1600], ['host', 2, 350], ['guest', 3, 160], ['child', 5, 7]]);

    expect(cpuShares(before, after)).toEqual({
      seconds: 30,
      plugin: 0.15,
      daemon: 0.2,
      roles: {host: 0.1, guest: 0.05},
      changed: [],
    });
  });

  it('marks a side void when a host came or went, or the sender fell behind the rate', () => {
    const restarted = cpuShares(snapshot(100, [['host', 2, 50]]), snapshot(130, [['host', 7, 60]]));
    const entry = {plugin: 'p', rate: 100, lateMs: 3, cpu: restarted};

    expect(voidReasons(entry)).toEqual(['processes of p came or went: 2 7']);
    expect(voidReasons({...entry, lateMs: 10.5, cpu: {...restarted, changed: []}})).toEqual([
      'the sender fell 10.5 ms behind the rate on p',
    ]);
    expect(voidReasons({...entry, lateMs: 10, cpu: {...restarted, changed: []}})).toEqual([]);
  });

  it('refuses snapshots that are not in order', () => {
    expect(() => cpuShares(snapshot(130, []), snapshot(130, []))).toThrow('0 s apart');
  });

  it('measures the hop against the baseline and its limits', () => {
    const baseline = {cpu: {plugin: 0.2}, echo: {p95: 3}};

    expect(compareHop(baseline, {cpu: {plugin: 0.25}, echo: {p95: 4.5}})).toEqual({
      cpuShare: 0.05,
      p95Ms: 1.5,
      over: false,
    });
    expect(compareHop(baseline, {cpu: {plugin: 0.31}, echo: {p95: 4}}).over).toBe(true);
    expect(compareHop(baseline, {cpu: {plugin: 0.2}, echo: {p95: 8.01}}).over).toBe(true);
  });
});

// A fake router on this machine: `ssh` runs procs.sh over a fake /proc (Entware's shell mapped to the local one), and a
// small server stands in for mndwd's plugin routes. A `hang` mode gets a child process 300 a moment after
// `started`, which goes when the connection closes; other valid modes complete; a bare `start` is the echo.
describe('the kit against a fake router', () => {
  let root;
  let proc;
  let env;
  let server;
  let url;
  let onConnection;

  const DAEMON = [100, 1, 'mndwd', 'S', 50, 25, ['/opt/sbin/mndwd']];
  const HOST = [200, 100, 'host', 'S', 1, 1, ['/opt/sbin/mndwd', 'backend', 'host', '--guest', '/p/tw/backend/tw']];
  const GUEST = [201, 200, 'tw', 'S', 1, 1, ['/p/tw/backend/tw']];
  const STALE = [202, 200, 'sleep', 'S', 0, 0, ['sleep', '3600']];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'mndw-fake-router-'));
    proc = join(root, 'proc');
    mkdirSync(join(root, 'bin'));

    for (const entry of [DAEMON, HOST, GUEST]) {
      writeProcess(proc, entry);
    }

    writeFileSync(join(proc, 'uptime'), '1000.00 1.00\n');
    // Call n of ssh first moves what the test put in stash-<n> into the fake /proc.
    writeFileSync(
      join(root, 'bin', 'ssh'),
      [
        '#!/bin/sh',
        'n=$(($(cat "$ROOT/calls" 2>/dev/null || echo 0) + 1)); echo "$n" >"$ROOT/calls"',
        'if [ -d "$ROOT/stash-$n" ]; then mv "$ROOT/stash-$n"/* "$PROC_ROOT"/; fi',
        'shift',
        'if [ "$1" = /opt/bin/sh ]; then shift; set -- sh "$@"; fi',
        'exec "$@"',
        '',
      ].join('\n'),
      {mode: 0o755},
    );
    env = {PATH: `${join(root, 'bin')}:${process.env.PATH}`, ROOT: root, PROC_ROOT: proc, MNDWD_PID: '100'};
    onConnection = () => {};

    let activeRuns = 0;

    server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(request.url === '/api/plugins/tw/state' ? JSON.stringify({activeRuns}) : '{}');
    });

    const sockets = new WebSocketServer({server, path: '/ws/plugins/tw/stream'});

    sockets.on('connection', (socket) => {
      let running = false;

      onConnection();
      socket.on('message', (data) => {
        const message = JSON.parse(String(data));
        const send = (value) => socket.send(JSON.stringify(value));

        if (message.mode === undefined) {
          send({type: 'error', code: 'INVALID_INPUT'});

          return;
        }

        running = true;
        activeRuns += 1;
        send({type: 'started'});

        if (message.mode === 'hang') {
          setTimeout(() => running && writeProcess(proc, [300, 200, 'sleep', 'S', 0, 0, ['sleep', '3600']]), 700);
        } else {
          send({type: 'line', n: 1, text: `${message.mode} line 1`});
          running = false;
          activeRuns -= 1;
          send({type: 'done', status: 'completed'});
        }
      });
      socket.on('close', () => {
        if (running) {
          running = false;
          activeRuns -= 1;
          rmSync(join(proc, '300'), {recursive: true, force: true});
        }
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, {recursive: true, force: true});
  });

  const negative = (...args) =>
    runAsync(
      'sh',
      [script('negative.sh'), '--ssh', 'r', '--url', url, '--plugin', 'tw', '--route', 'stream', ...args],
      env,
    );

  it('negative.sh stops before the cases on a leftover run process and prints how to remove it', async () => {
    writeProcess(proc, STALE);

    const result = await negative();

    expect(result.stdout).toContain('leftover mode processes of tw on r:');
    expect(result.stdout).toContain('remove them with: ssh r kill -KILL 202');
    expect(result.stdout).toContain('FAIL preflight tw');
    expect(result.stdout).not.toContain('== disconnect');
    expect(result.status).toBe(1);
  });

  it('negative.sh waits for its own run process and does not take a leftover for it', async () => {
    // The leftover appears after the preflight (ssh call 1), before the case's own first listing (call 2).
    writeProcess(join(root, 'stash-2'), STALE);

    const result = await negative('--case', 'disconnect');

    expect(result.stdout).toContain('gone after');
    expect(result.stdout).toMatch(/gone after \d+ s: 300\n/);
    expect(result.stdout).toContain('state HTTP 200 activeRuns=0');
    expect(result.stdout).toContain('PASS disconnect tw');
    expect(result.status).toBe(0);
  }, 20_000);

  it('hop.js prints VOID and exits 1 when the host restarted during the load', async () => {
    onConnection = () => {
      rmSync(join(proc, '200'), {recursive: true, force: true});
      writeProcess(proc, [210, 100, 'host', 'S', 1, 1, HOST[6]]);
      writeFileSync(join(proc, 'uptime'), '1001.00 1.00\n');
    };

    const result = await runAsync(
      process.execPath,
      [
        script('hop.js'),
        '--ssh',
        'r',
        '--url',
        url,
        '--plugin',
        'tw',
        '--route',
        'stream',
        '--rate',
        '20',
        '--seconds',
        '0.5',
      ],
      env,
    );

    expect(result.stdout).toContain('tw: VOID (processes of tw came or went: 200 201 210');
    expect(result.status).toBe(1);
  }, 20_000);
});
