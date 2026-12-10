import {isDeepStrictEqual} from 'node:util';

import {FAIL_MESSAGE, FIRST_HOP, SLOW_HOPS} from '../expected.js';
import {PLUGIN_ID, isAlive, sleep, waitGone} from './transport.js';

/*
 * The 16 checks of the backend contract. A check gets a context:
 *   transport     `{mode, get(path), connect(), processes}`; `processes` exists only where the script can see
 *                 the processes of the service (direct mode)
 *   open()        a new connection; the runner closes every connection a check opened
 *   startInstance direct mode only: another backend with its own socket (`{name, extraArgs, traceroute}`)
 *   missingProgram direct mode only: a path where no program exists
 *   results       values the final report prints
 * A check throws an Error whose message says what was wrong.
 */

const READY_STATUS_TIMEOUT_MS = 10_000;
const SLOW_RUN_TIMEOUT_MS = 10_000;

const fail = (message) => {
  throw new Error(message);
};

const show = (value) => JSON.stringify(value);

const expectEqual = (actual, expected, label) => {
  if (!isDeepStrictEqual(actual, expected)) {
    fail(`${label}: expected ${show(expected)}, got ${show(actual)}`);
  }
};

const expectThat = (condition, message) => {
  if (!condition) {
    fail(message);
  }
};

const expectRss = (rssKb, required) => {
  const valid = typeof rssKb === 'number' || (!required && rssKb === null);

  expectThat(valid, `rssKb is ${show(rssKb)}; expected ${required ? 'a number' : 'a number or null'}`);
};

const hopOf = ({type: _type, ...hop}) => hop;

const readState = async (transport, {strictUtf8 = false} = {}) => {
  const response = await transport.get('/state');

  expectEqual(response.status, 200, 'GET /state status');
  const text = strictUtf8 ? new TextDecoder('utf-8', {fatal: true}).decode(response.bytes) : response.text;
  let body = null;

  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the caller reads `text`.
  }
  expectThat(body !== null && typeof body === 'object', `GET /state is not JSON: ${text}`);

  return body;
};

/** The next message, which must be a JSON object. */
const message = async (connection, timeoutMs = 2000) => {
  const entry = await connection.next(timeoutMs);

  if (entry.value === null || typeof entry.value !== 'object' || Array.isArray(entry.value)) {
    fail(`the server sent something that is not a JSON object: ${String(entry.raw).slice(0, 100)}`);
  }

  return entry;
};

/** Reads until a message of one of `types`; returns every entry read, the last one included. */
const readUntil = async (connection, types, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  const entries = [];

  try {
    for (;;) {
      const entry = await message(connection, Math.max(deadline - Date.now(), 1));

      entries.push(entry);

      if (types.includes(entry.value.type)) {
        return entries;
      }
    }
  } catch (error) {
    throw new Error(`${error.message} (waiting for ${types.join(' or ')})`, {cause: error});
  }
};

/** The `started` message that must follow a `start`; an `error` instead is reported with its code. */
const expectStarted = async (connection, host, maxHops = 30) => {
  const {value} = await message(connection);

  if (value.type === 'error') {
    fail(`start was refused: ${value.code} ${value.message}`);
  }

  expectEqual(
    {type: value.type, host: value.host, maxHops: value.maxHops},
    {type: 'started', host, maxHops},
    'started',
  );
};

const expectDone = (entry, status) => {
  expectThat(entry.value.type === 'done', `expected a done message, got ${show(entry.value)}`);
  expectEqual(entry.value.status, status, 'done status');
};

/** Sends `start` and reads to the end of the run (`done` or `error`); returns every message after `started`. */
const runToEnd = async (connection, host, {maxHops, timeoutMs = 3000} = {}) => {
  connection.send(maxHops === undefined ? {type: 'start', host} : {type: 'start', host, maxHops});
  await expectStarted(connection, host);

  return readUntil(connection, ['done', 'error'], timeoutMs);
};

const ofType = (entries, type) => entries.filter((entry) => entry.value.type === type);

const expectError = (value, code, label) => {
  expectEqual({type: value.type, code: value.code}, {type: 'error', code}, label);
  expectThat(typeof value.message === 'string', `${label}: the error has no message text`);
};

