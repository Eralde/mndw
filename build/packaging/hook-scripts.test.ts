import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {afterEach, describe, expect, it} from 'vitest';

interface HookCase {
  readonly name: string;
  readonly hook: string;
  readonly args: string[];
  readonly env: Record<string, string>;
  readonly files?: Record<string, string>;
  readonly expectedFiles?: Record<string, string | null>;
  readonly body: unknown;
  readonly event: {readonly topic: string; readonly payload: unknown};
}

interface HookRootOptions {
  readonly curl?: boolean;
}

const fakeCurlScript = `#!/bin/sh
printf '%s\\n' "$*" > "$MNDW_ROOT/curl-call"
while [ "$#" -gt 0 ]; do
  case "$1" in
    -d|--data) printf '%s' "$2" > "$MNDW_ROOT/curl-body"; shift ;;
    -X|--request) printf '%s' "$2" > "$MNDW_ROOT/curl-method"; shift ;;
    -H|--header) printf '%s' "$2" > "$MNDW_ROOT/curl-header"; shift ;;
    http://*) printf '%s' "$1" > "$MNDW_ROOT/curl-url" ;;
  esac
  shift
done
`;

const fakeGnuWgetScript = `#!/bin/sh
printf '%s\\n' "$*" > "$MNDW_ROOT/wget-call"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --post-data=*) printf '%s' "\${1#--post-data=}" > "$MNDW_ROOT/wget-body"; printf 'POST' > "$MNDW_ROOT/wget-method" ;;
    --post-data) printf '%s' "$2" > "$MNDW_ROOT/wget-body"; printf 'POST' > "$MNDW_ROOT/wget-method"; shift ;;
    --header=*) printf '%s' "\${1#--header=}" > "$MNDW_ROOT/wget-header" ;;
    --header) printf '%s' "$2" > "$MNDW_ROOT/wget-header"; shift ;;
    http://*) printf '%s' "$1" > "$MNDW_ROOT/wget-url" ;;
  esac
  shift
done
`;

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
const goldenDirectory = path.join(repoRoot, 'contracts', 'hooks');
const cases: HookCase[] = fs.readdirSync(goldenDirectory)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map((file) => {
    return JSON.parse(fs.readFileSync(path.join(goldenDirectory, file), 'utf8')) as HookCase;
  });
const fixtures: string[] = [];

const hookCase = (name: string): HookCase => {
  const testCase = cases.find((item) => item.name === name);

  if (!testCase) {
    throw new Error(`Missing hook contract: ${name}`);
  }

  return testCase;
};

const writeExecutable = (file: string, contents: string): void => {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, contents);
  fs.chmodSync(file, 0o755);
};

const linkSystemTools = (bin: string, tools: readonly string[]): void => {
  const directories = (process.env.PATH ?? '').split(path.delimiter);

  for (const tool of tools) {
    const source = directories.map((directory) => path.join(directory, tool)).find((candidate) =>
      fs.existsSync(candidate)
    );

    if (!source) {
      throw new Error(`Cannot find ${tool} on PATH`);
    }

    fs.symlinkSync(source, path.join(bin, tool));
  }
};

const readFixture = (root: string, file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

const hookPathTools = ['sh', 'dirname', 'cat', 'pwd', 'tr', 'sed'];

const createHookRoot = (options: HookRootOptions = {}): {root: string; bin: string} => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-hook-'));
  const bin = path.join(root, 'bin');

  fixtures.push(root);
  fs.mkdirSync(path.join(root, 'var', 'lib', 'mndw'), {recursive: true});
  fs.mkdirSync(path.join(root, 'var', 'run'), {recursive: true});
  fs.mkdirSync(bin, {recursive: true});
  fs.writeFileSync(path.join(root, 'var', 'lib', 'mndw', 'frontend-port'), '99\n');

  if (options.curl !== false) {
    writeExecutable(path.join(bin, 'curl'), fakeCurlScript);
  }

  writeExecutable(path.join(bin, 'init-script'), '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$MNDW_ROOT/init-calls"\n');
  writeExecutable(path.join(bin, 'logger'), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$MNDW_ROOT/logger.log"\n');

  return {root, bin};
};

const ifIpChangedCase = (env: Record<string, string>): HookCase => {
  const base = hookCase('ifipchanged-connected');
  const merged = {...base.env, ...env};

  return {
    ...base,
    env: merged,
    body: {
      hook: 'ifipchanged.d',
      action: '',
      payload: {
        interface: merged.id ?? '',
        systemName: merged.system_name ?? '',
        address: merged.address ?? '',
        mask: merged.mask ?? '',
        link: merged.link ?? '',
        connected: merged.connected === 'yes',
      },
    },
  };
};

const deviceUrlFile = (root: string): string => path.join(root, 'var', 'run', 'mndwd-device-url');

const waitForRecord = async (file: string, timeoutMs = 4000): Promise<string | null> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    if (fs.existsSync(file)) {
      return fs.readFileSync(file, 'utf8');
    }

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }

  return null;
};

