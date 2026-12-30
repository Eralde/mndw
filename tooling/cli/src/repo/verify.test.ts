import {createHash} from 'node:crypto';
import {type Server, type ServerResponse, createServer} from 'node:http';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {afterEach, describe, expect, test} from 'vitest';

import {parseUsignPublicKey, signUsignMessage} from './usign.js';
import {isAllowedRepositoryRedirect, verifyRepository} from './verify.js';

const FIXTURE_ROOT = join(import.meta.dirname, '../../fixtures/repository/signatures');
const testSecret = readFileSync(join(FIXTURE_ROOT, 'test.sec'));
const testPublic = readFileSync(join(FIXTURE_ROOT, 'test.pub'), 'utf8');
const testKeyId = parseUsignPublicKey(testPublic).id;
const directories: string[] = [];
const servers: Server[] = [];

interface ArchiveSpec {
  readonly bytes: Buffer;
  readonly size?: number;
  readonly sha256?: string;
  readonly write?: boolean;
  readonly yanked?: boolean;
}

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mndw-repo-verify-'));

  directories.push(directory);

  return directory;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256')
    .update(bytes)
    .digest('hex');
}

function indexBytes(
  options: {readonly revokedKeys?: readonly string[]; readonly archive?: ArchiveSpec} = {},
): Buffer {
  const archives: Record<string, unknown> = {};

  if (options.archive !== undefined) {
    archives.any = {
      path: 'archives/sample-widget/1.2.3/sample-widget-1.2.3-any.zip',
      size: options.archive.size ?? options.archive.bytes.length,
      sha256: options.archive.sha256 ?? sha256(options.archive.bytes),
    };
  }

  const plugins = options.archive === undefined
    ? []
    : [{
      name: 'sample-widget',
      author: {id: 'a-test', name: 'Test author'},
      source: 'https://example.org/source',
      license: 'MIT',
      versions: [{
        version: '1.2.3',
        mndw: '0.7',
        publishedAt: '2026-12-20T10:00:00Z',
        sourceCommit: '0123456789abcdef0123456789abcdef01234567',
        manifest: {manifestVersion: 1, name: 'sample-widget', version: '1.2.3'},
        texts: {en: {label: 'Sample'}, ru: {label: 'Пример'}},
        archives,
        ...(options.archive.yanked === true ? {yanked: {reason: 'Withdrawn release', security: true}} : {}),
      }],
    }];

  return Buffer.from(JSON.stringify({
    formatVersion: 1,
    repository: {name: 'Local test repository', homepage: 'https://example.org/plugins/'},
    serial: 1,
    generatedAt: '2026-12-20T10:00:00Z',
    expiresAt: '2027-06-18T10:00:00Z',
    revokedKeys: options.revokedKeys ?? [],
    plugins,
  }));
}

function writeRepository(
  root: string,
  index: Buffer,
  signature: string | Uint8Array = signUsignMessage(index, testSecret),
  archive?: ArchiveSpec,
): void {
  writeFileSync(join(root, 'index.json'), index);
  writeFileSync(join(root, 'index.json.sig'), signature);

  if (archive?.write !== false && archive !== undefined) {
    const archivePath = join(root, 'archives/sample-widget/1.2.3/sample-widget-1.2.3-any.zip');

    mkdirSync(resolve(archivePath, '..'), {recursive: true});
    writeFileSync(archivePath, archive.bytes);
  }
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);

        return;
      }

      resolveClose();
    });
  });
}

async function startRepositoryServer(
  root: string,
  override?: (path: string, response: ServerResponse) => boolean,
): Promise<string> {
  const server = createServer((request, response) => {
    const requestPath = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname).slice(1);

    if (override?.(requestPath, response) === true) {
      return;
    }

    const file = resolve(root, requestPath);

    if (!file.startsWith(`${root}/`) || !existsSync(file)) {
      response.writeHead(404);
      response.end();

      return;
    }

    response.writeHead(200);
    response.end(readFileSync(file));
  });

  servers.push(server);

  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const address = server.address();

  if (address === null || typeof address === 'string') {
    throw new Error('Expected the local test server to have a TCP address');
  }

  return `http://127.0.0.1:${address.port}/`;
}

function fragmentSource(base: string, key = parseUsignPublicKey(testPublic).payload.toString('base64')): string {
  return `${base}#ed25519:${encodeURIComponent(key)}`;
}

