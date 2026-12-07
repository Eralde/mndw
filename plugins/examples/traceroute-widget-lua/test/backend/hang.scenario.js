// Runs against test/scenarios/hang.json: a program that prints a hop and then never ends by itself. The run timeout
// is the plugin's default; the test reaches it by moving the host's clock, not by waiting.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {advanceClock, connect, readScenario, readState, scenarioTimeline, sleep, waitUntil} from './lib.js';

const DEFAULT_RUN_TIMEOUT_MS = 90_000;

const scenario = readScenario('hang');
const timeline = scenarioTimeline(scenario);
const connection = await connect();

after(() => connection.close());

test('a program that never ends is stopped at the run timeout and reported as timeout', async () => {
  assert.equal(scenario.exit, undefined, 'the scenario must not end by itself');

  const startedAtMs = await advanceClock(0);

  connection.send({type: 'start', host: 'hang.test'});
  assert.equal((await connection.next('started')).host, 'hang.test');

  const [first] = timeline.hops;
  const {type: _type, ...received} = await connection.next('hop');

  assert.deepEqual(received, first.hop);

  // One tick short of the limit: the run is still going.
  await advanceClock(DEFAULT_RUN_TIMEOUT_MS - 1000);
  await sleep(200);
  assert.equal(connection.seen.some((message) => message.type === 'done'), false);
  assert.equal((await readState()).activeRuns, 1);

  await advanceClock(1000);

  const done = await connection.next('done');

  assert.deepEqual(done, {type: 'done', status: 'timeout', hops: 1, durationMs: DEFAULT_RUN_TIMEOUT_MS});
  assert.equal((await advanceClock(0)) - startedAtMs, DEFAULT_RUN_TIMEOUT_MS);

  const state = await readState();

  assert.equal(state.activeRuns, 0);
  assert.equal(state.last.status, 'timeout');
  assert.deepEqual(state.last.hops, [first.hop]);
});

test('stop ends the run as stopped, not as timeout', async () => {
  connection.send({type: 'start', host: 'stop.test'});
  await connection.next('started');
  connection.send({type: 'stop'});

  assert.equal((await connection.next('done')).status, 'stopped');
  await waitUntil('the run is recorded', readState, (state) => state.last?.host === 'stop.test');
  assert.equal((await readState()).last.status, 'stopped');
});