/** The pid of the fake and proof that it runs, where the script can see processes. */
const runningFake = async (processes) => {
  if (processes === undefined) {
    return null;
  }

  const pid = await processes.readPid();

  expectThat(isAlive(pid), `the fake (pid ${pid}) is not running during the run`);

  return pid;
};

// `budgetMs` is what is left of the one second the spec gives for `done` (or the state) and the process together.
const expectFakeGone = async (pid, budgetMs = 1000) => {
  if (pid !== null) {
    expectThat(
      await waitGone(pid, Math.max(budgetMs, 0)),
      `the fake (pid ${pid}) is still running or was not waited for (a zombie counts)`,
    );
  }
};

const paddedMessage = (size) => {
  const prefix = '{"type":"stop","pad":"';
  const suffix = '"}';

  return prefix + 'x'.repeat(size - prefix.length - suffix.length) + suffix;
};

const checkReady = async ({transport}) => {
  if (transport.mode === 'direct') {
    const response = await transport.get('/_mndw/ready');

    expectEqual(response.status, 200, 'GET /_mndw/ready status');
    expectEqual(
      {pluginId: response.body?.pluginId, protocolVersion: response.body?.protocolVersion},
      {pluginId: PLUGIN_ID, protocolVersion: 1},
      'ready',
    );

    return;
  }

  const deadline = Date.now() + READY_STATUS_TIMEOUT_MS;
  let response;

  for (;;) {
    response = await transport.get('/_mndw/status');

    if (response.body?.state !== 'starting' || Date.now() >= deadline) {
      break;
    }

    await sleep(250);
  }

  expectEqual(response.status, 200, 'GET _mndw/status status');
  expectEqual({kind: response.body?.kind, state: response.body?.state}, {kind: 'service', state: 'ready'}, 'status');
};

const checkStateBeforeRun = async ({transport}) => {
  const state = await readState(transport);

  expectEqual(state.activeRuns, 0, 'activeRuns');
  expectThat(typeof state.uptimeSeconds === 'number', `uptimeSeconds is not a number: ${show(state.uptimeSeconds)}`);
  expectThat(typeof state.totalRuns === 'number', `totalRuns is not a number: ${show(state.totalRuns)}`);
  expectRss(state.rssKb, false);

  if (transport.mode === 'direct') {
    expectEqual(state.last, null, 'last');
  }
};

const checkSlowRun = async ({open}) => {
  const connection = await open();
  const entries = await runToEnd(connection, 'slow.test', {timeoutMs: SLOW_RUN_TIMEOUT_MS});
  const hops = ofType(entries, 'hop');
  const ticks = ofType(entries, 'tick');

  expectDone(entries.at(-1), 'completed');
  expectEqual(hops.map((entry) => hopOf(entry.value)), SLOW_HOPS, 'hops');
  expectEqual(entries.at(-1).value.hops, 4, 'done.hops');

  for (let index = 1; index < hops.length; index += 1) {
    const gap = hops[index].at - hops[index - 1].at;

    expectThat(
      gap >= 500,
      `hops ${index} and ${index + 1} arrived ${Math.round(gap)} ms apart; the output is not streamed`,
    );
  }

  expectThat(ticks.length >= 2, `expected at least 2 tick messages, got ${ticks.length}`);

  const elapsed = ticks.map((entry) => entry.value.elapsedMs);

  expectThat(
    elapsed.every((value, index) => typeof value === 'number' && (index === 0 || value > elapsed[index - 1])),
    `tick elapsedMs does not grow: ${show(elapsed)}`,
  );

  // A tick is due every second, so a stray one shows up within this window.
  await connection.expectSilence(1200).catch((error) => fail(`after done: ${error.message}`));
};

const checkStateDuringRun = async ({transport, open}) => {
  const connection = await open();

  connection.send({type: 'start', host: 'slow.test'});
  await expectStarted(connection, 'slow.test');

  const startedAt = performance.now();
  const state = await readState(transport);
  const took = performance.now() - startedAt;

  expectThat(took < 500, `GET /state took ${Math.round(took)} ms during a run`);
  expectEqual(state.activeRuns, 1, 'activeRuns during a run');

  connection.send({type: 'stop'});
  expectDone((await readUntil(connection, ['done', 'error'], 2000)).at(-1), 'stopped');
};

