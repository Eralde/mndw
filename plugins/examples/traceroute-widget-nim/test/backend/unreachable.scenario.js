// Runs against test/scenarios/unreachable.json: a program that prints a hop, then complains on stderr and exits 1.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {advanceClock, connect, moveTo, readScenario, readState, scenarioError, scenarioTimeline} from './lib.js';

const scenario = readScenario('unreachable');
const timeline = scenarioTimeline(scenario);
const connection = await connect();

after(() => connection.close());

test('a program that fails is reported as failed, with its last stderr line', async () => {
  const message = scenarioError(scenario);

  assert.ok(message, 'the scenario writes no stderr line');

  const startedAtMs = await advanceClock(0);

  connection.send({type: 'start', host: 'unreachable.test'});
  assert.equal((await connection.next('started')).host, 'unreachable.test');

  for (const {atMs, hop} of timeline.hops) {
    await moveTo(startedAtMs + atMs);

    const {type: _type, ...received} = await connection.next('hop');

    assert.deepEqual(received, hop);
  }

  await moveTo(startedAtMs + timeline.endMs);

  const done = await connection.next('done');

  assert.equal(done.type, 'done');
  assert.equal(done.status, 'failed');
  assert.equal(done.hops, timeline.hops.length);
  assert.equal(typeof done.durationMs, 'number');
  assert.equal(done.message, message);

  const state = await readState();

  assert.equal(state.activeRuns, 0);
  assert.equal(state.last.status, 'failed');
  assert.equal(state.last.message, message);
  assert.equal(state.last.durationMs, done.durationMs);
  assert.deepEqual(state.last.hops, timeline.hops.map(({hop}) => hop));
});
