import {spawn, spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, rmSync} from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import {FetchTransport, LOGIN_FAILURE_REASON, SessionManager} from '@rci-tools/core';
import WebSocket from 'ws';

// A Unix socket path is limited to 104 bytes on macOS; stay below it.
const MAX_SOCKET_PATH = 100;
const REQUEST_TIMEOUT_MS = 5000;
const READY_TIMEOUT_MS = 5000;
const LOGIN_TIMEOUT_MS = 30_000;
const DEFAULT_PATH = '/usr/bin:/bin';

export const PLUGIN_ID = 'host-check';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const isAlive = (pid) => {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

// A process is gone when `kill(pid, 0)` reports ESRCH. A zombie still answers, which is the point: a service
// that kills its child without waiting for it has not finished the job.
export const waitGone = async (pid, timeoutMs = 1000) => {
  const deadline = Date.now() + timeoutMs;

  while (isAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }

    await sleep(20);
  }

  return true;
};

const toResult = (status, bytes) => {
  const raw = Buffer.from(bytes);
  const text = raw.toString('utf8');
  let body = null;

  try {
    body = JSON.parse(text);
  } catch {
    // Not JSON: the caller reads `text`.
  }

  return {status, text, body, bytes: raw};
};

const socketGet = (socketPath, requestPath) =>
  new Promise((resolve, reject) => {
    const request = http.request({socketPath, path: requestPath, method: 'GET', agent: false}, (response) => {
      const chunks = [];

      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve(toResult(response.statusCode, Buffer.concat(chunks))));
      response.on('error', reject);
    });

    request.setTimeout(REQUEST_TIMEOUT_MS, () => {
      request.destroy(new Error(`GET ${requestPath} timed out after ${REQUEST_TIMEOUT_MS} ms`));
    });
    request.on('error', reject);
    request.end();
  });

/**
 * Wraps a `ws` socket into a queue of received messages. Every wait has a deadline and rejects with a message
 * that says what was missing. `at` of a message is the time it was received, in milliseconds.
 */
const wrapSocket = (socket) => {
  const messages = [];
  const listeners = new Set();
  let cursor = 0;
  let closeCode = null;

  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  socket.on('message', (data, isBinary) => {
    const raw = isBinary ? data : data.toString('utf8');
    let value;

    if (!isBinary) {
      try {
        value = JSON.parse(raw);
      } catch {
        value = undefined;
      }
    }

    messages.push({at: performance.now(), binary: isBinary, raw, value});
    notify();
  });
  socket.on('close', (code) => {
    closeCode = code;
    notify();
  });
  // A reset connection is reported through `close`; the error event only has to be handled.
  socket.on('error', () => {});

  // `poll` returns `{value}` when it has an answer, `undefined` to keep waiting, and throws to give up.
  const waitFor = (poll, timeoutMs, timeoutMessage) =>
    new Promise((resolve, reject) => {
      let timer = null;

      const finish = () => {
        clearTimeout(timer);
        listeners.delete(attempt);
      };

      const attempt = () => {
        try {
          const result = poll();

          if (result !== undefined) {
            finish();
            resolve(result.value);
          }
        } catch (error) {
          finish();
          reject(error);
        }
      };

      timer = setTimeout(() => {
        finish();
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      listeners.add(attempt);
      attempt();
    });

  return {
    send: (value) => socket.send(JSON.stringify(value)),
    sendText: (text) => socket.send(text),
    sendBinary: (buffer) => socket.send(buffer, {binary: true}),
    close: () => {
      if (closeCode === null && socket.readyState !== WebSocket.CLOSED) {
        socket.close(1000);
      }
    },

    /** The next message not read yet, as `{at, binary, raw, value}`; `value` is the parsed JSON or undefined. */
    next: (timeoutMs) =>
      waitFor(
        () => {
          if (cursor < messages.length) {
            return {value: messages[cursor++]};
          }

          if (closeCode !== null) {
            throw new Error(`the connection was closed with code ${closeCode}`);
          }

          return undefined;
        },
        timeoutMs,
        `no message within ${timeoutMs} ms`,
      ),

    /** The first message not read yet, or null. */
    unread: () => (cursor < messages.length ? messages[cursor] : null),

    /** Resolves after `ms` and rejects if anything arrived or the connection closed meanwhile. */
    expectSilence: async (ms) => {
      await sleep(ms);

      if (cursor < messages.length) {
        throw new Error(`unexpected message: ${String(messages[cursor].raw).slice(0, 200)}`);
      }

      if (closeCode !== null) {
        throw new Error(`the connection was closed with code ${closeCode}`);
      }
    },

    /** The close code, once the peer has closed the connection. */
    waitClose: (timeoutMs) =>
      waitFor(
        () => closeCode === null ? undefined : {value: closeCode},
        timeoutMs,
        `not closed within ${timeoutMs} ms`,
      ),
  };
};

const openSocket = (url, headers = {}) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, {headers});
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`the WebSocket did not open within ${REQUEST_TIMEOUT_MS} ms`));
    }, REQUEST_TIMEOUT_MS);

    socket.once('open', () => {
      clearTimeout(timer);
      resolve(wrapSocket(socket));
    });
    socket.once('unexpected-response', (_request, response) => {
      clearTimeout(timer);
      socket.terminate();
      reject(new Error(`the WebSocket upgrade was refused with HTTP ${response.statusCode}`));
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

// `/proc` where it exists (BusyBox `ps` has neither `-p` nor a `command` column), `ps` on macOS.
const commandOf = (pid) => {
  if (existsSync('/proc/self/cmdline')) {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ');
    } catch {
      return '';
    }
  }

  const result = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {encoding: 'utf8'});

  return result.stdout ?? '';
};

