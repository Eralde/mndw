import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';

import {isMainModule} from '../../../build/lib/is-main-module.mjs';
import {runBench} from '../lib/bench-run.js';
import {createMndwdTransport, login} from '../lib/transport.js';

const USAGE = [
  'usage: node device/hop.js --ssh <router> --url <http://address[:port]> --plugin <name> [--route <name>]',
  '         [--baseline <name>] [--login <user>] [--rate <r>] [--seconds <t>]',
  '',
  '  The cost of the host hop: echoes at r a second (default 100) for t seconds (default 30) on one connection',
  '  through mndwd (check/bench.js --rate), with the CPU of the plugin\'s processes read on the router before and',
  '  after the load (check/device/procs.sh over ssh). Prints one JSON line per plugin: the echo round trip',
  '  (p50, p95, max, in ms) and the share of one core of the plugin (host, guest, service and children summed)',
  '  and of the daemon. With --baseline (the one-hop Go example) it runs that plugin first and prints the hop:',
  '  the plugin\'s share and p95 minus the baseline\'s, against the limits of 10% of one core and 5 ms. When a',
  '  host, guest or service came or went, or the sender fell more than one interval behind, it prints VOID instead',
  '  and exits 1.',
  '  The password for --login comes from MNDW_CHECK_PASSWORD.',
].join('\n');

// Entware's shell. An ssh session's PATH finds the firmware's /bin/sh first, and that one has no `-s`.
export const ROUTER_SHELL = '/opt/bin/sh';

// Clock ticks per second of `/proc/<pid>/stat` on both routers (USER_HZ).
export const TICKS_PER_SECOND = 100;
export const HOP_LIMITS = {cpuShare: 0.1, p95Ms: 5};

const round = (value, digits) => Math.round(value * 10 ** digits) / 10 ** digits;

/** procs.sh output with `--uptime`: `{uptime, processes: [{role, pid, ticks, plugin}]}`. */
export const parseSnapshot = (text) => {
  let uptime = null;
  const processes = [];

  for (const line of text.split('\n')) {
    const clock = /^uptime=([\d.]+)$/.exec(line);

    if (clock) {
      uptime = Number(clock[1]);

      continue;
    }

    const entry = /^role=(\S+) pid=(\d+) ppid=\d+ state=\S+ ticks=(\d+) plugin=(\S+)/.exec(line);

    if (entry) {
      processes.push({role: entry[1], pid: Number(entry[2]), ticks: Number(entry[3]), plugin: entry[4]});
    }
  }

  if (uptime === null) {
    throw new Error('the snapshot has no uptime line');
  }

  return {uptime, processes};
};

/**
 * The CPU between two snapshots as shares of one core, per role and summed over the plugin's processes (every role
 * but the daemon). Only processes in both snapshots count; `changed` lists the daemon, host, guest and service pids
 * that came or went, since a process that ended takes its ticks with it. A child coming or going is not listed: the
 * echo starts none, so one is noise from outside the load.
 */
export const cpuShares = (before, after) => {
  const seconds = after.uptime - before.uptime;

  if (!(seconds > 0)) {
    throw new Error(`the snapshots are ${seconds} s apart`);
  }

  const earlier = new Map(before.processes.map((entry) => [entry.pid, entry]));
  const later = new Set(after.processes.map((entry) => entry.pid));
  const roles = {};
  let plugin = 0;
  let daemon = 0;

  for (const entry of after.processes) {
    const previous = earlier.get(entry.pid);

    if (previous === undefined) {
      continue;
    }

    const share = (entry.ticks - previous.ticks) / (seconds * TICKS_PER_SECOND);

    if (entry.role === 'daemon') {
      daemon += share;
    } else {
      plugin += share;
      roles[entry.role] = round((roles[entry.role] ?? 0) + share, 4);
    }
  }

  const changed = [
    ...before.processes.filter((entry) => !later.has(entry.pid)),
    ...after.processes.filter((entry) => !earlier.has(entry.pid)),
  ].filter((entry) => entry.role !== 'child').map((entry) => entry.pid);

  return {seconds: round(seconds, 2), plugin: round(plugin, 4), daemon: round(daemon, 4), roles, changed};
};

