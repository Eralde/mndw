import assert from 'node:assert/strict';
import http from 'node:http';

import WebSocket from 'ws';

const socketPath = process.env.MNDW_TEST_BACKEND_SOCKET;

if (socketPath === undefined || socketPath.length === 0) {
  throw new Error('MNDW_TEST_BACKEND_SOCKET is required');
}

const withTimeout = async (promise, label, timeoutMs = 5000) => {
  let timer;

  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const request = ({method, path, body}) => {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath,
      path,
      method,
      headers: body === undefined ? undefined : {'content-length': String(body.length)},
    }, (res) => {
      const chunks = [];

      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });

    req.on('error', reject);

    if (body !== undefined) {
      req.write(body);
    }

    req.end();
  });
};

const waitForMessage = (socket, expected, binary) => {
  let cleanup = () => undefined;
  const message = new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      cleanup();
      callback(value);
    };
    const onMessage = (data, isBinary) => {
      try {
        assert.equal(isBinary, binary);
        assert.deepEqual(Buffer.from(data), expected);
        finish(resolve);
      } catch (error) {
        finish(reject, error);
      }
    };
    const onError = (error) => finish(reject, error);
    const onClose = (code) => finish(reject, new Error(`WebSocket closed with ${code} before echo`));

    cleanup = () => {
      socket.off('message', onMessage);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    socket.once('message', onMessage);
    socket.once('error', onError);
    socket.once('close', onClose);
  });

  return withTimeout(message, 'WebSocket echo').finally(() => cleanup());
};

const waitForClose = (socket) => {
  return withTimeout(
    new Promise((resolve, reject) => {
      socket.once('close', (code, reason) => resolve({code, reason: Buffer.from(reason)}));
      socket.once('error', reject);
    }),
    'WebSocket close',
  );
};

const expectWebSocketRefusal = async (path) => {
  const socket = new WebSocket(`ws+unix://${socketPath}:${path}`);

  try {
    return await withTimeout(
      new Promise((resolve, reject) => {
        socket.once('unexpected-response', (_request, response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode));
          response.once('error', reject);
        });
        socket.once('open', () => reject(new Error(`WebSocket ${path} opened instead of refusing`)));
        socket.once('error', reject);
      }),
      `WebSocket ${path} refusal`,
    );
  } finally {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  }
};

const main = async () => {
  const subscriptions = await request({method: 'GET', path: '/_mndw/test/events'});

  assert.equal(subscriptions.status, 200);
  assert.deepEqual(JSON.parse(subscriptions.body.toString('utf8')), {
    notices: [],
    subscriptions: [{topics: ['wan'], after: 'smoke-before'}],
  });

  const state = await request({method: 'GET', path: '/state'});
  const events = JSON.parse(state.body.toString('utf8'));

  assert.equal(state.status, 200);
  assert.equal(events.eventCount, 1);
  assert.equal(events.eventResyncs, 1);
  assert.equal(events.eventClosed, false);

  const query = 'message=hello%20host&count=2';
  const hello = await request({method: 'GET', path: `/hello?${query}`});

  assert.equal(hello.status, 200);
  assert.equal(hello.headers['content-type'], 'text/plain');
  assert.equal(hello.body.toString('utf8'), query);

  const notice = await request({method: 'GET', path: '/notice'});

  assert.equal(notice.status, 200);
  assert.equal(notice.body.toString('utf8'), 'notice sent');

  const recorded = await request({method: 'GET', path: '/_mndw/test/events'});

  assert.equal(recorded.status, 200);
  assert.deepEqual(JSON.parse(recorded.body.toString('utf8')), {
    notices: [{
      key: 'smoke.c',
      label: 'backend-c-smoke',
      level: 'info',
      plugin: 'backend-c-smoke',
      text: 'Test notice from the plugin',
      texts: {ru: 'Проверочное сообщение от плагина'},
    }],
    subscriptions: [{topics: ['wan'], after: 'smoke-before'}],
  });

  const missing = await request({method: 'GET', path: '/not-declared'});

  assert.equal(missing.status, 404, 'the host returns 404 for an undeclared route');

  const refusalStatus = await expectWebSocketRefusal('/echo?refuse=1');

  assert.equal(refusalStatus, 403);

  const run = await request({method: 'POST', path: '/run', body: Buffer.from('start')});

  assert.equal(run.status, 200);
  assert.deepEqual(JSON.parse(run.body.toString('utf8')), {
    lines: ['alpha', 'quote: " and backslash: \\', 'beta'],
    exitCode: 3,
  });

  const websocket = new WebSocket(`ws+unix://${socketPath}:/echo`);

  try {
    await withTimeout(
      new Promise((resolve, reject) => {
        websocket.once('open', resolve);
        websocket.once('error', reject);
      }),
      'WebSocket open',
    );

    const text = 'hello websocket';
    const textEcho = waitForMessage(websocket, Buffer.from(text), false);

    websocket.send(text);
    await textEcho;

    const binary = Buffer.from([0, 1, 2, 0xfe, 0xff]);
    const binaryEcho = waitForMessage(websocket, binary, true);

    websocket.send(binary);
    await binaryEcho;

    const large = Buffer.alloc(100 * 1024);

    for (let index = 0; index < large.length; index += 1) {
      large[index] = index % 251;
    }

    const largeEcho = waitForMessage(websocket, large, true);

    websocket.send(large);
    await largeEcho;

    const closeMessage = 'close';
    const closed = waitForClose(websocket);
    const closeEcho = waitForMessage(websocket, Buffer.from(closeMessage), false);

    websocket.send(closeMessage);
    await closeEcho;

    const close = await closed;

    assert.equal(close.code, 1000);
  } finally {
    if (websocket.readyState === WebSocket.OPEN || websocket.readyState === WebSocket.CONNECTING) {
      websocket.terminate();
    }
  }

  console.log('C smoke backend checks passed');
};

await main();
