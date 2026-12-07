// Runs against test/scenarios/not-found.json: the program cannot be started.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {connect, readState, sleep} from './lib.js';

const connection = await connect();

after(() => connection.close());

test('a program that is missing is reported as MISSING_TOOL on every start, and no run is counted', async () => {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    connection.send({type: 'start', host: 'a.test'});

    const answer = await connection.next('error', 'started');

    assert.equal(answer.type, 'error', `start ${attempt}`);
    assert.equal(answer.code, 'MISSING_TOOL', `start ${attempt}`);
    assert.equal(typeof answer.message, 'string');
  }

  await sleep(100);
  assert.deepEqual(connection.pending(), []);

  const state = await readState();

  assert.equal(state.activeRuns, 0);
  assert.equal(state.totalRuns, 0);
  assert.equal(state.last, null);
});