/**
 * Starts the backend on its own socket with the line program's pid file in its runtime directory. The environment is what
 * mndwd gives a service (`environment.go`: `PATH` and the `MNDW_*` variables). The result is a transport:
 * `get(path)` and `connect()`, with the process helpers a check needs because here the script can see the
 * processes.
 */
export const startBackend = (
  {executable, directory, name, args, pluginDir, pluginId = PLUGIN_ID, route = 'stream'},
) => {
  const socketPath = path.join(directory, `${name}.sock`);
  const dataDir = path.join(directory, `${name}-data`);
  const runtimeDir = path.join(directory, `${name}-run`);
  const pidFile = path.join(runtimeDir, 'lines.pid');

  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) {
    throw new Error(
      `the socket path ${socketPath} is longer than ${MAX_SOCKET_PATH} bytes; set TMPDIR to a shorter directory`,
    );
  }

  mkdirSync(dataDir);
  mkdirSync(runtimeDir);

  const child = spawn(executable, args, {
    cwd: pluginDir,
    env: {
      PATH: process.env.PATH ?? DEFAULT_PATH,
      MNDW_BACKEND_SOCKET: socketPath,
      MNDW_PLUGIN_ID: pluginId,
      MNDW_BACKEND_PROTOCOL: '1',
      MNDW_PLUGIN_DIR: pluginDir,
      MNDW_PLUGIN_DATA_DIR: dataDir,
      MNDW_PLUGIN_RUNTIME_DIR: runtimeDir,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let exitInfo = null;
  let spawnError = null;
  let stderr = '';

  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });

  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      exitInfo = {code, signal};
      resolve(exitInfo);
    });
    child.on('error', (error) => {
      spawnError = error;
      exitInfo ??= {code: null, signal: null};
      resolve(exitInfo);
    });
  });

  const describeExit = () => {
    const lastLine = stderr.trim().split('\n').at(-1);
    const suffix = lastLine ? ` (stderr: ${lastLine})` : '';

    if (spawnError !== null) {
      return `could not be started: ${spawnError.message}`;
    }

    if (exitInfo.signal !== null) {
      return `was killed by ${exitInfo.signal}${suffix}`;
    }

    return `exited with code ${exitInfo.code}${suffix}`;
  };

  const get = (requestPath) => socketGet(socketPath, requestPath);

  // Every pid from the line program, so a failing check cannot leave a `sleep 3600` behind: the file keeps only the last.
  const seenPids = new Set();

  const pidInFile = () => {
    try {
      const text = readFileSync(pidFile, 'utf8').trim();

      return /^\d+$/.test(text) ? Number(text) : null;
    } catch {
      return null;
    }
  };

  const collectPid = () => {
    const pid = pidInFile();

    if (pid !== null) {
      seenPids.add(pid);
    }

    return pid;
  };

  const readPid = async (timeoutMs = 1000) => {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
      const pid = collectPid();

      if (pid !== null) {
        return pid;
      }

      if (Date.now() >= deadline) {
        throw new Error('the line program did not write its pid file');
      }

      await sleep(20);
    }
  };

  return {
    mode: 'direct',
    pluginId,
    socketPath,
    get,
    connect: () => openSocket(`ws+unix:${socketPath}:/${route}`),
    processes: {
      clearPid: () => {
        collectPid();
        rmSync(pidFile, {force: true});
      },
      collectPid,
      readPid,
    },
    signal: (signal) => child.kill(signal),

    /** The exit as `{code, signal}`, or null when the backend is still running after `timeoutMs`. */
    waitExit: (timeoutMs) => Promise.race([exited, sleep(timeoutMs).then(() => null)]),

    /** Resolves when `GET /_mndw/ready` answers 200; rejects at once when the process has exited. */
    waitReady: async () => {
      const deadline = Date.now() + READY_TIMEOUT_MS;

      for (;;) {
        if (exitInfo !== null) {
          throw new Error(`backend did not become ready: it ${describeExit()}`);
        }

        try {
          if ((await get('/_mndw/ready')).status === 200) {
            return;
          }
        } catch {
          // Not listening yet.
        }

        if (Date.now() >= deadline) {
          throw new Error(`backend did not become ready within ${READY_TIMEOUT_MS / 1000} s`);
        }

        await sleep(50);
      }
    },

    /** Synchronous, for exit handlers: kills the backend and the line program it may have left behind. */
    dispose: () => {
      if (exitInfo === null) {
        child.kill('SIGKILL');
      }

      collectPid();

      for (const pid of seenPids) {
        // A pid of an earlier run may have been given to another process since.
        if (isAlive(pid) && /lines\.sh|sleep/.test(commandOf(pid))) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Gone in the meantime.
          }
        }
      }
    },
  };
};

