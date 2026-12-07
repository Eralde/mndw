// Runs against test/scenarios/normal.json: a program that prints four hops, a second apart, and exits 0.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {advanceClock, connect, moveTo, readScenario, readState, scenarioTimeline, waitUntil} from './lib.js';

const scenario = readScenario('normal');
const timeline = scenarioTimeline(scenario);
const connections = [];

const open = async () => {
  const connection = await connect();

  connections.push(connection);

  return connection;
};

after(() => {
  for (const connection of connections) {
    connection.close();
  }
});

// The clock of the test host is shared by every test of this file; a run's own times are counted from its start.
const startRun = async (connection, host) => {
  const startedAtMs = await advanceClock(0);

  connection.send({type: 'start', host});
  assert.deepEqual(await connection.next('started'), {type: 'started', host, maxHops: 30});

  return startedAtMs;
};

test('streams the hops the scenario prints, one at a time, then reports completed', async () => {
  const before = await readState();
  const connection = await open();
  const startedAtMs = await startRun(connection, 'example.test');

  assert.ok(timeline.hops.length >= 3, 'the scenario has too few hops to test streaming');

  for (const {atMs, hop} of timeline.hops) {
    await moveTo(startedAtMs + atMs);

    const {type: _type, ...received} = await connection.next('hop');

    assert.deepEqual(received, hop);
  }

  await moveTo(startedAtMs + timeline.endMs);

  const done = await connection.next('done');

  assert.equal(done.type, 'done');
  assert.equal(done.status, 'completed');
  assert.equal(done.hops, timeline.hops.length);
  // Host time steps deliver timers but are not exposed as time to a native guest; duration and tick values are monotonic.
  assert.equal(typeof done.durationMs, 'number');
  assert.ok(done.durationMs >= 0);

  const ticks = connection.seen.filter((message) => message.type === 'tick').map((message) => message.elapsedMs);

  assert.equal(ticks.length, Math.floor(timeline.endMs / 1000));
  assert.ok(ticks.every((elapsed) => typeof elapsed === 'number' && elapsed >= 0));

  const state = await readState();

  assert.equal(state.activeRuns, 0);
  assert.equal(state.totalRuns, before.totalRuns + 1);
  assert.equal(state.last.host, 'example.test');
  assert.equal(state.last.status, 'completed');
  assert.equal(state.last.durationMs, done.durationMs);
  assert.deepEqual(state.last.hops, timeline.hops.map(({hop}) => hop));
});

test('stop ends the run as stopped, and a new run can start on the same connection', async () => {
  const connection = await open();
  const startedAtMs = await startRun(connection, 'stop.test');
  const [first] = timeline.hops;

  await moveTo(startedAtMs + first.atMs);
  assert.equal((await connection.next('hop')).ttl, first.hop.ttl);

  connection.send({type: 'stop'});

  const done = await connection.next('done');

  assert.equal(done.status, 'stopped');
  assert.equal(done.hops, 1);

  const state = await waitUntil('the stopped run is recorded', readState, (value) => value.last?.host === 'stop.test');

  assert.equal(state.activeRuns, 0);
  assert.equal(state.last.status, 'stopped');
  assert.deepEqual(state.last.hops, [first.hop]);

  await startRun(connection, 'again.test');
  connection.send({type: 'stop'});
  assert.equal((await connection.next('done')).status, 'stopped');
});

test('a closed connection stops its run', async () => {
  const connection = await open();

  await startRun(connection, 'closed.test');
  assert.equal((await readState()).activeRuns, 1);
  connection.close();

  const state = await waitUntil('the run of the closed connection ends', readState, (value) => value.activeRuns === 0);

  assert.equal(state.last.host, 'closed.test');
  assert.equal(state.last.status, 'stopped');
});

test('a bad message is answered and the connection stays; a second start on a busy connection is refused', async () => {
  const connection = await open();

  for (
    const message of [{type: 'start'}, {type: 'start', host: '-h'}, {type: 'start', host: 'a.test', maxHops: 31}, {
      type: 'go',
    }]
  ) {
    connection.send(message);
    assert.deepEqual(
      {...(await connection.next('error')), message: undefined},
      {type: 'error', code: 'INVALID_INPUT', message: undefined},
    );
  }

  await startRun(connection, 'busy.test');
  connection.send({type: 'start', host: 'other.test'});
  assert.equal((await connection.next('error')).code, 'BUSY');
  connection.send({type: 'stop'});
  assert.equal((await connection.next('done')).status, 'stopped');
});
