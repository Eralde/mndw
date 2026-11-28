import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {CHECKS} from './lib/checks.js';
import {createMndwdTransport, login, sleep, startBackend} from './lib/transport.js';

const USAGE = [
  'usage:',
  '  node check/check.js --backend <executable> [--traceroute <path>]',
  '  node check/check.js --url <http://address[:port]> --plugin <name> [--login <user>]',
  '',
  '  --backend      starts the executable as a service and checks it over Unix sockets (no mndwd, no device)',
  '  --traceroute   the program the backend runs; default check/fake-traceroute.sh (a relative path is',
  '                 resolved by the backend against the example directory)',
  '  --url          checks a plugin packed with the fake (node check/pack-check-plugin.js) behind a running mndwd;',
  '                 the password for --login comes from the MNDW_CHECK_PASSWORD variable',
].join('\n');

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TRACEROUTE = 'check/fake-traceroute.sh';
const IDLE_TIMEOUT_MS = 5000;
const CHECK_TIMEOUT_MS = 40_000;

const VALUE_OPTIONS = new Set(['--backend', '--traceroute', '--url', '--plugin', '--login']);

const parseArguments = (argv) => {
  const values = {};

  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];

    if (!VALUE_OPTIONS.has(name) || value === undefined || value.startsWith('--') || name in values) {
      return null;
    }

    values[name] = value;
  }

  const direct = values['--backend'] !== undefined;
  const through = values['--url'] !== undefined;

  if (direct === through) {
    return null;
  }

  if (direct && (values['--plugin'] !== undefined || values['--login'] !== undefined)) {
    return null;
  }

  if (through && (values['--plugin'] === undefined || values['--traceroute'] !== undefined)) {
    return null;
  }

  return {
    backend: values['--backend'],
    traceroute: values['--traceroute'] ?? DEFAULT_TRACEROUTE,
    url: values['--url'],
    plugin: values['--plugin'],
    login: values['--login'],
  };
};

// What the script started: removed on every exit path, `SIGINT` included.
const backends = [];
let directory = null;

const cleanup = () => {
  for (const backend of backends.splice(0)) {
    backend.dispose();
  }

  if (directory !== null) {
    rmSync(directory, {recursive: true, force: true});
    directory = null;
  }
};

const describeError = (error) => {
  const text = error instanceof Error ? error.message : String(error);
  const prefix = error instanceof Error && error.constructor !== Error ? `${error.constructor.name}: ` : '';

  return (prefix + text).replace(/\s+/g, ' ').slice(0, 400);
};

const waitIdle = async (transport) => {
  const deadline = Date.now() + IDLE_TIMEOUT_MS;

  for (;;) {
    const response = await transport.get('/state');
    const active = response.body?.activeRuns;

    if (response.status !== 200) {
      throw new Error(`before the check, GET /state answered HTTP ${response.status}: ${response.text.slice(0, 100)}`);
    }

    if (active === 0) {
      return;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `before the check, GET /state did not report activeRuns 0 within 5 s (last: ${JSON.stringify(active)})`,
      );
    }

    await sleep(100);
  }
};

const withTimeout = async (promise, timeoutMs) => {
  let timer = null;

  try {
    return await Promise.race([
      promise,
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`the check did not finish within ${timeoutMs / 1000} s`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const createTransport = async (options) => {
  if (options.url !== undefined) {
    // Without --login the daemon is expected to need none (`--dev`), so no request goes to /auth.
    const cookie = options.login === undefined
      ? ''
      : await login({url: options.url, user: options.login, password: process.env.MNDW_CHECK_PASSWORD});

    return {transport: createMndwdTransport({url: options.url, plugin: options.plugin, cookie})};
  }

  directory = mkdtempSync(path.join(tmpdir(), 'trc-'));

  const startInstance = async ({name, extraArgs = [], traceroute = options.traceroute}) => {
    const backend = startBackend({
      executable: path.resolve(options.backend),
      directory,
      name,
      args: ['--traceroute', traceroute, ...extraArgs],
      pluginDir: PLUGIN_DIR,
    });

    backends.push(backend);
    await backend.waitReady();

    return backend;
  };

  return {
    transport: await startInstance({name: 'main'}),
    startInstance,
    missingProgram: path.join(directory, 'no-such-traceroute'),
  };
};

const report = (tag, id, text) => {
  console.log(`${tag.padEnd(4)} ${String(id).padEnd(2)} ${text}`);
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

  let environment;

  try {
    environment = await createTransport(options);
  } catch (error) {
    console.error(`error: ${describeError(error)}`);

    return 1;
  }

  const {transport, startInstance, missingProgram} = environment;
  const results = {rssKb: null};
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const check of CHECKS) {
    if (check.directOnly && transport.mode !== 'direct') {
      report('skip', check.id, 'direct mode only');
      skipped += 1;

      continue;
    }

    const opened = [];
    const context = {
      transport,
      results,
      startInstance,
      missingProgram,
      open: async () => {
        const connection = await transport.connect();

        opened.push(connection);

        return connection;
      },
    };

    try {
      // Check 1 is the one that waits for a service that is still starting.
      if (check.id !== 1) {
        await waitIdle(transport);
      }

      await withTimeout(check.run(context), CHECK_TIMEOUT_MS);
      report('ok', check.id, check.title);
      passed += 1;
    } catch (error) {
      report('FAIL', check.id, `${check.title}: ${describeError(error)}`);
      failed += 1;
    } finally {
      for (const connection of opened) {
        connection.close();
      }

      // The pid file keeps only the last fake; the exit handler kills every one that was seen.
      transport.processes?.collectPid();
    }
  }

  console.log(`rssKb: ${results.rssKb}`);
  console.log(`${passed} passed, ${failed} failed, ${skipped} skipped`);

  return failed === 0 ? 0 : 1;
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
