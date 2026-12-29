import {createHash} from 'node:crypto';
import {existsSync, readFileSync} from 'node:fs';
import {readFile, realpath, stat} from 'node:fs/promises';
import {isAbsolute, relative, resolve, sep} from 'node:path';

import {
  DuplicateJsonKeyError,
  type RepositoryIndex,
  parseJsonDocument,
  validateRepositoryIndex,
} from '@mndw/sdk-internal';

import {CliError} from '../errors.js';
import {UsignError, parseUsignPublicKey, verifyUsignSignature} from './usign.js';

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 4 * 1024;
const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface VerifyResult {
  readonly repositoryName: string;
  readonly keyId: string;
  readonly expiresAt: string;
  readonly pluginCount: number;
  readonly versionCount: number;
  readonly archiveCount: number;
  readonly missingYankedArchiveCount: number;
}

interface RepositoryLocation {
  readonly localRoot?: string;
  readonly remoteBase?: URL;
  readonly publicKey?: string;
}

interface ArchiveToCheck {
  readonly plugin: string;
  readonly version: string;
  readonly target: string;
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly yanked: boolean;
}

class MissingRepositoryFileError extends CliError {}

function cliError(error: unknown, fallback: string): CliError {
  if (error instanceof CliError) {
    return error;
  }

  return new CliError(fallback);
}

function isFileNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function extractFragmentKey(fragment: string): string | undefined {
  if (!fragment.startsWith('#')) {
    return undefined;
  }

  let value: string;

  try {
    value = decodeURIComponent(fragment.slice(1));
  } catch {
    throw new CliError('Repository key fragment is invalid');
  }

  if (!value.startsWith('ed25519:')) {
    throw new CliError('Repository URL fragment must use ed25519:<public-key>');
  }

  return value.slice('ed25519:'.length);
}

function repositoryLocation(source: string): RepositoryLocation {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)) {
    let url: URL;

    try {
      url = new URL(source);
    } catch {
      throw new CliError('Repository address is invalid');
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new CliError('Repository address must use http or https');
    }

    if (url.username !== '' || url.password !== '' || url.search !== '') {
      throw new CliError('Repository address must not contain credentials or a query');
    }

    const publicKey = extractFragmentKey(url.hash);

    url.hash = '';

    if (!url.pathname.endsWith('/')) {
      url.pathname += '/';
    }

    return {remoteBase: url, publicKey};
  }

  return {localRoot: resolve(source)};
}

function readPublicKeySource(source: string | undefined, fragmentKey: string | undefined): string {
  if (source !== undefined && fragmentKey !== undefined) {
    throw new CliError('Pass a public key either with --key or in the repository URL');
  }

  if (source === undefined && fragmentKey === undefined) {
    throw new CliError('Provide --key or include #ed25519:<public-key> in the repository URL');
  }

  if (source === undefined) {
    if (fragmentKey === undefined) {
      throw new CliError('Repository public key is missing');
    }

    return fragmentKey.startsWith('ed25519:') ? fragmentKey.slice('ed25519:'.length) : fragmentKey;
  }

  const value = source;

  if (value.startsWith('ed25519:')) {
    return value.slice('ed25519:'.length);
  }

  if (existsSync(value)) {
    try {
      return readFileSync(value, 'utf8');
    } catch {
      throw new CliError('Could not read repository public key file');
    }
  }

  if (isAbsolute(value) || value.startsWith('./') || value.startsWith('../') || value.endsWith('.pub')) {
    throw new CliError('Repository public key file not found');
  }

  return value;
}

