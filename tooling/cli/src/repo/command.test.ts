import {createHash} from 'node:crypto';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';

import {Command} from 'commander';
import {afterEach, describe, expect, test, vi} from 'vitest';

import {run} from '../index.js';
import {CliError} from '../errors.js';
import {type RepositoryCommandDependencies, addRepositoryCommand} from './command.js';
import {encryptRepositorySecretKey} from './key-file.js';
import {signUsignMessage} from './usign.js';
import {verifyRepository} from './verify.js';

const FIXTURE_ROOT = join(import.meta.dirname, '../../fixtures/repository/signatures');
const TEST_SECRET = readFileSync(join(FIXTURE_ROOT, 'test.sec'));
const TEST_PUBLIC = join(FIXTURE_ROOT, 'test.pub');
const directories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mndw-repo-command-'));

  directories.push(directory);

  return directory;
}

async function runCommand(
  args: readonly string[],
  dependencies: RepositoryCommandDependencies = {},
): Promise<void> {
  const program = new Command();

  program.name('mndw');
  addRepositoryCommand(program, dependencies);
  program.exitOverride();

  const repo = program.commands.find((command) => command.name() === 'repo');

  repo?.exitOverride();

  for (const command of repo?.commands ?? []) {
    command.exitOverride();
  }

  await program.parseAsync(['node', 'mndw', ...args], {from: 'node'});
}

function publishArgs(root: string, keyFile: string, extra: readonly string[]): string[] {
  return [
    'repo',
    'publish',
    '--site',
    root,
    '--key',
    keyFile,
    '--public-key',
    TEST_PUBLIC,
    '--refresh',
    ...extra,
  ];
}

async function writePublishedRepository(root: string, keyFile: string, index: Buffer): Promise<void> {
  const encryptedKey = await encryptRepositorySecretKey(TEST_SECRET, 'unused-passphrase');

  writeFileSync(
    join(root, 'mndw-repo.json'),
    JSON.stringify({
      name: 'Command test repository',
      homepage: 'https://example.org/plugins/',
      plugins: {},
    }),
  );
  writeFileSync(join(root, 'index.json'), index);
  writeFileSync(join(root, 'index.json.sig'), signUsignMessage(index, TEST_SECRET));
  writeFileSync(keyFile, encryptedKey);
}

function emptyIndex(expiresAt = '2027-06-18T10:00:00Z'): Buffer {
  return Buffer.from(JSON.stringify({
    formatVersion: 1,
    repository: {name: 'Command test repository', homepage: 'https://example.org/plugins/'},
    serial: 1,
    generatedAt: '2026-12-20T10:00:00Z',
    expiresAt,
    revokedKeys: [],
    plugins: [],
  }));
}