async function verifyUrlRepository(root: string): Promise<void> {
  const base = await startRepositoryServer(root);

  await expect(verifyRepository(fragmentSource(base))).resolves.toMatchObject({keyId: testKeyId, archiveCount: 0});
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await closeServer(server);
  }

  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe('repository verify', () => {
  test('verifies a signed local folder and its index', async () => {
    const root = tempDirectory();

    writeRepository(root, indexBytes());

    await expect(verifyRepository(root, join(FIXTURE_ROOT, 'test.pub'))).resolves.toMatchObject({
      repositoryName: 'Local test repository',
      keyId: testKeyId,
      pluginCount: 0,
      versionCount: 0,
      archiveCount: 0,
    });
  });

  test('verifies a URL using its ed25519 fragment key', async () => {
    const root = tempDirectory();

    writeRepository(root, indexBytes());

    await verifyUrlRepository(root);
  });

  test('reads the device line that keygen prints: an address ending with / and the unencoded key', async () => {
    const root = tempDirectory();
    const base = await startRepositoryServer(root);
    const key = parseUsignPublicKey(testPublic).payload.toString('base64');

    writeRepository(root, indexBytes());

    // `writeRepositoryKeyPair` builds its line as `<address>#ed25519:<key base64>`, with no percent-encoding.
    await expect(verifyRepository(`${base}#ed25519:${key}`)).resolves.toMatchObject({keyId: testKeyId});
  });

  test('does not interpret a public-key URL fragment as a local path', async () => {
    const root = tempDirectory();
    const index = indexBytes();
    const fragmentPath = join(root, 'key-file-path');

    writeRepository(root, index);
    writeFileSync(fragmentPath, testPublic);

    const base = await startRepositoryServer(root);

    await expect(verifyRepository(fragmentSource(base, fragmentPath))).rejects.toThrow('Invalid repository public key');
  });

  test('reports a missing explicit public-key file', async () => {
    const root = tempDirectory();

    await expect(verifyRepository(root, join(root, 'missing.pub'))).rejects.toThrow(
      'Repository public key file not found',
    );
  });

  test('refuses a bad signature and a revoked signing key', async () => {
    const root = tempDirectory();
    const index = indexBytes();
    const badSignature = readFileSync(join(FIXTURE_ROOT, 'bad-signature.sig'));

    writeRepository(root, index, badSignature);

    await expect(verifyRepository(root, testPublic)).rejects.toThrow('Repository signature is invalid');

    const revokedIndex = indexBytes({revokedKeys: [testKeyId]});

    writeRepository(root, revokedIndex);

    await expect(verifyRepository(root, testPublic)).rejects.toThrow('Repository signing key is revoked');
  });
});

describe('repository index JSON members', () => {
  test('refuses repeated members in a signed repository index', async () => {
    const root = tempDirectory();
    const indexText = indexBytes().toString('utf8');

    const index = Buffer.from(indexText.replace('"serial":1', '"serial":1,"serial":2'));

    writeRepository(root, index);

    await expect(verifyRepository(root, join(FIXTURE_ROOT, 'test.pub')))
      .rejects.toThrow('Repository index: "serial" is written twice');
  });
});

describe('repository signature ordering', () => {
  test.each([
    {name: 'changed revocation list', mutate: (bytes: Buffer) =>
      Buffer.from(JSON.stringify({
        ...JSON.parse(bytes.toString('utf8')) as Record<string, unknown>,
        revokedKeys: [testKeyId],
      }))},
    {name: 'broken JSON', mutate: () => Buffer.from('{broken json')},
    {name: 'unsupported format', mutate: (bytes: Buffer) =>
      Buffer.from(JSON.stringify({
        ...JSON.parse(bytes.toString('utf8')) as Record<string, unknown>,
        formatVersion: 2,
      }))},
  ])('checks the signature before trusting a $name', async ({mutate}) => {
    const root = tempDirectory();
    const signedIndex = indexBytes();

    writeRepository(root, mutate(signedIndex), signUsignMessage(signedIndex, testSecret));

    await expect(verifyRepository(root, testPublic)).rejects.toThrow('Repository signature is invalid');
  });
});

describe('repository archive verification', () => {
  test.each([
    {
      name: 'size',
      archive: {bytes: Buffer.from('archive bytes'), size: Buffer.byteLength('archive bytes') + 1},
      message: 'Archive size mismatch',
    },
    {
      name: 'hash',
      archive: {bytes: Buffer.from('bad bytes'), sha256: sha256(Buffer.from('sad bytes'))},
      message: 'Archive SHA-256 mismatch',
    },
    {
      name: 'missing',
      archive: {bytes: Buffer.from('archive bytes'), write: false},
      message: 'Archive sample-widget@1.2.3 (any) is missing',
    },
  ])('refuses an archive with a $name defect', async ({archive, message}) => {
    const root = tempDirectory();

    writeRepository(root, indexBytes({archive}), undefined, archive);

    await expect(verifyRepository(root, testPublic)).rejects.toThrow(message);
  });

  test('allows a missing archive for a yanked version and reports the missing count', async () => {
    const root = tempDirectory();
    const archive = {bytes: Buffer.from('archive bytes'), write: false, yanked: true};

    writeRepository(root, indexBytes({archive}), undefined, archive);

    await expect(verifyRepository(root, testPublic)).resolves.toMatchObject({
      archiveCount: 1,
      missingYankedArchiveCount: 1,
    });
  });

  test.each([
    {
      name: 'size',
      archive: {bytes: Buffer.from('archive bytes'), size: Buffer.byteLength('archive bytes') + 1, yanked: true},
      message: 'Archive size mismatch',
    },
    {
      name: 'hash',
      archive: {bytes: Buffer.from('bad bytes'), sha256: sha256(Buffer.from('sad bytes')), yanked: true},
      message: 'Archive SHA-256 mismatch',
    },
  ])('still checks a present yanked archive for a $name defect', async ({archive, message}) => {
    const root = tempDirectory();

    writeRepository(root, indexBytes({archive}), undefined, archive);

    await expect(verifyRepository(root, testPublic)).rejects.toThrow(message);
  });
});

