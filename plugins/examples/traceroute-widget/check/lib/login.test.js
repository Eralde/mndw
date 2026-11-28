// @vitest-environment node

import {createHash} from 'node:crypto';
import {createServer} from 'node:http';
import {afterEach, describe, expect, it} from 'vitest';

import {login} from './transport.js';

const CHALLENGE = 'device-challenge';
const REALM = 'router';
const servers = new Set();

const digest = (password) =>
  createHash('sha256')
    .update(`${CHALLENGE}${createHash('md5').update(`admin:${REALM}:${password}`).digest('hex')}`)
    .digest('hex');

const startDevice = async ({protocol = 'x-ndw2-interactive', password = 'correct', hang = false} = {}) => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];

    for await (const chunk of request) {
      chunks.push(chunk);
    }

    const cookie = request.headers.cookie ?? '';
    const body = chunks.length === 0 ? null : JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push({method: request.method, cookie, body});

    if (hang) {
      return;
    }

    if (request.method === 'GET' && !cookie.includes('session=active')) {
      const headers = {'www-authenticate': protocol, 'set-cookie': 'probe=first; Path=/'};

      if (protocol === 'x-ndw2-interactive') {
        headers['x-ndm-realm'] = REALM;
        headers['x-ndm-challenge'] = CHALLENGE;
      }

      response.writeHead(401, headers);
      response.end();

      return;
    }

    if (request.method === 'POST') {
      if (body.password !== digest(password)) {
        response.writeHead(401);
        response.end();

        return;
      }

      response.writeHead(200, {'set-cookie': 'session=active; Path=/'});
      response.end();

      return;
    }

    response.writeHead(200, {'set-cookie': 'session=confirmed; Path=/'});
    response.end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  servers.add(server);

  return {url: `http://127.0.0.1:${server.address().port}`, requests};
};

afterEach(async () => {
  await Promise.all([...servers].map((server) =>
    new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    })
  ));
  servers.clear();
});

describe('login', () => {
  it('keeps cookies across the NDW2 handshake and returns the refreshed session cookie', async () => {
    const device = await startDevice();

    const cookie = await login({url: device.url, user: 'admin', password: 'correct'});

    expect(device.requests.map(({method}) => method)).toEqual(['GET', 'POST', 'GET']);
    expect(device.requests[1].cookie).toBe('probe=first');
    expect(device.requests[2].cookie).toBe('probe=first; session=active');
    expect(cookie).toBe('probe=first; session=confirmed');
  });

  it('reports rejected credentials', async () => {
    const device = await startDevice();

    await expect(login({url: device.url, user: 'admin', password: 'wrong'}))
      .rejects.toThrow('login failed: the device refused the user name or password');
  });

  it('reports an unsupported protocol and includes WWW-Authenticate', async () => {
    const device = await startDevice({protocol: 'x-unknown'});

    await expect(login({url: device.url, user: 'admin', password: 'correct'}))
      .rejects.toThrow('login failed: the device did not complete the handshake; WWW-Authenticate: x-unknown');
  });

  it('keeps the missing-password message and does not post credentials', async () => {
    const device = await startDevice();

    await expect(login({url: device.url, user: 'admin'}))
      .rejects.toThrow('login failed: set the password in the MNDW_CHECK_PASSWORD variable');
    expect(device.requests.map(({method}) => method)).toEqual(['GET']);
  });

  it('times out and cancels a handshake when the server never answers', async () => {
    const device = await startDevice({hang: true});
    const outcomePromise = login({url: device.url, user: 'admin', password: 'correct', timeoutMs: 50}).then(
      () => ({kind: 'resolved'}),
      (error) => ({kind: 'rejected', error}),
    );
    let timer;
    const outcome = await Promise.race([
      outcomePromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({kind: 'pending'}), 250);
      }),
    ]);

    clearTimeout(timer);
    expect(outcome.kind).toBe('rejected');

    if (outcome.kind === 'rejected') {
      expect(outcome.error.message).toBe(`login failed: no answer from ${device.url} within 0.05 s`);
    }

    expect(device.requests.map(({method}) => method)).toEqual(['GET']);
  });
});
