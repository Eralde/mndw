import {describe, expect, it} from 'vitest';

import {ECHO_FRAME, ROUND_TRIPS, SLOW_RUNS, runBench} from './bench-run.js';

// The fake backend answers on a fake clock: a state request takes 1 ms, an echo `echoMs`, `started` 5 ms, and
// every line of `slow` comes 3 ms after the program's schedule.
const STATE_MS = 1;
const ECHO_MS = 2;
const STARTED_MS = 5;
const HOP_LATE_MS = 3;

/**
 * A backend on a discrete-event clock. Sleeps and answers are events; `run` lets the bench go until it blocks,
 * then moves the clock to the earliest event and fires it. So an answer is seen only at its own time, and a
 * sender that waited for it would fall behind its slots.
 */
const fakeBackend = ({stateStatus = 200, answer, echoMs = ECHO_MS} = {}) => {
  let now = 0;
  const events = [];
  const at = (time, fire) => events.push({time, fire});
  const clock = {
    now: () => now,
    sleep: (ms) => new Promise((resolve) => at(now + ms, resolve)),
  };
  const sent = [];
  let connections = 0;

  const transport = {
    get: async (path) => {
      now += STATE_MS;
      sent.push(`GET ${path}`);

      return {status: stateStatus, text: '{}', body: {}};
    },
    connect: async () => {
      connections += 1;

      const queue = [];
      const waiting = [];
      const push = (offset, value) => {
        const entry = {at: now + offset, value, raw: JSON.stringify(value)};

        at(entry.at, () => (waiting.length > 0 ? waiting.shift()(entry) : queue.push(entry)));
      };

      return {
        send: (value) => {
          sent.push(value);

          if (answer !== undefined) {
            push(echoMs, answer);
          } else if (value.type === 'start' && value.mode === 'slow') {
            push(STARTED_MS, {type: 'started', mode: value.mode});

            for (const n of [1, 2, 3, 4]) {
              push(n * 1000 + HOP_LATE_MS, {type: 'line', n, text: `slow line ${n}`});
              push(n * 1000 + 10, {type: 'tick', elapsedMs: n * 1000});
            }

            push(4100, {type: 'done', status: 'completed', lines: 4});
          } else {
            push(echoMs, {type: 'error', code: 'INVALID_INPUT', message: 'bad'});
          }
        },
        next: () => queue.length > 0 ? Promise.resolve(queue.shift()) : new Promise((resolve) => waiting.push(resolve)),
        close: () => {},
      };
    },
  };

  const run = async (options) => {
    let outcome = null;

    runBench({transport, options, clock}).then((value) => (outcome = {value}), (error) => (outcome = {error}));

    while (outcome === null) {
      await new Promise((resolve) => setImmediate(resolve));

      if (outcome === null) {
        if (events.length === 0) {
          throw new Error('the bench waits for an event that never comes');
        }

        const next = events.reduce((earliest, event) => (event.time < earliest.time ? event : earliest));

        events.splice(events.indexOf(next), 1);
        now = Math.max(now, next.time);
        next.fire();
      }
    }

    if ('error' in outcome) {
      throw outcome.error;
    }

    return outcome.value;
  };

  return {run, sent, connections: () => connections};
};

const exactly = (value, count) => ({count, p50: value, p95: value, max: value});

describe('runBench', () => {
  it('default: state round trips, echoes, then runs of slow with started time and line delays', async () => {
    const {run, sent} = fakeBackend();

    expect(await run({mode: 'default'})).toEqual({
      mode: 'default',
      state: exactly(STATE_MS, ROUND_TRIPS),
      echo: exactly(ECHO_MS, ROUND_TRIPS),
      started: exactly(STARTED_MS, SLOW_RUNS),
      lineDelay: exactly(HOP_LATE_MS, SLOW_RUNS * 4),
    });
    expect(sent.filter((frame) => frame.mode === 'slow')).toHaveLength(SLOW_RUNS);
  });

  it('echo-only: no run is started', async () => {
    const {run, sent} = fakeBackend();

    expect(await run({mode: 'echo-only'})).toEqual({
      mode: 'echo-only',
      state: exactly(STATE_MS, ROUND_TRIPS),
      echo: exactly(ECHO_MS, ROUND_TRIPS),
    });
    expect(sent.filter((frame) => typeof frame === 'object')).toEqual(Array(ROUND_TRIPS).fill(ECHO_FRAME));
  });

  it('count: N state requests and no WebSocket', async () => {
    const {run, sent, connections} = fakeBackend();

    expect(await run({mode: 'count', count: 7})).toEqual({mode: 'count', state: exactly(STATE_MS, 7)});
    expect(sent).toEqual(Array(7).fill('GET /state'));
    expect(connections()).toBe(0);
  });

  it('rate: keeps its slots while answers take longer than the interval, each matched to its own send', async () => {
    // 25 ms answers at 10 ms slots: a sender that waited for each answer would be 15 ms late from the second slot.
    const {run, sent} = fakeBackend({echoMs: 25});

    expect(await run({mode: 'rate', rate: 100, seconds: 3})).toEqual({
      mode: 'rate',
      rate: 100,
      seconds: 3,
      sent: 300,
      lateMs: 0,
      echo: exactly(25, 300),
    });
    expect(sent).toHaveLength(300);
  });

  it('fails on a state request that is not answered 200', async () => {
    const {run} = fakeBackend({stateStatus: 503});

    await expect(run({mode: 'count', count: 1})).rejects.toThrow(/HTTP 503/);
  });

  it('fails on an echo answered with something else than INVALID_INPUT', async () => {
    const {run} = fakeBackend({answer: {type: 'error', code: 'BUSY', message: 'busy'}});

    await expect(run({mode: 'echo-only'})).rejects.toThrow(/BUSY/);
  });
});
