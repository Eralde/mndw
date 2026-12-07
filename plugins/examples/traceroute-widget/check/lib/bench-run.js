import {REAL_CLOCK, runAtRate, summarize} from './bench-stats.js';

/*
 * The loops of `bench.js`, over a transport as `transport.js` builds it: `get(path)` and `connect()`, whose
 * connection has `send(value)`, `next(timeoutMs)` (resolving to `{at, value, raw}`, `at` on the clock's time base)
 * and `close()`. Durations are in milliseconds.
 */

export const ROUND_TRIPS = 200;
export const TRACE_RUNS = 3;
export const TRACE_HOST = 'slow.test';

// The fake prints hop n of `slow.test` after n sleeps of `FAKE_TRACEROUTE_SLEEP`, 1 s unless set (mndwd never sets
// it), so a hop's delay is how much later than that it arrived.
export const HOP_STEP_MS = 1000;

// Check 11's first bad frame. Every compared backend answers it at once with INVALID_INPUT and keeps the connection,
// and the prototype's guest answers every message so; that makes it the echo.
export const ECHO_FRAME = {type: 'start'};

const ANSWER_TIMEOUT_MS = 5000;
const RUN_TIMEOUT_MS = 10_000;

const show = (entry) => String(entry.raw).slice(0, 200);

const expectEcho = (entry) => {
  if (entry.value?.type !== 'error' || entry.value.code !== 'INVALID_INPUT') {
    throw new Error(`the echo was answered with ${show(entry)}; expected an INVALID_INPUT error`);
  }
};

const timeState = async (transport, count, clock) => {
  const durations = [];

  for (let index = 0; index < count; index += 1) {
    const sentAt = clock.now();
    const response = await transport.get('/state');

    if (response.status !== 200) {
      throw new Error(`GET /state answered HTTP ${response.status}: ${response.text.slice(0, 100)}`);
    }

    durations.push(clock.now() - sentAt);
  }

  return summarize(durations);
};

const timeEcho = async (connection, count, clock) => {
  const durations = [];

  for (let index = 0; index < count; index += 1) {
    const sentAt = clock.now();

    connection.send(ECHO_FRAME);

    const entry = await connection.next(ANSWER_TIMEOUT_MS);

    expectEcho(entry);
    durations.push(entry.at - sentAt);
  }

  return summarize(durations);
};

/** Runs `slow.test` to the end; the time to `started` and the delay of every hop against the fake's schedule. */
const timeTrace = async (connection, runs, clock) => {
  const started = [];
  const hopDelays = [];

  for (let run = 0; run < runs; run += 1) {
    const sentAt = clock.now();

    connection.send({type: 'start', host: TRACE_HOST});

    const first = await connection.next(ANSWER_TIMEOUT_MS);

    if (first.value?.type !== 'started') {
      throw new Error(`start was answered with ${show(first)}; expected started`);
    }

    started.push(first.at - sentAt);

    for (;;) {
      const entry = await connection.next(RUN_TIMEOUT_MS);
      const type = entry.value?.type;

      if (type === 'hop') {
        hopDelays.push(entry.at - sentAt - entry.value.ttl * HOP_STEP_MS);
      } else if (type === 'done' && entry.value.status === 'completed') {
        break;
      } else if (type === 'done' || type === 'error') {
        throw new Error(`the run of ${TRACE_HOST} ended with ${show(entry)}`);
      }
    }
  }

  return {started: summarize(started), hopDelay: summarize(hopDelays)};
};

/** Echoes at a fixed rate on one connection; answers come back in order, so the n-th answer is the n-th echo's. */
const echoAtRate = async (connection, {rate, seconds}, clock) => {
  const total = Math.round(rate * seconds);
  const sentAt = [];
  const durations = [];

  const receive = async () => {
    for (let index = 0; index < total; index += 1) {
      const entry = await connection.next(ANSWER_TIMEOUT_MS + 1000 / rate);

      expectEcho(entry);
      durations.push(entry.at - sentAt[index]);
    }
  };

  const send = (index) => {
    sentAt[index] = clock.now();
    connection.send(ECHO_FRAME);
  };

  const [{sent, lateMs}] = await Promise.all([runAtRate({rate, seconds, clock, send}), receive()]);

  return {rate, seconds, sent, lateMs, echo: summarize(durations)};
};

/**
 * One bench run; the result is the JSON line `bench.js` prints. `options.mode`:
 *   default    ROUND_TRIPS `GET state`, ROUND_TRIPS echoes, TRACE_RUNS runs of `slow.test`
 *   echo-only  the same without the runs, for a backend that answers every message with the echo
 *   count      `options.count` `GET state` requests, one after another; no WebSocket
 *   rate       `options.rate` echoes a second for `options.seconds` seconds
 */
export const runBench = async ({transport, options, clock = REAL_CLOCK}) => {
  if (options.mode === 'count') {
    return {mode: 'count', state: await timeState(transport, options.count, clock)};
  }

  const connection = await transport.connect();

  try {
    if (options.mode === 'rate') {
      return {mode: 'rate', ...(await echoAtRate(connection, options, clock))};
    }

    const result = {
      mode: options.mode,
      state: await timeState(transport, ROUND_TRIPS, clock),
      echo: await timeEcho(connection, ROUND_TRIPS, clock),
    };

    if (options.mode === 'echo-only') {
      return result;
    }

    return {...result, ...(await timeTrace(connection, TRACE_RUNS, clock))};
  } finally {
    connection.close();
  }
};