const waitForRecordChange = async (file: string, current: string, timeoutMs = 250): Promise<string> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    const contents = fs.readFileSync(file, 'utf8');

    if (contents !== current) {
      return contents;
    }

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }

  return fs.readFileSync(file, 'utf8');
};

const invokeHook = (
  root: string,
  bin: string,
  testCase: HookCase,
  env: Record<string, string> = {},
): {stdout: string; stderr: string} => {
  const script = path.join(repoRoot, 'build', 'packaging', 'hooks', 'ndm', testCase.hook, '10-mndw');
  const result = spawnSync(
    'sh',
    [script, ...testCase.args],
    {
      cwd: repoRoot,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: root,
        MNDW_ROOT: root,
        MNDW_PORT_FILE: path.join(root, 'var', 'lib', 'mndw', 'frontend-port'),
        ...testCase.env,
        ...env,
      },
      encoding: 'utf8',
    },
  );

  expect(result.status, result.stderr).toBe(0);

  return {stdout: result.stdout, stderr: result.stderr};
};

const runHook = (root: string, bin: string, testCase: HookCase): string => {
  invokeHook(root, bin, testCase);

  return readFixture(root, 'curl-body');
};

const assertContractBody = (body: string, testCase: HookCase): void => {
  let actualBody: unknown;

  expect(() => {
    actualBody = JSON.parse(body) as unknown;
  }).not.toThrow();
  expect(actualBody).toEqual(testCase.body);
};

const assertPostRequest = (root: string, client: string, testCase: HookCase): void => {
  assertContractBody(readFixture(root, `${client}-body`), testCase);
  expect(readFixture(root, `${client}-method`)).toBe('POST');
  expect(readFixture(root, `${client}-header`)).toBe('Content-Type: application/json');
  expect(readFixture(root, `${client}-url`)).toBe('http://127.0.0.1:99/_internal/hook');
};

const assertExpectedFiles = (root: string, expectedFiles?: Record<string, string | null>): void => {
  for (const [file, contents] of Object.entries(expectedFiles ?? {})) {
    const filePath = path.join(root, file);

    if (contents === null) {
      expect(fs.existsSync(filePath)).toBe(false);
    } else {
      expect(fs.readFileSync(filePath, 'utf8')).toBe(contents);
    }
  }
};