/** What the hop adds: the plugin's share and p95 minus the baseline's, and whether either is over its limit. */
export const compareHop = (baseline, measured) => {
  const cpuShare = round(measured.cpu.plugin - baseline.cpu.plugin, 4);
  const p95Ms = round(measured.echo.p95 - baseline.echo.p95, 2);

  return {cpuShare, p95Ms, over: cpuShare > HOP_LIMITS.cpuShare || p95Ms > HOP_LIMITS.p95Ms};
};

/**
 * Why a measured side cannot be compared, or an empty list: a process that came or went lost its ticks, and a sender
 * that fell more than one interval behind did not load the plugin at the rate asked.
 */
export const voidReasons = (entry) => {
  const reasons = [];

  if (entry.cpu.changed.length > 0) {
    reasons.push(`processes of ${entry.plugin} came or went: ${entry.cpu.changed.join(' ')}`);
  }

  if (entry.lateMs > 1000 / entry.rate) {
    reasons.push(`the sender fell ${entry.lateMs} ms behind the rate on ${entry.plugin}`);
  }

  return reasons;
};

const parseArguments = (argv) => {
  const names = new Set(['--ssh', '--url', '--plugin', '--route', '--baseline', '--login', '--rate', '--seconds']);
  const values = {};

  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];

    if (!names.has(name) || name in values || value === undefined || value.startsWith('--')) {
      return null;
    }

    values[name] = value;
  }

  const rate = Number(values['--rate'] ?? 100);
  const seconds = Number(values['--seconds'] ?? 30);

  if (
    !values['--ssh'] || !values['--url'] || !values['--plugin'] || !(rate > 0) || !(seconds > 0)
  ) {
    return null;
  }

  return {
    target: values['--ssh'],
    url: values['--url'],
    plugin: values['--plugin'],
    route: values['--route'] ?? 'stream',
    baseline: values['--baseline'],
    user: values['--login'],
    rate,
    seconds,
  };
};

const snapshot = (target, plugin) => {
  const script = readFileSync(new URL('./procs.sh', import.meta.url));
  const result = spawnSync('ssh', [target, ROUTER_SHELL, '-s', '--', '--uptime', plugin], {input: script,
    encoding: 'utf8'});

  if (result.status !== 0) {
    throw new Error(`procs.sh on ${target} failed: ${(result.stderr || result.error?.message || '').trim()}`);
  }

  return parseSnapshot(result.stdout);
};

const measure = async ({target, url, route, rate, seconds}, cookie, plugin) => {
  const transport = createMndwdTransport({url, plugin, route, cookie});
  const before = snapshot(target, plugin);

  if (!before.processes.some((entry) => entry.role !== 'daemon')) {
    throw new Error(`${plugin} has no process on ${target}: is it enabled and ready?`);
  }

  const bench = await runBench({transport, options: {mode: 'rate', rate, seconds}});
  const cpu = cpuShares(before, snapshot(target, plugin));

  return {plugin, rate, seconds, sent: bench.sent, lateMs: bench.lateMs, echo: bench.echo, cpu};
};

const percent = (share) => `${round(share * 100, 1)}%`;

const main = async (argv) => {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(USAGE);

    return 2;
  }

  try {
    const cookie = options.user === undefined
      ? ''
      : await login({url: options.url, user: options.user, password: process.env.MNDW_CHECK_PASSWORD});
    const baseline = options.baseline === undefined ? null : await measure(options, cookie, options.baseline);

    if (baseline !== null) {
      console.log(JSON.stringify(baseline));
    }

    const measured = await measure(options, cookie, options.plugin);

    console.log(JSON.stringify(measured));

    const subject = baseline === null ? options.plugin : `hop ${options.plugin} against ${options.baseline}`;
    const reasons = [baseline, measured].flatMap((entry) => (entry === null ? [] : voidReasons(entry)));

    if (reasons.length > 0) {
      console.log(`${subject}: VOID (${reasons.join('; ')}); run it again`);

      return 1;
    }

    if (baseline !== null) {
      const hop = compareHop(baseline, measured);
      const verdict = hop.over ? 'OVER: to the owner' : 'within';
      const limits = `limits ${percent(HOP_LIMITS.cpuShare)} and ${HOP_LIMITS.p95Ms} ms`;
      const cost = `${percent(hop.cpuShare)} of one core, ${hop.p95Ms} ms at p95`;

      console.log(`${subject}: ${cost} (${limits}): ${verdict}`);
    }

    return 0;
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);

    return 1;
  }
};

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exit(await main(process.argv.slice(2)));
}