const checkParallelRuns = async ({transport, open}) => {
  const first = await open();
  const second = await open();
  const third = await open();
  const startedAt = performance.now();

  first.send({type: 'start', host: 'slow.test'});
  second.send({type: 'start', host: 'slow.test'});
  await expectStarted(first, 'slow.test');
  await expectStarted(second, 'slow.test');

  expectEqual((await readState(transport)).activeRuns, 2, 'activeRuns with two runs');

  third.send({type: 'start', host: 'slow.test'});
  expectError((await message(third)).value, 'BUSY', 'third start');
  await third.expectSilence(150).catch((error) => fail(`after the BUSY answer: ${error.message}`));

  const [firstEntries, secondEntries] = await Promise.all([
    readUntil(first, ['done', 'error'], SLOW_RUN_TIMEOUT_MS),
    readUntil(second, ['done', 'error'], SLOW_RUN_TIMEOUT_MS),
  ]);

  for (const entries of [firstEntries, secondEntries]) {
    expectDone(entries.at(-1), 'completed');
    expectEqual(entries.at(-1).value.hops, 4, 'done.hops');
  }

  const took = performance.now() - startedAt;

  expectThat(took < 6000, `two runs took ${Math.round(took)} ms; they did not run in parallel`);
};

const checkSecondStartIsBusy = async ({open}) => {
  const connection = await open();

  connection.send({type: 'start', host: 'slow.test'});
  await expectStarted(connection, 'slow.test');
  connection.send({type: 'start', host: 'a.test'});

  const entries = await readUntil(connection, ['done'], SLOW_RUN_TIMEOUT_MS);
  const errors = ofType(entries, 'error');

  expectEqual(errors.length, 1, 'number of error messages');
  expectError(errors[0].value, 'BUSY', 'second start');
  expectEqual(ofType(entries, 'started').length, 0, 'number of started messages after the first');
  expectDone(entries.at(-1), 'completed');
  expectEqual(entries.at(-1).value.hops, 4, 'done.hops of the first run');
};

const checkStop = async ({transport, open}) => {
  const {processes} = transport;
  const connection = await open();

  processes?.clearPid();
  connection.send({type: 'start', host: 'hang.test'});
  await expectStarted(connection, 'hang.test');

  const pid = await runningFake(processes);

  const deadline = Date.now() + 1000;

  connection.send({type: 'stop'});
  expectDone((await readUntil(connection, ['done', 'error'], 1000)).at(-1), 'stopped');
  await expectFakeGone(pid, deadline - Date.now());
};

const checkRestartAfterStop = async ({transport, open}) => {
  const connection = await open();

  transport.processes?.clearPid();
  connection.send({type: 'start', host: 'hang.test'});
  await expectStarted(connection, 'hang.test');
  // The next run overwrites the pid file, so the exit handler needs this pid now.
  await runningFake(transport.processes);
  connection.send({type: 'stop'});
  expectDone((await readUntil(connection, ['done', 'error'], 1000)).at(-1), 'stopped');

  // At once and on the same connection: the run that ended must not count as active.
  const entries = await runToEnd(connection, 'a.test', {maxHops: null});

  expectDone(entries.at(-1), 'completed');
  expectEqual(entries.at(-1).value.hops, 1, 'done.hops');

  connection.send({type: 'stop'});
  await connection.expectSilence(500).catch((error) => fail(`stop without a run: ${error.message}`));
};

const checkClosedSocket = async ({transport, open}) => {
  const {processes} = transport;
  const connection = await open();

  processes?.clearPid();
  connection.send({type: 'start', host: 'hang.test'});
  await expectStarted(connection, 'hang.test');

  const pid = await runningFake(processes);
  const deadline = Date.now() + 1000;

  connection.close();

  for (;;) {
    const state = await readState(transport);

    if (state.activeRuns === 0 && state.last?.host === 'hang.test' && state.last.status === 'stopped') {
      break;
    }

    if (Date.now() >= deadline) {
      fail(`1 s after the close: activeRuns ${show(state.activeRuns)}, last ${show(state.last)}`);
    }

    await sleep(50);
  }

  await expectFakeGone(pid, deadline - Date.now());
};

