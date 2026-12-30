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

const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const until = async (path, accept) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const response = await request(path);
    const body = JSON.parse(response.body.toString('utf8'));
    if (accept(response, body)) {
      return {response, body};
    }
    await pause(10);
  }
  assert.fail(`timed out waiting for ${path}`);
};

const main = async () => {
  const {response: recorded, body: events} = await until(
    '/_mndw/test/events',
    (response, value) => response.status === 200 && value.notices.length === 1,
  );

  assert.equal(recorded.status, 200);
  assert.deepEqual(events, {
    notices: [{
      key: 'smoke.cpp',
      label: 'backend-cpp-smoke',
      level: 'warning',
      plugin: 'backend-cpp-smoke',
      text: 'Test notice from the plugin',
      texts: {ru: 'Проверочное сообщение от плагина'},
    }],
    subscriptions: [{topics: ['wan'], after: 'smoke-before'}],
  });

  const {response: state, body} = await until(
    '/state',
    (response, value) => response.status === 200 && value.noticeSent,
  );

  assert.equal(state.status, 200);
  assert.equal(body.eventCount, 1);
  assert.equal(body.eventResyncs, 1);
  assert.equal(body.eventClosed, false);
  assert.equal(body.noticeSent, true);
  assert.equal(body.eventsError, '');
};

await main();
