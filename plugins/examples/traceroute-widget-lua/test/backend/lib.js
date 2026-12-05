import {readFileSync} from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import WebSocket from 'ws';

const SCENARIOS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../scenarios');
const WAIT_MS = 3000;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const socketPath = () => {
  const socket = process.env.MNDW_TEST_BACKEND_SOCKET;

  if (socket === undefined || socket === '') {
    throw new Error('MNDW_TEST_BACKEND_SOCKET is not set: run this through `pnpm test-backend` (mndw test-backend)');
  }

  return socket;
};

const request = (method, requestPath, body) =>
  new Promise((resolve, reject) => {
    const headers = body === undefined ? {} : {'content-type': 'application/json'};
    const call = http.request(
      {socketPath: socketPath(), path: requestPath, method, headers, agent: false},
      (answer) => {
        const chunks = [];

        answer.on('data', (chunk) => chunks.push(chunk));
        answer.on('end', () => resolve({status: answer.statusCode, text: Buffer.concat(chunks).toString('utf8')}));
      },
    );

    call.setTimeout(WAIT_MS, () => call.destroy(new Error(`${method} ${requestPath} timed out`)));
    call.on('error', reject);
    call.end(body);
  });

/** GET /state, parsed. */
export const readState = async () => {
  const answer = await request('GET', '/state');

  if (answer.status !== 200) {
    throw new Error(`GET /state answered HTTP ${answer.status}: ${answer.text}`);
  }

  return JSON.parse(answer.text);
};

/** Moves the test host's clock forward; timers due by then fire before the answer. */
export const advanceClock = async (advanceMs) => {
  const answer = await request('POST', '/_mndw/test/clock', JSON.stringify({advanceMs}));

  if (answer.status !== 200) {
    throw new Error(`the clock step answered HTTP ${answer.status}: ${answer.text}`);
  }

  return JSON.parse(answer.text).nowMs;
};

/** Moves the clock to `targetMs` (it never goes back). */
export const moveTo = async (targetMs) => {
  const nowMs = await advanceClock(0);

  await advanceClock(Math.max(targetMs - nowMs, 0));
};

/** Polls `read` until `accept` takes its value; throws with `what` after `timeoutMs`. */
export const waitUntil = async (what, read, accept, timeoutMs = WAIT_MS) => {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await read();

    if (accept(value)) {
      return value;
    }

    if (Date.now() >= deadline) {
      throw new Error(`${what}: not reached within ${timeoutMs} ms (last: ${JSON.stringify(value)})`);
    }

    await sleep(20);
  }
};

/** A WebSocket to /trace with a queue of the JSON messages it received. */
export const connect = () =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws+unix:${socketPath()}:/trace`);
    const queue = [];
    const waiting = new Set();
    let closeCode = null;

    const wake = () => {
      for (const listener of [...waiting]) {
        listener();
      }
    };

    socket.on('message', (data) => {
      queue.push(JSON.parse(data.toString('utf8')));
      wake();
    });
    socket.on('close', (code) => {
      closeCode = code;
      wake();
    });
    socket.on('error', reject);
    socket.once('open', () => {
      const connection = {
        send: (value) => socket.send(JSON.stringify(value)),
        close: () => socket.close(1000),

        /** The next message of one of `types` (every other one is passed over and kept in `seen`). */
        seen: [],
        next: (...types) =>
          new Promise((resolveNext, rejectNext) => {
            const timer = setTimeout(() => {
              waiting.delete(look);
              rejectNext(
                new Error(
                  `no ${types.join(' or ')} message within ${WAIT_MS} ms (seen: ${JSON.stringify(connection.seen)})`,
                ),
              );
            }, WAIT_MS);

            const look = () => {
              while (queue.length > 0) {
                const message = queue.shift();

                connection.seen.push(message);

                if (types.includes(message.type)) {
                  clearTimeout(timer);
                  waiting.delete(look);
                  resolveNext(message);

                  return;
                }
              }

              if (closeCode !== null) {
                clearTimeout(timer);
                waiting.delete(look);
                rejectNext(new Error(`the connection was closed with code ${closeCode}`));
              }
            };

            waiting.add(look);
            look();
          }),

        /** Messages that arrived and were not read yet, without waiting. */
        pending: () => queue.splice(0),
      };

      resolve(connection);
    });
  });

/** The scenario file as the host reads it. */
export const readScenario = (name) => JSON.parse(readFileSync(path.join(SCENARIOS, `${name}.json`), 'utf8'));

// A hop line is `<ttl>  <address> <rtt> ms ...` with `*` for a probe that got no answer. This is the reader of the
// scenario's own text and shares nothing with the plugin's parser.
const hopOf = (line) => {
  const tokens = line.trim().split(/\s+/);
  const ttl = Number(tokens[0]);

  if (!/^\d+$/.test(tokens[0])) {
    return null;
  }

  const probes = [];
  let address = null;

  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index] === '*') {
      probes.push({timeout: true});
    } else if (tokens[index + 1] === 'ms') {
      probes.push({address, rttMs: Number(tokens[index])});
      index += 1;
    } else {
      address = tokens[index];
    }
  }

  return {ttl, probes};
};

/**
 * What the scenario prints, in order, with the time on the host's clock: `{atMs, hop}` for each hop line, and
 * `endMs` for the end of its script (the last output plus the exit's own delay).
 */
export const scenarioTimeline = (scenario) => {
  const hops = [];
  let atMs = 0;

  for (const entry of scenario.output ?? []) {
    atMs += entry.afterMs;

    for (const line of (entry.stdout ?? '').split('\n')) {
      const hop = hopOf(line);

      if (hop !== null) {
        hops.push({atMs, hop});
      }
    }
  }

  return {hops, endMs: atMs + (scenario.exit?.afterMs ?? 0)};
};

/** The last non-empty line the scenario writes to stderr: what a failed run reports. */
export const scenarioError = (scenario) =>
  (scenario.output ?? [])
    .flatMap((entry) => (entry.stderr ?? '').split('\n'))
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .at(-1);