const checkFailedRun = async ({open}) => {
  const connection = await open();

  const entries = await runToEnd(connection, 'fail.test');

  expectDone(entries.at(-1), 'failed');
  expectEqual(entries.at(-1).value.message, FAIL_MESSAGE, 'done.message');
  expectEqual(entries.at(-1).value.hops, ofType(entries, 'hop').length, 'done.hops');
};

const checkFailureMessageUtf8 = async ({transport, open}) => {
  for (
    const [host, expectedMessage] of [
      ['utf8.test', 'a'.repeat(199)],
      ['invalid-utf8.test', 'invalid\uFFFDstderr'],
    ]
  ) {
    const connection = await open();
    const entries = await runToEnd(connection, host, {timeoutMs: 2000});

    expectDone(entries.at(-1), 'failed');
    expectEqual(entries.at(-1).value.message, expectedMessage, 'done.message');

    const state = await readState(transport, {strictUtf8: true});

    expectEqual(state.last.status, 'failed', 'state.last.status');
    expectEqual(state.last.message, expectedMessage, 'state.last.message');
  }
};

const BAD_FRAMES = [
  ['no host', (connection) => connection.send({type: 'start'})],
  ['empty host', (connection) => connection.send({type: 'start', host: ''})],
  ['host -h', (connection) => connection.send({type: 'start', host: '-h'})],
  ['host with a space', (connection) => connection.send({type: 'start', host: 'a b'})],
  ['IPv6 host', (connection) => connection.send({type: 'start', host: '::1'})],
  ['maxHops 0', (connection) => connection.send({type: 'start', host: 'a.test', maxHops: 0})],
  ['maxHops 31', (connection) => connection.send({type: 'start', host: 'a.test', maxHops: 31})],
  ['maxHops 2.5', (connection) => connection.send({type: 'start', host: 'a.test', maxHops: 2.5})],
  ['maxHops "30"', (connection) => connection.send({type: 'start', host: 'a.test', maxHops: '30'})],
  ['unknown type', (connection) => connection.send({type: 'go'})],
  ['broken JSON', (connection) => connection.sendText('{broken')],
  ['binary frame', (connection) => connection.sendBinary(Buffer.from('{"type":"stop"}'))],
];

const checkBadInput = async ({open}) => {
  const connection = await open();

  let previous = 'the first frame';

  for (const [label, send] of BAD_FRAMES) {
    // A backend that answers INVALID_INPUT and then starts the run anyway is caught at its own frame.
    const extra = connection.unread();

    expectThat(extra === null, `after ${previous} came a second message: ${String(extra?.raw).slice(0, 100)}`);
    send(connection);

    const answer = await message(connection).catch((error) => fail(`${label}: ${error.message}`));

    expectError(answer.value, 'INVALID_INPUT', label);
    previous = label;
  }

  expectThat(connection.unread() === null, `after ${previous} came a second message`);

  // The connection still works; `30.0` is a whole number, and unknown fields are ignored.
  connection.sendText('{"type":"start","host":"a.test","maxHops":30.0,"extra":1}');
  await expectStarted(connection, 'a.test');
  expectDone((await readUntil(connection, ['done', 'error'], 3000)).at(-1), 'completed');
};

const checkMessageLimit = async ({open}) => {
  const connection = await open();

  connection.sendText(paddedMessage(5000));
  expectEqual(await connection.waitClose(2000), 1009, 'close code');
};

const checkLastRun = async ({transport, open, results}) => {
  const connection = await open();

  // A host of its own, so `last` cannot be the run of an earlier check.
  expectDone((await runToEnd(connection, 'last.test')).at(-1), 'completed');

  const state = await readState(transport);

  results.rssKb = state.rssKb ?? null;
  expectEqual(state.last?.host, 'last.test', 'last.host');
  expectEqual(state.last?.status, 'completed', 'last.status');
  expectEqual(state.last?.hops, [FIRST_HOP], 'last.hops');
  expectThat(
    typeof state.last?.durationMs === 'number',
    `last.durationMs is not a number: ${show(state.last?.durationMs)}`,
  );
  expectThat(typeof state.totalRuns === 'number' && state.totalRuns >= 1, `totalRuns is ${show(state.totalRuns)}`);

  // On Linux (and on a device behind mndwd) `/proc/self/status` exists, so null is a wrong answer.
  expectRss(state.rssKb, process.platform === 'linux' || transport.mode === 'mndwd');
};