class CookieFetchTransport extends FetchTransport {
  constructor({authUrl, hasPassword}) {
    super();
    this.authUrl = authUrl;
    this.hasPassword = hasPassword;
    this.cookies = new Map();
    this.firstWwwAuthenticate = undefined;
    this.passwordWasRequired = false;
  }

  get cookieHeader() {
    return [...this.cookies.values()].join('; ');
  }

  request(url, init) {
    if (url === this.authUrl && init.method === 'POST' && !this.hasPassword) {
      this.passwordWasRequired = true;
      throw new Error('password required');
    }

    const headers = new Headers(init.headers);

    if (this.cookieHeader) {
      headers.set('cookie', this.cookieHeader);
    }

    return super.request(url, {...init, headers});
  }

  processResponse(response) {
    if (this.firstWwwAuthenticate === undefined) {
      this.firstWwwAuthenticate = response.headers.get('www-authenticate');
    }

    for (const line of response.headers.getSetCookie()) {
      const cookie = line.split(';', 1)[0].trim();
      const separator = cookie.indexOf('=');

      if (separator > 0) {
        this.cookies.set(cookie.slice(0, separator).trim(), cookie);
      }
    }

    return super.processResponse(response);
  }
}

const authChallengeHint = (transport) => {
  const offered = transport.firstWwwAuthenticate;

  if (offered === null || offered === undefined) {
    return '';
  }

  return `; WWW-Authenticate: ${offered}`;
};

/** Logs in the way the host does and returns the session `Cookie` header value. */
export const login = async ({url, user, password, timeoutMs = LOGIN_TIMEOUT_MS}) => {
  const base = url.replace(/\/+$/, '');
  const transport = new CookieFetchTransport({authUrl: `${base}/auth`, hasPassword: Boolean(password)});
  const session = new SessionManager(base, transport);
  let result;
  let timedOut = false;

  try {
    result = await new Promise((resolve, reject) => {
      let settled = false;
      let subscription;
      const finish = (callback, value) => {
        if (settled) {
          return;
        }

        settled = true;
        clearTimeout(timer);
        callback(value);
        subscription?.unsubscribe();
      };
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }

        settled = true;
        timedOut = true;
        const timeoutError = new Error(`login failed: no answer from ${url} within ${timeoutMs / 1000} s`);

        subscription?.unsubscribe();
        reject(timeoutError);
      }, timeoutMs);

      try {
        subscription = session.loginDetailed(user, password ?? '').subscribe({
          next: (value) => finish(resolve, value),
          error: (error) => finish(reject, error),
        });

        if (settled) {
          subscription.unsubscribe();
        }
      } catch (error) {
        finish(reject, error);
      }
    });
  } catch (error) {
    if (timedOut) {
      throw error;
    }

    if (transport.passwordWasRequired) {
      throw new Error('login failed: set the password in the MNDW_CHECK_PASSWORD variable', {cause: error});
    }

    throw new Error(`login failed: the device did not complete the handshake${authChallengeHint(transport)}`, {
      cause: error,
    });
  }

  if (result.success) {
    return transport.cookieHeader;
  }

  if (transport.passwordWasRequired) {
    throw new Error('login failed: set the password in the MNDW_CHECK_PASSWORD variable');
  }

  if (result.reason === LOGIN_FAILURE_REASON.REJECTED) {
    throw new Error('login failed: the device refused the user name or password');
  }

  throw new Error(`login failed: the device did not complete the handshake${authChallengeHint(transport)}`);
};

/** The transport for a plugin behind a running mndwd. `cookie` is what `login` returned, empty without `--login`. */
export const createMndwdTransport = ({url, plugin, route = 'stream', cookie}) => {
  const base = url.replace(/\/+$/, '');
  const headers = cookie ? {cookie} : {};
  const unauthorized = cookie
    ? 'HTTP 401: mndwd refused the session cookie'
    : 'HTTP 401: the daemon wants a login; pass --login <user> and set MNDW_CHECK_PASSWORD';

  return {
    mode: 'mndwd',
    processes: undefined,
    get: async (requestPath) => {
      const response = await fetch(`${base}/api/plugins/${plugin}${requestPath}`, {
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status === 401) {
        throw new Error(`GET ${requestPath}: ${unauthorized}`);
      }

      return toResult(response.status, Buffer.from(await response.arrayBuffer()));
    },
    connect: () =>
      openSocket(`${base.replace(/^http/, 'ws')}/ws/plugins/${plugin}/${route}`, headers).catch((error) => {
        throw error.message.includes('HTTP 401') ? new Error(`WebSocket: ${unauthorized}`, {cause: error}) : error;
      }),
  };
};
