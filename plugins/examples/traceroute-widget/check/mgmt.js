import {existsSync, readFileSync, writeFileSync} from 'node:fs';

import {
  MgmtError,
  createMgmtClient,
  formatEntry,
  install,
  isMaintenance,
  mergeNames,
  parseNames,
  servicesOff,
  servicesOn,
  waitForState,
} from './lib/mgmt.js';
import {login} from './lib/transport.js';

const USAGE = [
  'usage: node check/mgmt.js --url <http://address[:port]> [--login <user>] <command> [args]',
  '',
  '  list [--json]                 one line per plugin: name, approval, enabled, runtime state;',
  '                                --json prints GET /api/mgmt/list as it came',
  '  runtime                       GET /api/mgmt/runtime as it came',
  '  upload <zip>',
  '  approve|enable|disable|delete <name>',
  '  install <zip> [--replace]     upload, approve when pending, enable; an installed plugin of the same name',
  '                                is only enabled, or deleted and uploaded again with --replace',
  '  wait <name> <state> [--timeout-ms <n>]',
  '                                poll the list until the runtime state is <state> (default 60000 ms)',
  '  services-off --save <file> [--keep <name>[,...]]',
  '                                disable every enabled plugin with a service backend; add their names to',
  '                                <file> (names already in it stay)',
  '  services-on --from <file>     enable the plugins named in <file>',
  '',
  '  The password for --login comes from the MNDW_CHECK_PASSWORD variable. A refused call prints the HTTP',
  '  status, the error code and the body. Exit codes: 0 done, 1 failed, 2 usage, 3 refused with',
  '  BACKEND_MAINTENANCE.',
].join('\n');

const DEFAULT_WAIT_MS = 60_000;

// The positional arguments of each command and the options it takes (true: a flag, false: takes a value).
const COMMANDS = {
  list: {args: 0, options: {'--json': true}},
  runtime: {args: 0, options: {}},
  upload: {args: 1, options: {}},
  approve: {args: 1, options: {}},
  enable: {args: 1, options: {}},
  disable: {args: 1, options: {}},
  delete: {args: 1, options: {}},
  install: {args: 1, options: {'--replace': true}},
  wait: {args: 2, options: {'--timeout-ms': false}},
  'services-off': {args: 0, options: {'--save': false, '--keep': false}, required: ['--save']},
  'services-on': {args: 0, options: {'--from': false}, required: ['--from']},
};
const GLOBAL_OPTIONS = new Set(['--url', '--login']);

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

    if (name in values) {
      return null;
    }

    const flag = COMMANDS[positional[0]]?.options[name];

    if (flag === true) {
      values[name] = true;
      index += 1;

      continue;
    }

    const value = argv[index + 1];

    if ((flag !== false && !GLOBAL_OPTIONS.has(name)) || value === undefined || value.startsWith('--')) {
      return null;
    }

    values[name] = value;
    index += 2;
  }

  const [command, ...args] = positional;
  const spec = COMMANDS[command];

  if (spec === undefined || args.length !== spec.args || values['--url'] === undefined) {
    return null;
  }

  if ((spec.required ?? []).some((option) => values[option] === undefined)) {
    return null;
  }

  const timeoutMs = Number(values['--timeout-ms'] ?? DEFAULT_WAIT_MS);

  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return null;
  }

  return {command, args, values, timeoutMs};
};

const run = async (client, {command, args, values, timeoutMs}) => {
  switch (command) {
    case 'list':
      if (values['--json']) {
        process.stdout.write(await client.listRaw());
      } else {
        for (const entry of await client.list()) {
          console.log(formatEntry(entry));
        }
      }

      return 0;
    case 'runtime':
      process.stdout.write(await client.runtimeRaw());

      return 0;
    case 'upload': {
      const entry = await client.upload(readFileSync(args[0]));

      console.log(formatEntry(entry));

      return 0;
    }
    case 'approve':
    case 'enable':
    case 'disable':
    case 'delete': {
      const entry = await client[command](args[0]);

      console.log(entry.name === undefined ? `${args[0]} deleted` : formatEntry(entry));

      return 0;
    }
    case 'install': {
      const {name, steps} = await install(client, {archive: readFileSync(args[0]), replace: values['--replace']});

      console.log(`${name}: ${steps.length === 0 ? 'installed and enabled already' : steps.join(', ')}`);

      return 0;
    }
    case 'wait': {
      await waitForState(client, {name: args[0], state: args[1], timeoutMs});
      console.log(`${args[0]} ${args[1]}`);

      return 0;
    }
    case 'services-off': {
      const file = values['--save'];
      const keep = (values['--keep'] ?? '').split(',').filter((name) => name !== '');
      const saved = existsSync(file) ? parseNames(readFileSync(file, 'utf8')) : [];
      const disabled = await servicesOff(client, {keep});

      writeFileSync(file, mergeNames(saved, disabled).map((name) => `${name}\n`).join(''));
      console.log(`disabled: ${disabled.join(' ') || '(none)'}`);

      return 0;
    }
    case 'services-on': {
      const {enabled, missing} = await servicesOn(client, parseNames(readFileSync(values['--from'], 'utf8')));

      console.log(`enabled: ${enabled.join(' ') || '(none)'}`);

      if (missing.length > 0) {
        console.log(`not installed any more: ${missing.join(' ')}`);
      }

      return 0;
    }
  }
};

const main = async (argv) => {
  const options = parseArguments(argv);

  if (options === null) {
    console.error(USAGE);

    return 2;
  }

  try {
    const url = options.values['--url'];
    const user = options.values['--login'];
    // Without --login the daemon is expected to need none (`--dev`), so no request goes to /auth.
    if (user === undefined) {
      return await run(createMgmtClient({url, cookie: ''}), options);
    }

    // MNDW_MGMT_COOKIE_FILE keeps one session across calls: the router refuses logins when a script logs in for
    // every call. A stale cookie (HTTP 401) is replaced by a fresh login once.
    const cookieFile = process.env.MNDW_MGMT_COOKIE_FILE;
    const freshLogin = async () => {
      const value = await login({url, user, password: process.env.MNDW_CHECK_PASSWORD});

      if (cookieFile) {
        writeFileSync(cookieFile, value, {mode: 0o600});
      }

      return value;
    };
    const cached = cookieFile && existsSync(cookieFile) ? readFileSync(cookieFile, 'utf8').trim() : '';

    if (!cached) {
      return await run(createMgmtClient({url, cookie: await freshLogin()}), options);
    }

    try {
      return await run(createMgmtClient({url, cookie: cached}), options);
    } catch (error) {
      if (!(error instanceof MgmtError && error.status === 401)) {
        throw error;
      }

      return await run(createMgmtClient({url, cookie: await freshLogin()}), options);
    }
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);

    return isMaintenance(error) ? 3 : 1;
  }
};

process.exit(await main(process.argv.slice(2)));
