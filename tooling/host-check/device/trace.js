import {existsSync, readFileSync, writeFileSync} from 'node:fs';

import {createMndwdTransport, login} from '../lib/transport.js';

const USAGE = [
  'usage: node device/trace.js --url <http://address[:port]> --plugin <name> [--route <name>] [--login <user>] <mode>',
  '',
  '  hold --mode <name> [--ms <n>]       start a mode and read until the connection closes or n ms passed',
  '                                      (default 60000). Prints "started after <t> ms" once the mode runs,',
  '                                      then "closed code=<c> after <t> ms", "ended without a close code: …" or',
  '                                      "open after <t> ms". Killing the process while it holds drops the',
  '                                      connection without a close frame.',
  '  run --mode <name> [--ms <n>]        start a mode and wait for its end (default 30000 ms); exits 0 when it',
  '                                      ends with done/completed',
  '  state                               GET /state; prints the status and activeRuns, exits 0 on HTTP 200',
  '',
  '  The password for --login comes from MNDW_CHECK_PASSWORD. MNDW_MGMT_COOKIE_FILE keeps one session across',
  '  calls, shared with tooling/host-check/mgmt.js. Exit codes: 0 done, 1 failed, 2 usage.',
].join('\n');

const DEFAULT_MS = {hold: 60_000, run: 30_000};
const VALUE_OPTIONS = new Set(['--url', '--plugin', '--route', '--login', '--mode', '--ms']);
const MODES = new Set(['hold', 'run', 'state']);

const parseArguments = (argv) => {
  const values = {};
  const positional = [];

  for (let index = 0; index < argv.length;) {
    const name = argv[index];

    if (!name.startsWith('--')) {
      positional.push(name);
      index += 1;

      continue;
    }

    const value = argv[index + 1];

    if (!VALUE_OPTIONS.has(name) || name in values || value === undefined || value.startsWith('--')) {
      return null;
    }

    values[name] = value;
    index += 2;
  }

  const [mode, ...rest] = positional;

  if (
    !MODES.has(mode)
    || rest.length > 0
    || values['--url'] === undefined
    || values['--plugin'] === undefined
  ) {
    return null;
  }

  if ((mode === 'state') !== (values['--mode'] === undefined) || (mode === 'state' && values['--ms'] !== undefined)) {
    return null;
  }

  const ms = Number(values['--ms'] ?? DEFAULT_MS[mode] ?? 0);

  if (!Number.isInteger(ms) || ms < 0) {
    return null;
  }

  return {
    mode,
    url: values['--url'],
    plugin: values['--plugin'],
    route: values['--route'] ?? 'stream',
    user: values['--login'],
    modeName: values['--mode'],
    ms,
  };
};

const isUnauthorized = (error) => error instanceof Error && error.message.includes('HTTP 401');

// The same session file as check/mgmt.js: the router refuses logins when every call logs in afresh.
const withSession = async ({url, user}, action) => {
  if (user === undefined) {
    return action('');
  }

  const cookieFile = process.env.MNDW_MGMT_COOKIE_FILE;
  const freshLogin = async () => {
    const cookie = await login({url, user, password: process.env.MNDW_CHECK_PASSWORD});

    if (cookieFile) {
      writeFileSync(cookieFile, cookie, {mode: 0o600});
    }

    return cookie;
  };
  const cached = cookieFile && existsSync(cookieFile) ? readFileSync(cookieFile, 'utf8').trim() : '';

  if (!cached) {
    return action(await freshLogin());
  }

  try {
    return await action(cached);
  } catch (error) {
    if (!isUnauthorized(error)) {
      throw error;
    }

    return action(await freshLogin());
  }
};

const closedCode = (error) => /closed with code (\d+)/.exec(error instanceof Error ? error.message : '')?.[1];

const startMode = async (transport, mode, clock) => {
  const connection = await transport.connect();

  connection.send({type: 'start', mode});

  const first = await connection.next(5000);

  if (first.value?.type !== 'started') {
    connection.close();
    throw new Error(`start was answered with ${String(first.raw).slice(0, 200)}`);
  }

  console.log(`started after ${Math.round(performance.now() - clock)} ms`);

  return connection;
};

const hold = async (transport, {modeName, ms}) => {
  const begin = performance.now();
  const connection = await startMode(transport, modeName, begin);
  const deadline = begin + ms;
  let last = 'started';

  for (;;) {
    const remaining = deadline - performance.now();

    if (remaining <= 0) {
      break;
    }

    try {
      last = (await connection.next(remaining)).value?.type ?? 'unparsed';
    } catch (error) {
      const after = `after ${Math.round(performance.now() - begin)} ms (last ${last})`;
      const code = closedCode(error);

      if (code !== undefined) {
        console.log(`closed code=${code} ${after}`);

        return 0;
      }

      // Only the wait's own deadline means the connection is still open; anything else ended it.
      if (!(error instanceof Error && error.message.startsWith('no message within'))) {
        console.log(`ended without a close code: ${error instanceof Error ? error.message : String(error)} ${after}`);

        return 0;
      }

      break;
    }
  }

  console.log(`open after ${Math.round(performance.now() - begin)} ms (last ${last})`);
  connection.close();

  return 0;
};

const run = async (transport, {modeName, ms}) => {
  const begin = performance.now();
  const connection = await startMode(transport, modeName, begin);
  const deadline = begin + ms;
  let lines = 0;

  try {
    for (;;) {
      const entry = await connection.next(Math.max(deadline - performance.now(), 1));
      const type = entry.value?.type;

      if (type === 'line') {
        lines += 1;
      } else if (type === 'done' || type === 'error') {
        const outcome = type === 'done' ? `status=${entry.value.status}` : `code=${entry.value.code}`;

        console.log(`${type} ${outcome} lines=${lines} after ${Math.round(performance.now() - begin)} ms`);

        return type === 'done' && entry.value.status === 'completed' ? 0 : 1;
      }
    }
  } finally {
    connection.close();
  }
};

const state = async (transport) => {
  const response = await transport.get('/state');

  console.log(`state HTTP ${response.status} activeRuns=${response.body?.activeRuns ?? '?'}`);

  return response.status === 200 ? 0 : 1;
};

const main = async (argv) => {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(USAGE);

    return 2;
  }

  try {
    return await withSession(options, async (cookie) => {
      const transport = createMndwdTransport({
        url: options.url,
        plugin: options.plugin,
        route: options.route,
        cookie,
      });

      // The transport turns HTTP 401 into an error, which `withSession` answers with one fresh login.
      const modes = {hold, run, state};

      return await modes[options.mode](transport, options);
    });
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);

    return 1;
  }
};

process.exit(await main(process.argv.slice(2)));
