import assert from 'node:assert/strict';
import {request} from 'node:http';
import {test} from 'node:test';

const checkHello = async () => {
  const socketPath = process.env.MNDW_TEST_BACKEND_SOCKET;

  assert.ok(socketPath, 'mndw test-backend provides the host socket');

  const response = await new Promise((resolve, reject) => {
    const req = request({socketPath, method: 'GET', path: '/hello'}, (res) => {
      const chunks = [];

      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode,
          contentType: res.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8'),
        }));
    });

    req.on('error', reject);
    req.end();
  });

  assert.equal(response.status, 200);
  assert.match(response.contentType ?? '', /application\/json/);
  const message = JSON.parse(response.body).message;
  assert.equal(typeof message, 'string');
  assert.notEqual(message, '');
};

test('GET /hello returns a JSON message', checkHello);
