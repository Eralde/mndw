import type {RciQuery} from '@mndw/sdk';
import type {RrdTick} from '@mndw/sdk/rrd';
import {type InterfaceReadBatch, interfaceRrd, readBatch} from '@rci-tools/interfaces';
import {getMostRecentRrdTimestamp} from '../utils/chart-data.utils.js';

/** The device clock is read this often: it only anchors the time axis of the charts. */
export const CLOCK_INTERVAL_MS = 30_000;

const CLOCK_PATH = 'show.clock.date';

export interface InterfaceTraffic {
  readonly tx: readonly RrdTick[];
  readonly rx: readonly RrdTick[];
}

export type TrafficProblem = 'no-reply' | 'device-error' | 'unrecognized';

/** The device time of one reply and the RRD time (device uptime seconds) it belongs to. */
export interface ClockSample {
  readonly deviceTime: Date;
  readonly rrdTimestamp: number;
}

export interface TrafficResult {
  readonly traffic: ReadonlyMap<string, InterfaceTraffic>;
  /** Interfaces whose read failed: only their own cards show it. */
  readonly problems: ReadonlyMap<string, TrafficProblem>;
  /** Set only when the clock joined the batch and its reply is usable. */
  readonly clock: ClockSample | null;
}

export interface TrafficRead {
  readonly queries: RciQuery[];
  readonly parse: (replies: readonly unknown[]) => TrafficResult;
}

type RrdBatch = InterfaceReadBatch<Readonly<Record<string, unknown>>>;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// `interfaceRrd` hands every record reply back as a value, an error reply included, so `readBatch` cannot tell
// the two apart: an error status is found here.
function hasErrorStatus(reply: Readonly<Record<string, unknown>>): boolean {
  const status: unknown = reply.status;

  if (!Array.isArray(status)) {
    return false;
  }

  return status.some((entry) => isRecord(entry) && entry.status === 'error');
}

function ticksOf(
  batch: RrdBatch,
  replies: readonly unknown[],
  name: string,
): {ticks: RrdTick[]} | {problem: TrafficProblem} {
  const result = batch.parse(replies).get(name);

  if (result === undefined) {
    return {problem: 'no-reply'};
  }

  if (result.problem !== null) {
    return {problem: result.problem};
  }

  if (hasErrorStatus(result.value)) {
    return {problem: 'device-error'};
  }

  const data = result.value.data;

  return {ticks: Array.isArray(data) ? data as RrdTick[] : []};
}

function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function deviceTimeOf(reply: unknown): Date | null {
  if (!isRecord(reply) || hasErrorStatus(reply)) {
    return null;
  }

  const year = toNumber(reply.year);
  const month = toNumber(reply.month);
  const day = toNumber(reply.day);
  const hour = toNumber(reply.hour);
  const minute = toNumber(reply.min);
  const second = toNumber(reply.sec);

  if (year === null || month === null || day === null || hour === null || minute === null || second === null) {
    return null;
  }

  return new Date(year, month - 1, day, hour, minute, second, toNumber(reply.msec) ?? 0);
}

/**
 * One request for the traffic of several interfaces: the `txspeed` queries of every name, then the `rxspeed`
 * ones, then (when `withClock`) `show.clock.date`. The reads are separate batches because a batch keeps one query
 * per interface name and tx and rx share it. A failing interface is a problem of that interface only.
 */
export function createTrafficRead(names: readonly string[], options: {withClock: boolean}): TrafficRead {
  const targets = [...new Set(names)].map((name) => ({name}));
  const txBatch = readBatch(interfaceRrd('txspeed'), targets);
  const rxBatch = readBatch(interfaceRrd('rxspeed'), targets);
  const queries: RciQuery[] = [...txBatch.queries, ...rxBatch.queries];

  if (options.withClock) {
    queries.push({path: CLOCK_PATH});
  }

  return {
    queries,
    parse: (replies): TrafficResult => {
      const txReplies = replies.slice(0, txBatch.queries.length);
      const rxReplies = replies.slice(txBatch.queries.length, txBatch.queries.length + rxBatch.queries.length);
      const traffic = new Map<string, InterfaceTraffic>();
      const problems = new Map<string, TrafficProblem>();

      for (const {name} of targets) {
        const tx = ticksOf(txBatch, txReplies, name);
        const rx = ticksOf(rxBatch, rxReplies, name);

        if ('problem' in tx) {
          problems.set(name, tx.problem);
        } else if ('problem' in rx) {
          problems.set(name, rx.problem);
        } else {
          traffic.set(name, {tx: tx.ticks, rx: rx.ticks});
        }
      }

      let clock: ClockSample | null = null;

      if (options.withClock) {
        const deviceTime = deviceTimeOf(replies[txBatch.queries.length + rxBatch.queries.length]);
        const stamps = [...traffic.values()]
          .map(({tx, rx}) => getMostRecentRrdTimestamp(tx, rx))
          .filter((stamp): stamp is number => stamp !== null);

        // A device time without a tick of the same read anchors nothing: it is asked for again at the next one.
        if (deviceTime !== null && stamps.length > 0) {
          clock = {deviceTime, rrdTimestamp: Math.max(...stamps)};
        }
      }

      return {traffic, problems, clock};
    },
  };
}