function versionIndex(archivePath: string, archiveBytes: Buffer, yanked = false): Buffer {
  return Buffer.from(JSON.stringify({
    formatVersion: 1,
    repository: {name: 'Command test repository', homepage: 'https://example.org/plugins/'},
    serial: 1,
    generatedAt: '2026-12-20T10:00:00Z',
    expiresAt: '2027-06-18T10:00:00Z',
    revokedKeys: [],
    plugins: [{
      name: 'sample-widget',
      author: {id: 'a-test', name: 'Test author'},
      source: 'https://example.org/source',
      license: 'MIT',
      versions: [{
        version: '1.0.0',
        mndw: '0.7',
        publishedAt: '2026-12-20T10:00:00Z',
        sourceCommit: '0123456789abcdef0123456789abcdef01234567',
        manifest: {manifestVersion: 1, name: 'sample-widget', version: '1.0.0'},
        texts: {en: {label: 'Sample'}, ru: {label: 'Пример'}},
        archives: {
          any: {
            path: archivePath,
            size: archiveBytes.length,
            sha256: createHash('sha256')
              .update(archiveBytes)
              .digest('hex'),
          },
        },
        ...(yanked ? {yanked: {reason: 'Withdrawn release', security: true}} : {}),
      }],
    }],
  }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();

  process.exitCode = undefined;

  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe('repository command registration', () => {
  test('registers entry, publish, and yank with the required key arguments', () => {
    const program = new Command();

    program.name('mndw');
    addRepositoryCommand(program);

    const repo = program.commands.find((command) => command.name() === 'repo');
    const entry = repo?.commands.find((command) => command.name() === 'entry');
    const publish = repo?.commands.find((command) => command.name() === 'publish');
    const yank = repo?.commands.find((command) => command.name() === 'yank');

    expect(entry).toBeDefined();
    expect(publish?.options.map((option) => option.long)).toContain('--public-key');
    expect(publish?.options.find((option) => option.long === '--public-key')?.mandatory).toBe(true);
    expect(publish?.options.map((option) => option.long)).toContain('--previous-public-key');
    expect(publish?.options.map((option) => option.long)).toContain('--revoke');
    expect(publish?.options.find((option) => option.long === '--revoke')?.description)
      .toBe('add a signing key id to the revocation list (repeatable)');
    expect(publish?.options.find((option) => option.long === '--refresh')?.description)
      .toBe('re-sign the same content with a new serial and new index dates');
    expect(yank?.usage()).toContain('<name> <version>');
    expect(yank?.options.map((option) => option.long)).toEqual([
      '--site',
      '--key',
      '--public-key',
      '--reason',
      '--security',
    ]);
    expect(yank?.options.filter((option) => option.long !== '--security').every((option) => option.mandatory)).toBe(
      true,
    );
  });
});

describe('repository commands', () => {
  test('keygen reads the automation passphrase and prints only public key details', async () => {
    const directory = tempDirectory();
    const keyFile = join(directory, 'K1.json');
    const publicKeyFile = join(directory, 'K1.pub');
    const passphrase = 'command-test-passphrase';
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    vi.stubEnv('MNDW_REPO_PASSPHRASE', passphrase);

    await runCommand(['repo', 'keygen', '--key-file', keyFile, '--public-key-file', publicKeyFile]);

    const printed = output.mock.calls.map(([chunk]) => String(chunk)).join('');

    expect(printed).toContain('Key ID: ');
    expect(printed).toContain('Key part: #ed25519:');
    expect(printed).toContain('Append this key part after the repository\'s own address to form the device setting.');
    expect(printed).not.toContain('mndw-plugins.eralde.dev');
    expect(printed).not.toContain(passphrase);
    expect(readFileSync(publicKeyFile, 'utf8')).toContain('untrusted comment: mndw repository public key');
  });

  test('verify prints success after checking a local signed repository', async () => {
    const root = tempDirectory();
    const index = emptyIndex();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    writeFileSync(join(root, 'index.json'), index);
    writeFileSync(join(root, 'index.json.sig'), signUsignMessage(index, TEST_SECRET));

    await runCommand(['repo', 'verify', root, '--key', TEST_PUBLIC]);

    expect(output.mock.calls.map(([chunk]) => String(chunk)).join(''))
      .toBe('Verified Command test repository: key 7af2c35dafbd16ba, 0 plugins, 0 versions, 0 archives\n');
  });
});

describe('repository verify command output', () => {
  test('verify reports missing archives from withdrawn versions', async () => {
    const root = tempDirectory();
    const index = versionIndex(
      'archives/sample-widget/1.0.0/sample-widget-1.0.0-any.zip',
      Buffer.from('archive'),
      true,
    );
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    writeFileSync(join(root, 'index.json'), index);
    writeFileSync(join(root, 'index.json.sig'), signUsignMessage(index, TEST_SECRET));

    await runCommand(['repo', 'verify', root, '--key', TEST_PUBLIC]);

    expect(output.mock.calls.map(([chunk]) => String(chunk)).join(''))
      .toContain('1 archives, 1 archive missing from withdrawn versions');
  });
});

describe('repository commands', () => {
  test('warns on stderr and succeeds when the repository index has expired', async () => {
    const root = tempDirectory();
    const index = emptyIndex('2000-01-01T00:00:00Z');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    writeFileSync(join(root, 'index.json'), index);
    writeFileSync(join(root, 'index.json.sig'), signUsignMessage(index, TEST_SECRET));

    await runCommand(['repo', 'verify', root, '--key', TEST_PUBLIC]);

    expect(stdout.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('Verified Command test repository');
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join(''))
      .toBe('Warning: repository index expired at 2000-01-01T00:00:00Z\n');
    expect(process.exitCode).toBeUndefined();
  });

  test('reports a failing verify as CliError and sets CLI exit code 1', async () => {
    const root = tempDirectory();
    const index = emptyIndex();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    writeFileSync(join(root, 'index.json'), index);
    writeFileSync(join(root, 'index.json.sig'), readFileSync(join(FIXTURE_ROOT, 'bad-signature.sig')));

    const failure = await verifyRepository(root, TEST_PUBLIC).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);

    await run(['node', 'mndw', 'repo', 'verify', root, '--key', TEST_PUBLIC]);

    expect(process.exitCode).toBe(1);
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain('Repository signature is invalid');
  });
});

describe('repository yank command', () => {
  test('repo yank publishes the requested version with the security flag', async () => {
    const root = tempDirectory();
    const keyFile = join(root, 'K1.json');
    const archivePath = 'archives/sample-widget/1.0.0/sample-widget-1.0.0-any.zip';
    const archive = Buffer.from('published archive');
    const archiveFile = join(root, archivePath);
    const input = new PassThrough();

    await writePublishedRepository(root, keyFile, versionIndex(archivePath, archive));
    mkdirSync(join(root, 'archives', 'sample-widget', '1.0.0'), {recursive: true});
    writeFileSync(archiveFile, archive);
    vi.stubEnv('MNDW_REPO_PASSPHRASE', 'unused-passphrase');

    const command = runCommand(
      [
        'repo',
        'yank',
        '--site',
        root,
        '--key',
        keyFile,
        '--public-key',
        TEST_PUBLIC,
        'sample-widget',
        '1.0.0',
        '--reason',
        'Archive exposed a token',
        '--security',
      ],
      {input},
    );

    input.write('y\n');

    await command;

    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as {
      plugins: Array<{versions: Array<{yanked?: {reason: string; security: boolean}}>}>;
    };

    expect(index.plugins[0]?.versions[0]?.yanked).toEqual({reason: 'Archive exposed a token', security: true});
  });
});

describe('repository command options', () => {
  test('rejects key-rotation options on repo yank', async () => {
    const root = tempDirectory();

    await expect(runCommand([
      'repo',
      'yank',
      'sample-widget',
      '1.0.0',
      '--site',
      root,
      '--key',
      join(root, 'K1.json'),
      '--public-key',
      TEST_PUBLIC,
      '--reason',
      'Unsupported release',
      '--previous-public-key',
      TEST_PUBLIC,
    ])).rejects.toThrow('unknown option');
  });
});

describe('repository publish prompt', () => {
  test('collects each repeated --revoke option in the change list', async () => {
    const root = tempDirectory();
    const index = emptyIndex();
    const keyFile = join(root, 'K1.json');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const input = new PassThrough();

    await writePublishedRepository(root, keyFile, index);

    input.end();

    await runCommand(
      publishArgs(
        root,
        keyFile,
        ['--revoke', 'aaaaaaaaaaaaaaaa', '--revoke', 'bbbbbbbbbbbbbbbb'],
      ),
      {input},
    );

    const printed = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');

    expect(printed).toContain('! revoke key aaaaaaaaaaaaaaaa');
    expect(printed).toContain('! revoke key bbbbbbbbbbbbbbbb');
    expect(readFileSync(join(root, 'index.json'))).toEqual(index);
    expect(process.exitCode).toBe(1);
  });

  test('treats EOF at publish confirmation as no, prints canceled, and writes nothing', async () => {
    const root = tempDirectory();
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const input = new PassThrough();
    const encryptedKey = await encryptRepositorySecretKey(TEST_SECRET, 'unused-passphrase');
    const oldIndex = emptyIndex();
    const oldSignature = Buffer.from(signUsignMessage(oldIndex, TEST_SECRET));
    const keyFile = join(root, 'K1.json');
    const publicKeyFile = join(root, 'K1.pub');

    writeFileSync(
      join(root, 'mndw-repo.json'),
      JSON.stringify({
        name: 'Command test repository',
        homepage: 'https://example.org/plugins/',
        plugins: {},
      }),
    );
    writeFileSync(join(root, 'index.json'), oldIndex);
    writeFileSync(join(root, 'index.json.sig'), oldSignature);
    writeFileSync(keyFile, encryptedKey);
    writeFileSync(publicKeyFile, readFileSync(TEST_PUBLIC));

    input.end();

    await runCommand(
      ['repo', 'publish', '--site', root, '--key', keyFile, '--public-key', publicKeyFile, '--refresh'],
      {input},
    );

    expect(output.mock.calls.map(([chunk]) => String(chunk)).join(''))
      .toContain('Canceled; no repository files were written.');
    expect(process.exitCode).toBe(1);
    expect(readFileSync(join(root, 'index.json'))).toEqual(oldIndex);
    expect(readFileSync(join(root, 'index.json.sig'))).toEqual(oldSignature);
    expect(existsSync(join(root, 'index.html'))).toBe(false);
  });
});

describe('repository keygen command with --url', () => {
  test('rejects an invalid --url before reading the passphrase', async () => {
    const directory = tempDirectory();
    const keyFile = join(directory, 'K1.json');
    const publicKeyFile = join(directory, 'K1.pub');

    vi.stubEnv('MNDW_REPO_PASSPHRASE', '');

    await expect(runCommand([
      'repo',
      'keygen',
      '--key-file',
      keyFile,
      '--public-key-file',
      publicKeyFile,
      '--url',
      'ftp://example.org/plugins/',
    ])).rejects.toThrow('Repository URL must be an http or https address ending in /');
    expect(existsSync(keyFile)).toBe(false);
    expect(existsSync(publicKeyFile)).toBe(false);
  });

  test('keygen prints a ready device setting with --url', async () => {
    const directory = tempDirectory();
    const keyFile = join(directory, 'K1.json');
    const publicKeyFile = join(directory, 'K1.pub');
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    vi.stubEnv('MNDW_REPO_PASSPHRASE', 'command-test-passphrase');

    await runCommand([
      'repo',
      'keygen',
      '--key-file',
      keyFile,
      '--public-key-file',
      publicKeyFile,
      '--url',
      'http://127.0.0.1:8080/plugins/',
    ]);

    const printed = output.mock.calls.map(([chunk]) => String(chunk)).join('');

    expect(printed).toContain('Device setting: http://127.0.0.1:8080/plugins/#ed25519:');
    expect(printed).not.toContain('Key part:');
    expect(printed).not.toContain('mndw-plugins.eralde.dev');
  });
});