describe('remote repository verification', () => {
  test('verifies a remote archive', async () => {
    const root = tempDirectory();
    const archive = {bytes: Buffer.from('remote archive bytes')};

    writeRepository(root, indexBytes({archive}), undefined, archive);

    const base = await startRepositoryServer(root);

    await expect(verifyRepository(fragmentSource(base))).resolves.toMatchObject({archiveCount: 1});
  });

  test('allows a missing remote archive for a yanked version and reports the missing count', async () => {
    const root = tempDirectory();
    const archive = {bytes: Buffer.from('remote archive bytes'), write: false, yanked: true};

    writeRepository(root, indexBytes({archive}), undefined, archive);

    const base = await startRepositoryServer(root);

    await expect(verifyRepository(fragmentSource(base))).resolves.toMatchObject({
      archiveCount: 1,
      missingYankedArchiveCount: 1,
    });
  });

  test.each([
    {
      name: 'size',
      archive: {bytes: Buffer.from('remote bytes'), size: Buffer.byteLength('remote bytes') + 1},
      message: 'Archive size mismatch',
    },
    {
      name: 'hash',
      archive: {bytes: Buffer.from('remote bad bytes'), sha256: sha256(Buffer.from('remote expected bytes'))},
      message: 'Archive SHA-256 mismatch',
    },
  ])('refuses a remote archive with a $name mismatch', async ({archive, message}) => {
    const root = tempDirectory();

    writeRepository(root, indexBytes({archive}), undefined, archive);

    const base = await startRepositoryServer(root);

    await expect(verifyRepository(fragmentSource(base))).rejects.toThrow(message);
  });

  test('refuses an oversized remote index and signature', async () => {
    const oversizedIndexRoot = tempDirectory();

    writeRepository(oversizedIndexRoot, Buffer.alloc(1024 * 1024 + 1));

    const indexBase = await startRepositoryServer(oversizedIndexRoot);

    await expect(verifyRepository(fragmentSource(indexBase))).rejects.toThrow('Repository index is too large');

    const oversizedSignatureRoot = tempDirectory();
    const index = indexBytes();

    writeRepository(oversizedSignatureRoot, index, Buffer.alloc(4 * 1024 + 1));

    const signatureBase = await startRepositoryServer(oversizedSignatureRoot);

    await expect(verifyRepository(fragmentSource(signatureBase))).rejects.toThrow('Repository signature is too large');
  });
});

describe('remote redirect policy', () => {
  test('refuses more than five remote redirects', async () => {
    const root = tempDirectory();
    let redirects = 0;
    const base = await startRepositoryServer(
      root,
      (path, response) => {
        if (path !== 'index.json' && !path.startsWith('hop-')) {
          return false;
        }

        redirects += 1;

        response.writeHead(302, {location: `/hop-${redirects}`});
        response.end();

        return true;
      },
    );

    await expect(verifyRepository(fragmentSource(base))).rejects.toThrow('Repository index redirect limit exceeded');
    expect(redirects).toBe(6);
  });

  test.each([
    {name: 'credential-bearing', location: (base: string) => `http://user:secret@${new URL(base).host}/index.json`},
    {name: 'non-HTTP', location: () => 'file:///etc/passwd'},
  ])('refuses a $name remote redirect', async ({location}) => {
    const root = tempDirectory();
    let redirectTarget = '';
    const base = await startRepositoryServer(
      root,
      (path, response) => {
        if (path !== 'index.json') {
          return false;
        }

        response.writeHead(302, {location: redirectTarget});
        response.end();

        return true;
      },
    );

    redirectTarget = location(base);

    await expect(verifyRepository(fragmentSource(base))).rejects.toThrow('Repository index redirect is not allowed');
  });

  test('rejects HTTPS downgrade redirects', () => {
    expect(isAllowedRepositoryRedirect(new URL('https://example.org/repo/'), new URL('http://example.org/repo/')))
      .toBe(false);
  });
});
