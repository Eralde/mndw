import assert from 'node:assert/strict';
import http from 'node:http';

const socketPath = process.env.MNDW_TEST_BACKEND_SOCKET;

if (socketPath === undefined || socketPath.length === 0) {
  throw new Error('MNDW_TEST_BACKEND_SOCKET is required');
}

const request = (path) => {
  return new Promise((resolve, reject) => {
    const req = http.request({socketPath, path}, (res) => {
      const chunks = [];

      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(chunks)}));
    });

    req.on('error', reject);
    req.end();
  });
};

const main = async () => {
  const subscriptions = await request('/_mndw/test/events');

  assert.equal(subscriptions.status, 200);
  assert.deepEqual(JSON.parse(subscriptions.body.toString('utf8')), {
    notices: [],
    subscriptions: [{topics: ['wan'], after: 'smoke-before'}],
  });

  const state = await request('/state');
  const body = JSON.parse(state.body.toString('utf8'));

  assert.equal(state.status, 200);
  assert.equal(body.eventCount, 1);
  assert.equal(body.eventResyncs, 1);
  assert.equal(body.eventClosed, false);
  assert.equal(body.eventsError, '');
};

await main();
