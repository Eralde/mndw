// Runs against test/scenarios/normal.json: connections that go away right after a start.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import WebSocket from 'ws';

import {connect, readState, sleep, socketPath, waitUntil} from './lib.js';

const ATTEMPTS = 300;

// Sends a start and drops the connection at once, without a close handshake.
const startAndDrop = () =>
  new Promise((resolve) => {
    const socket = new WebSocket(`ws+unix:${socketPath()}:/trace`);

    socket.on('error', () => {});
    socket.once('open', () => {
      socket.send(JSON.stringify({type: 'start', host: 'dropped.test'}), () => {
        socket.terminate();
        resolve();
      });
    });
  });

test('a connection that goes away right after a start gives its slot back', async () => {
  // Some immediate closes cancel process.start while it is pending; this row covers that reservation release.
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    await startAndDrop();

    if (attempt % 2 === 1) {
      await sleep(30);
    }
  }

  await waitUntil('every dropped run is over', readState, (state) => state.activeRuns === 0);

  const connection = await connect();

  connection.send({type: 'start', host: 'after.test'});
  assert.equal((await connection.next('started', 'error')).type, 'started');
  connection.close();
});