function isWithin(root: string, candidate: string): boolean {
  const path = relative(root, candidate);

  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

async function readLocalFile(root: string, path: string, maxBytes: number, label: string): Promise<Buffer> {
  const target = resolve(root, ...path.split('/'));

  if (!isWithin(root, target)) {
    throw new CliError(`${label} path is outside the repository`);
  }

  let actualPath: string;

  try {
    actualPath = await realpath(target);
  } catch (error) {
    if (isFileNotFound(error)) {
      throw new MissingRepositoryFileError(`${label} is missing`);
    }

    throw cliError(error, `Could not read ${label}`);
  }

  if (!isWithin(root, actualPath)) {
    throw new CliError(`${label} path is outside the repository`);
  }

  try {
    const fileInfo = await stat(actualPath);

    if (!fileInfo.isFile()) {
      throw new CliError(`${label} is not a regular file`);
    }

    if (fileInfo.size > maxBytes) {
      throw new CliError(`${label} is too large`);
    }

    return await readFile(actualPath);
  } catch (error) {
    if (isFileNotFound(error)) {
      throw new MissingRepositoryFileError(`${label} is missing`);
    }

    throw cliError(error, `Could not read ${label}`);
  }
}

async function readRemoteResponse(response: Response, maxBytes: number, label: string): Promise<Buffer> {
  if (!response.ok) {
    if (response.status === 404) {
      throw new MissingRepositoryFileError(`${label} is unavailable (HTTP 404)`);
    }

    throw new CliError(`${label} is unavailable (HTTP ${response.status})`);
  }

  if (response.body === null) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;

  try {
    while (true) {
      const {done, value} = await reader.read();

      if (done) {
        break;
      }

      const chunk = Buffer.from(value);

      length += chunk.length;

      if (length > maxBytes) {
        await reader.cancel();
        throw new CliError(`${label} is too large`);
      }

      chunks.push(chunk);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw cliError(error, `Could not read ${label}`);
  }

  return Buffer.concat(chunks, length);
}

export function isAllowedRepositoryRedirect(from: URL, to: URL): boolean {
  return (to.protocol === 'https:' || to.protocol === 'http:')
    && !(from.protocol === 'https:' && to.protocol !== 'https:')
    && to.username === ''
    && to.password === '';
}

async function fetchFile(start: URL, maxBytes: number, label: string): Promise<Buffer> {
  let url = start;

  for (let redirects = 0; redirects <= 5; redirects += 1) {
    let response: Response;

    try {
      response = await fetch(
        url,
        {
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      );
    } catch {
      throw new CliError(`Could not fetch ${label}`);
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      return readRemoteResponse(response, maxBytes, label);
    }

    const location = response.headers.get('location');

    if (location === null || redirects === 5) {
      throw new CliError(`${label} redirect limit exceeded`);
    }

    let next: URL;

    try {
      next = new URL(location, url);
    } catch {
      throw new CliError(`${label} redirect address is invalid`);
    }

    if (!isAllowedRepositoryRedirect(url, next)) {
      throw new CliError(`${label} redirect is not allowed`);
    }

    await response.body?.cancel().catch(() => undefined);

    url = next;
  }

  throw new CliError(`${label} redirect limit exceeded`);
}

async function readRepositoryFile(
  location: RepositoryLocation,
  remoteURL: URL,
  relativePath: string,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  if (location.localRoot !== undefined) {
    let root: string;

    try {
      root = await realpath(location.localRoot);
    } catch {
      throw new CliError('Repository folder does not exist');
    }

    return readLocalFile(root, relativePath, maxBytes, label);
  }

  return fetchFile(new URL(relativePath, remoteURL), maxBytes, label);
}

function parseIndex(bytes: Buffer): RepositoryIndex {
  let value: unknown;

  try {
    value = parseJsonDocument(bytes.toString('utf8'), 'Repository index');
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) {
      throw new CliError(error.message);
    }

    throw new CliError('Repository index is not valid JSON');
  }

  const result = validateRepositoryIndex(value);

  if (result.status !== 'ok') {
    throw new CliError(
      result.status === 'unsupported-format'
        ? `Repository index format ${result.formatVersion} is not supported`
        : 'Repository index is invalid',
    );
  }

  return result.index;
}

function archiveList(index: RepositoryIndex): ArchiveToCheck[] {
  const archives: ArchiveToCheck[] = [];

  for (const plugin of index.plugins) {
    for (const version of plugin.versions) {
      for (const [target, archive] of Object.entries(version.archives)) {
        if (archive !== undefined) {
          archives.push({
            plugin: plugin.name,
            version: version.version,
            target,
            path: archive.path,
            size: archive.size,
            sha256: archive.sha256,
            yanked: version.yanked !== undefined,
          });
        }
      }
    }
  }

  return archives;
}

async function readArchive(
  location: RepositoryLocation,
  archiveBase: URL,
  archive: ArchiveToCheck,
): Promise<Buffer> {
  const label = `Archive ${archive.plugin}@${archive.version} (${archive.target})`;

  if (location.localRoot !== undefined && archiveBase.protocol === 'file:') {
    let root: string;

    try {
      root = await realpath(location.localRoot);
    } catch {
      throw new CliError('Repository folder does not exist');
    }

    return readLocalFile(root, archive.path, MAX_ARCHIVE_BYTES, label);
  }

  return fetchFile(new URL(archive.path, archiveBase), MAX_ARCHIVE_BYTES, label);
}

async function verifyArchives(
  location: RepositoryLocation,
  archiveBase: URL,
  archives: readonly ArchiveToCheck[],
): Promise<number> {
  let missingYankedArchiveCount = 0;

  for (const archive of archives) {
    let bytes: Buffer;

    try {
      bytes = await readArchive(location, archiveBase, archive);
    } catch (error) {
      if (archive.yanked && error instanceof MissingRepositoryFileError) {
        missingYankedArchiveCount += 1;

        continue;
      }

      throw error;
    }

    if (bytes.length !== archive.size) {
      throw new CliError(`Archive size mismatch for ${archive.plugin}@${archive.version} (${archive.target})`);
    }

    const digest = createHash('sha256')
      .update(bytes)
      .digest('hex');

    if (digest !== archive.sha256) {
      throw new CliError(`Archive SHA-256 mismatch for ${archive.plugin}@${archive.version} (${archive.target})`);
    }
  }

  return missingYankedArchiveCount;
}

export async function verifyRepository(source: string, keySource?: string): Promise<VerifyResult> {
  const location = repositoryLocation(source);
  const publicKeyText = readPublicKeySource(keySource, location.publicKey);

  try {
    parseUsignPublicKey(publicKeyText);
  } catch {
    throw new CliError('Invalid repository public key');
  }

  const remoteBase = location.remoteBase ?? new URL('file:///');
  const indexBytes = await readRepositoryFile(
    location,
    new URL('index.json', remoteBase),
    'index.json',
    MAX_INDEX_BYTES,
    'Repository index',
  );
  const signatureBytes = await readRepositoryFile(
    location,
    new URL('index.json.sig', remoteBase),
    'index.json.sig',
    MAX_SIGNATURE_BYTES,
    'Repository signature',
  );
  let keyId: string;

  try {
    keyId = verifyUsignSignature(indexBytes, signatureBytes, [publicKeyText]);
  } catch (error) {
    if (error instanceof UsignError) {
      throw new CliError(error.message);
    }

    throw new CliError('Could not verify repository signature');
  }

  const index = parseIndex(indexBytes);

  if (index.revokedKeys.includes(keyId)) {
    throw new CliError('Repository signing key is revoked');
  }

  const archiveBase = index.repository.archiveBase === undefined
    ? remoteBase
    : new URL(index.repository.archiveBase);
  const archives = archiveList(index);
  const missingYankedArchiveCount = await verifyArchives(location, archiveBase, archives);

  const versionCount = index.plugins.reduce((total, plugin) => total + plugin.versions.length, 0);

  return {
    repositoryName: index.repository.name,
    keyId,
    expiresAt: index.expiresAt,
    pluginCount: index.plugins.length,
    versionCount,
    archiveCount: archives.length,
    missingYankedArchiveCount,
  };
}
