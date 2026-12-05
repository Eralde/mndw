// Runs against test/scenarios/normal.json: many connections start at the same moment.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {advanceClock, connect, readScenario, readState, scenarioTimeline, waitUntil} from './lib.js';

const SLOTS = 2;
const CONNECTIONS = 6;

const timeline = scenarioTimeline(readScenario('normal'));
const connections = await Promise.all(Array.from({length: CONNECTIONS}, () => connect()));

after(() => {
  for (const connection of connections) {
    connection.close();
  }
});

test('starts that arrive together take the two slots, the others are told BUSY', async () => {
  const startedAtMs = await advanceClock(0);

  for (const connection of connections) {
    connection.send({type: 'start', host: 'example.test'});
  }

  const answers = await Promise.all(connections.map((connection) => connection.next('started', 'error')));
  const started = answers.filter((answer) => answer.type === 'started');
  const refused = answers.filter((answer) => answer.type === 'error');

  assert.equal(started.length, SLOTS);
  assert.deepEqual(refused.map((answer) => answer.code), Array(CONNECTIONS - SLOTS).fill('BUSY'));
  assert.equal((await readState()).activeRuns, SLOTS);

  await advanceClock(timeline.endMs);

  const running = connections.filter((_connection, index) => answers[index].type === 'started');
  const finished = await Promise.all(running.map((connection) => connection.next('done')));

  for (const done of finished) {
    assert.equal(done.type, 'done');
    assert.equal(done.status, 'completed');
    assert.equal(done.hops, timeline.hops.length);
    assert.equal(typeof done.durationMs, 'number');
  }

  assert.equal((await advanceClock(0)) - startedAtMs, timeline.endMs);

  const state = await waitUntil('both runs are over', readState, (value) => value.activeRuns === 0);

  assert.equal(state.totalRuns, SLOTS);
  assert.deepEqual(state.last.hops, timeline.hops.map(({hop}) => hop));

  // The slots are free again: one more start is accepted.
  const [first] = connections;

  first.send({type: 'start', host: 'again.test'});
  assert.equal((await first.next('started', 'error')).type, 'started');
  first.send({type: 'stop'});
  assert.equal((await first.next('done')).status, 'stopped');
});