describe('NDMS hook scripts', () => {
  afterEach(() => {
    for (const fixture of fixtures.splice(0)) {
      fs.rmSync(fixture, {recursive: true, force: true});
    }
  });

  for (const testCase of cases) {
    it(`matches the ${testCase.name} contract`, () => {
      const {root, bin} = createHookRoot();

      for (const [file, contents] of Object.entries(testCase.files ?? {})) {
        const filePath = path.join(root, file);

        fs.mkdirSync(path.dirname(filePath), {recursive: true});
        fs.writeFileSync(filePath, contents);
      }

      assertContractBody(runHook(root, bin, testCase), testCase);
      assertExpectedFiles(root, testCase.expectedFiles);
    });
  }

  it('uses the interface saved by WAN start when stop omits it, then removes the saved interface', () => {
    const {root, bin} = createHookRoot();
    const start = hookCase('wan-start');
    const stop = hookCase('wan-stop-no-interface');

    assertContractBody(runHook(root, bin, start), start);
    assertExpectedFiles(root, start.expectedFiles);
    assertContractBody(runHook(root, bin, stop), stop);
    assertExpectedFiles(root, stop.expectedFiles);
  });

  it('sends USB attach only for the block subsystem', () => {
    const {root, bin} = createHookRoot();
    const testCase = hookCase('usb-start');

    invokeHook(root, bin, testCase, {usb_subsystem: 'scsi'});
    expect(fs.existsSync(path.join(root, 'curl-body'))).toBe(false);

    invokeHook(root, bin, testCase, {usb_subsystem: 'block'});
    assertPostRequest(root, 'curl', testCase);
  });

  it('restarts mndwd in the background when br0 receives a new address', async () => {
    const {root, bin} = createHookRoot();
    const testCase = ifIpChangedCase({
      system_name: 'br0',
      address: '192.0.2.99',
      MNDW_INIT_SCRIPT: path.join(bin, 'init-script'),
    });

    fs.writeFileSync(deviceUrlFile(root), 'http://192.0.2.10\n');

    const body = runHook(root, bin, testCase);

    assertContractBody(body, testCase);
    expect(await waitForRecord(path.join(root, 'init-calls'))).toBe('restart\n');
    expect(fs.readFileSync(path.join(root, 'logger.log'), 'utf8')).toContain('-t mndw');
  });

  it('restarts mndwd only once when br0 repeats the same new address', async () => {
    const {root, bin} = createHookRoot();
    const testCase = ifIpChangedCase({
      system_name: 'br0',
      address: '192.0.2.99',
      MNDW_INIT_SCRIPT: path.join(bin, 'init-script'),
    });
    const calls = path.join(root, 'init-calls');

    fs.writeFileSync(deviceUrlFile(root), 'http://192.0.2.10\n');

    assertContractBody(runHook(root, bin, testCase), testCase);
    expect(await waitForRecord(calls)).toBe('restart\n');
    expect(fs.readFileSync(deviceUrlFile(root), 'utf8')).toBe('http://192.0.2.99\n');

    assertContractBody(runHook(root, bin, testCase), testCase);
    expect(await waitForRecordChange(calls, 'restart\n')).toBe('restart\n');
  });

  it('does not restart mndwd when br0 keeps its address', () => {
    const {root, bin} = createHookRoot();
    const testCase = ifIpChangedCase({
      system_name: 'br0',
      address: '192.0.2.10',
      MNDW_INIT_SCRIPT: path.join(bin, 'init-script'),
    });

    fs.writeFileSync(deviceUrlFile(root), 'http://192.0.2.10:8080\n');

    assertContractBody(runHook(root, bin, testCase), testCase);
    expect(fs.existsSync(path.join(root, 'init-calls'))).toBe(false);
  });

  it('does not restart mndwd for another interface', () => {
    const {root, bin} = createHookRoot();
    const testCase = ifIpChangedCase({
      system_name: 'apcli0',
      address: '192.0.2.99',
      MNDW_INIT_SCRIPT: path.join(bin, 'init-script'),
    });

    fs.writeFileSync(deviceUrlFile(root), 'http://192.0.2.10\n');

    assertContractBody(runHook(root, bin, testCase), testCase);
    expect(fs.existsSync(path.join(root, 'init-calls'))).toBe(false);
  });

  it('does not restart mndwd when br0 is disconnected', () => {
    const {root, bin} = createHookRoot();
    const testCase = ifIpChangedCase({
      system_name: 'br0',
      address: '192.0.2.99',
      connected: 'no',
      MNDW_INIT_SCRIPT: path.join(bin, 'init-script'),
    });

    fs.writeFileSync(deviceUrlFile(root), 'http://192.0.2.10\n');

    assertContractBody(runHook(root, bin, testCase), testCase);
    expect(fs.existsSync(path.join(root, 'init-calls'))).toBe(false);
  });

  it('does not restart mndwd when the device URL state file is missing', () => {
    const {root, bin} = createHookRoot();
    const testCase = ifIpChangedCase({
      system_name: 'br0',
      address: '192.0.2.99',
      MNDW_INIT_SCRIPT: path.join(bin, 'init-script'),
    });

    assertContractBody(runHook(root, bin, testCase), testCase);
    expect(fs.existsSync(path.join(root, 'init-calls'))).toBe(false);
  });

  it('posts with the bundled GNU wget when curl is absent', () => {
    const {root, bin} = createHookRoot({curl: false});
    const testCase = hookCase('time-synced');

    writeExecutable(path.join(root, 'libexec', 'wget-ssl'), fakeGnuWgetScript);
    linkSystemTools(bin, hookPathTools);

    invokeHook(root, bin, testCase, {PATH: bin});

    assertPostRequest(root, 'wget', testCase);

    const call = readFixture(root, 'wget-call');

    expect(call).toContain('-q');
    expect(call).toContain('-O /dev/null');
    expect(call).toContain('--timeout=1');
    expect(call).toContain('--tries=1');
  });

  it('falls back to curl when the bundled GNU wget is missing', () => {
    const {root, bin} = createHookRoot();
    const testCase = hookCase('time-synced');

    invokeHook(root, bin, testCase);

    assertPostRequest(root, 'curl', testCase);
  });

  it('prefers the bundled GNU wget over a wget on PATH and curl', () => {
    const {root, bin} = createHookRoot();
    const testCase = hookCase('time-synced');

    writeExecutable(path.join(root, 'libexec', 'wget-ssl'), fakeGnuWgetScript);
    writeExecutable(path.join(bin, 'wget'), '#!/bin/sh\nprintf \'%s\\n\' "$*" > "$MNDW_ROOT/path-wget-call"\n');

    invokeHook(root, bin, testCase);

    assertPostRequest(root, 'wget', testCase);
    expect(fs.existsSync(path.join(root, 'path-wget-call'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'curl-body'))).toBe(false);
  });

  it('exits quietly when neither the bundled GNU wget nor curl is installed', () => {
    const {root, bin} = createHookRoot({curl: false});
    const testCase = hookCase('time-synced');

    linkSystemTools(bin, hookPathTools);

    const result = invokeHook(root, bin, testCase, {PATH: bin});

    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });
});