const checkRunTimeout = async ({startInstance}) => {
  const instance = await startInstance({name: 'tmo', extraArgs: ['--run-timeout', '3']});

  let connection = null;

  try {
    connection = await instance.connect();

    instance.processes.clearPid();
    connection.send({type: 'start', host: 'hang.test'});
    await expectStarted(connection, 'hang.test');

    const pid = await runningFake(instance.processes);
    const startedAt = performance.now();
    const entries = await readUntil(connection, ['done', 'error'], 6000);
    const took = performance.now() - startedAt;

    expectDone(entries.at(-1), 'timeout');
    expectThat(took >= 2500, `the run ended after ${Math.round(took)} ms; --run-timeout 3 was not honored`);
    await expectFakeGone(pid);
  } finally {
    connection?.close();
    instance.dispose();
  }
};

const checkMissingProgram = async ({startInstance, missingProgram}) => {
  const instance = await startInstance({name: 'nobin', traceroute: missingProgram});

  let connection = null;

  try {
    const ready = await instance.get('/_mndw/ready');

    expectEqual(ready.status, 200, 'GET /_mndw/ready status');

    connection = await instance.connect();

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      connection.send({type: 'start', host: 'a.test'});

      const answer = await message(connection).catch((error) => fail(`start ${attempt}: ${error.message}`));

      expectError(answer.value, 'MISSING_TOOL', `start ${attempt}`);
    }

    await connection.expectSilence(150).catch((error) => fail(`after the third answer: ${error.message}`));

    const state = await readState(instance);

    expectEqual(state.activeRuns, 0, 'activeRuns');
    expectEqual(state.totalRuns, 0, 'totalRuns');
  } finally {
    connection?.close();
    instance.dispose();
  }
};

const checkTerm = async ({transport, open}) => {
  const connection = await open();

  transport.processes.clearPid();
  connection.send({type: 'start', host: 'hang.test'});
  await expectStarted(connection, 'hang.test');

  const pid = await runningFake(transport.processes);

  transport.signal('SIGTERM');

  const exit = await transport.waitExit(2000);

  expectThat(exit !== null, 'the service did not exit within 2 s of TERM');
  expectEqual(exit, {code: 0, signal: null}, 'exit status');
  await expectFakeGone(pid);
};

export const CHECKS = [
  {id: 1, title: 'ready matches the plugin', run: checkReady},
  {id: 2, title: 'state before any run', run: checkStateBeforeRun},
  {id: 3, title: 'slow.test streams four hops', run: checkSlowRun},
  {id: 4, title: 'state answers during a run', run: checkStateDuringRun},
  {id: 5, title: 'two parallel runs, the third is busy', run: checkParallelRuns},
  {id: 6, title: 'second start on a connection is busy', run: checkSecondStartIsBusy},
  {id: 7, title: 'stop ends a run', run: checkStop},
  {id: 8, title: 'start after stop, stop without a run', run: checkRestartAfterStop},
  {id: 9, title: 'closed socket stops the run', run: checkClosedSocket},
  {id: 10, title: 'failed run carries the message', run: checkFailedRun},
  {id: 11, title: 'bad input keeps the connection', run: checkBadInput},
  {id: 12, title: '5000-byte message closes with 1009', run: checkMessageLimit, directOnly: true},
  {id: 13, title: 'state holds the last run', run: checkLastRun},
  {id: 14, title: 'run timeout', run: checkRunTimeout, directOnly: true},
  {id: 15, title: 'missing program', run: checkMissingProgram, directOnly: true},
  {id: 17, title: 'failure messages stay valid UTF-8', run: checkFailureMessageUtf8, directOnly: true},
  {id: 16, title: 'TERM stops the service', run: checkTerm, directOnly: true},
];
