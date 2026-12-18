import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {runBench} from './lib/bench-run.js';
import {createMndwdTransport, login, startBackend} from './lib/transport.js';

const USAGE = [
  'usage:',
  '  node bench.js --backend <executable> [--program <path>] [--route <name>] [<mode>]',
  '  node bench.js --url <http://address[:port]> --plugin <name> [--route <name>] [--login <user>] [<mode>]',
  '',
  '  modes (one at most):',
  '    (none)                    200 GET state, 200 echoes, 3 slow runs (start to started, line delays)',
  '    --echo-only               200 GET state and 200 echoes, no run: for a backend that answers every',
  '                              WebSocket message with the echo (check 11\'s INVALID_INPUT error)',
  '    --count <n>               n GET state requests, one after another',
  '    --rate <r> --seconds <t>  r echoes a second for t seconds on one connection',
  '',
  '  --backend, --program, --route, --url, --plugin and --login are those of check.js; the password for',
  '  --login comes from the MNDW_CHECK_PASSWORD variable. Prints one JSON line; durations in milliseconds.',
].join('\n');

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROGRAM = './lines.sh';

const VALUE_OPTIONS = new Set([
  '--backend',
  '--program',
  '--route',
  '--url',
  '--plugin',
  '--login',
  '--count',
  '--rate',
  '--seconds',
]);
const FLAG_OPTIONS = new Set(['--echo-only']);

const positive = (text, integer) => {
  const value = Number(text);

  return Number.isFinite(value) && value > 0 && (!integer || Number.isInteger(value)) ? value : null;
};

const parseMode = (values) => {
  const echoOnly = values['--echo-only'] !== undefined;
  const count = values['--count'];
  const rated = values['--rate'] !== undefined || values['--seconds'] !== undefined;

  if ([echoOnly, count !== undefined, rated].filter(Boolean).length > 1) {
    return null;
  }

  if (count !== undefined) {
    const parsed = positive(count, true);

    return parsed === null ? null : {mode: 'count', count: parsed};
  }

  if (rated) {
    const rate = positive(values['--rate'], false);
    const seconds = positive(values['--seconds'], false);

    return rate === null || seconds === null || Math.round(rate * seconds) < 1 ? null : {mode: 'rate', rate, seconds};
  }

  return {mode: echoOnly ? 'echo-only' : 'default'};
};

const parseArguments = (argv) => {
  const values = {};

  for (let index = 0; index < argv.length;) {
    const name = argv[index];

    if (name in values) {
      return null;
    }

    if (FLAG_OPTIONS.has(name)) {
      values[name] = true;
      index += 1;

      continue;
    }

    const value = argv[index + 1];

    if (!VALUE_OPTIONS.has(name) || value === undefined || value.startsWith('--')) {
      return null;
    }

    values[name] = value;
    index += 2;
  }

  const direct = values['--backend'] !== undefined;
  const through = values['--url'] !== undefined;

  if (direct === through) {
    return null;
  }

  if (direct && (values['--plugin'] !== undefined || values['--login'] !== undefined)) {
    return null;
  }

  if (
    through
    && (values['--plugin'] === undefined || values['--program'] !== undefined)
  ) {
    return null;
  }

  const mode = parseMode(values);

  if (mode === null) {
    return null;
  }

  return {
    backend: values['--backend'],
    program: values['--program'] ?? DEFAULT_PROGRAM,
    route: values['--route'] ?? 'stream',
    url: values['--url'],
    plugin: values['--plugin'],
    login: values['--login'],
    mode,
  };
};

// What the script started: removed on every exit path, `SIGINT` included.
let backend = null;
let directory = null;

const cleanup = () => {
  backend?.dispose();
  backend = null;

  if (directory !== null) {
    rmSync(directory, {recursive: true, force: true});
    directory = null;
  }
};

const createTransport = async (options) => {
  if (options.url !== undefined) {
    // Without --login the daemon is expected to need none (`--dev`), so no request goes to /auth.
    const cookie = options.login === undefined
      ? ''
      : await login({url: options.url, user: options.login, password: process.env.MNDW_CHECK_PASSWORD});

    return createMndwdTransport({url: options.url, plugin: options.plugin, route: options.route, cookie});
  }

  directory = mkdtempSync(path.join(tmpdir(), 'trb-'));
  backend = startBackend({
    executable: path.resolve(options.backend),
    directory,
    name: 'main',
    args: ['--program', options.program],
    route: options.route,
    pluginDir: PLUGIN_DIR,
  });
  await backend.waitReady();

  return backend;
};

const main = async (argv) => {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(USAGE);

    return 2;
  }

  if (options.backend !== undefined && !existsSync(options.backend)) {
    console.error(`the backend ${options.backend} does not exist`);

    return 2;
  }

  try {
    const transport = await createTransport(options);
    const result = await runBench({transport, options: options.mode});
    const target = options.url === undefined ? {backend: options.backend} : {url: options.url, plugin: options.plugin};

    console.log(JSON.stringify({...target, ...result}));

    return 0;
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);

    return 1;
  }
};

process.on('exit', cleanup);

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    cleanup();
    process.exit(128 + {SIGHUP: 1, SIGINT: 2, SIGTERM: 15}[signal]);
  });
}

process.exitCode = await main(process.argv.slice(2));

// Open sockets of a failed backend must not keep the script alive.
process.exit(process.exitCode);
