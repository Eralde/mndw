// Runs against reserved-start.json: process.start waits before its response so the guest must reserve slots first.
import assert from 'node:assert/strict';
import {after, test} from 'node:test';

import {connect, readState, waitUntil} from './lib.js';

const connections = await Promise.all(Array.from({length: 3}, () => connect()));

after(() => {
  for (const connection of connections) {
    connection.close();
  }
});

test('reserves both slots before framed process.start replies and returns a started run slot on close', async () => {
  connections[0].send({type: 'start', host: 'first.test'});
  connections[1].send({type: 'start', host: 'second.test'});

  const reserved = await waitUntil(
    'two pending starts reserve both runs',
    readState,
    (state) => state.activeRuns === 2,
  );

  assert.equal(reserved.totalRuns, 0, 'the starts should still be waiting on the delayed host response');

  connections[2].send({type: 'start', host: 'busy.test'});
  assert.equal((await connections[2].next('error')).code, 'BUSY');

  connections[0].close();
  await waitUntil('closing the started run gives its slot back', readState, (state) => state.activeRuns === 1);

  connections[2].send({type: 'start', host: 'replacement.test'});
  assert.equal((await connections[1].next('started')).host, 'second.test');
  assert.equal((await connections[2].next('started')).host, 'replacement.test');

  connections[1].send({type: 'stop'});
  connections[2].send({type: 'stop'});
  assert.equal((await connections[1].next('done')).status, 'stopped');
  assert.equal((await connections[2].next('done')).status, 'stopped');
  await waitUntil('both process scopes release their slots', readState, (state) => state.activeRuns === 0);
});
