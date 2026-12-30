import {createHash, randomUUID} from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {basename, dirname, extname, isAbsolute, relative, resolve, sep} from 'node:path';

import {
  DuplicateJsonKeyError,
  type RepositoryIndex,
  parseJsonDocument,
  validateManifest,
  validateRepositoryIndex,
} from '@mndw/sdk-internal';

import {CliError, errorMessage} from '../errors.js';
import {buildVersionEntryWithSources} from './entry.js';
import {type ArchiveFile, readArchiveFile} from './archive-read.js';
import {decryptRepositorySecretKey, readRepositoryKeyId} from './key-file.js';
import {
  type PrunedVersion,
  assertNewVersionsAreHigher,
  assertPublicationTransition,
  buildPublishChanges,
  compareRepositoryVersions,
  formatPublishChanges,
  pruneRepositoryVersions,
} from './publish-diff.js';
import {readSiteConfig} from './site-config.js';
import {UsignError, parseUsignPublicKey, parseUsignSecretKey, signUsignMessage, verifyUsignSignature} from './usign.js';
import {renderRepositoryPages} from './pages.js';

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_SIGNATURE_BYTES = 4 * 1024;
const EXPIRY_MS = 180 * 24 * 60 * 60 * 1000;
const SECRET_PUBLIC_KEY_MISMATCH = 'Repository public key does not match secret key file';
const UNKNOWN_PUBLISHED_INDEX_FIELD = 'Published repository index was written by a newer mndw; update the CLI';

type IndexPlugin = RepositoryIndex['plugins'][number];
type IndexVersion = IndexPlugin['versions'][number];

interface PublishedIndex {
  readonly index: RepositoryIndex;
  readonly keyId: string;
}

export interface PublishOptions {
  readonly site: string;
  readonly add?: readonly string[];
  readonly sourceCommit?: string;
  readonly previousPublicKey?: string;
  readonly revoke?: readonly string[];
  readonly refresh?: boolean;
  readonly yank?: YankInput;
}

export interface YankInput {
  readonly plugin: string;
  readonly version: string;
  readonly reason: string;
  readonly security: boolean;
}

export interface PublishDependencies {
  readonly publicKey: string;
  readonly confirm: (serial: number, changeText: string, firstPublication: boolean) => Promise<boolean>;
  readonly sign: (index: Uint8Array) => Promise<string>;
  readonly now?: () => Date;
  readonly rename?: (source: string, target: string) => void;
}

export interface PublishResult {
  readonly published: boolean;
  readonly firstPublication: boolean;
  readonly serial: number;
  readonly changeText: string;
  readonly pruned: readonly PrunedVersion[];
  readonly cleanupWarnings: readonly string[];
}

export interface PublishSigner {
  readonly publicKey: string;
  readonly sign: (index: Uint8Array) => Promise<string>;
}

interface AddedVersion {
  readonly plugin: string;
  readonly version: IndexVersion;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

interface PublicationFiles {
  readonly index: Buffer;
  readonly signature: Buffer;
  readonly archives: ReadonlyMap<string, Uint8Array>;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly removedArchives: readonly string[];
}

export function createPublishSigner(
  encryptedKeyText: string,
  publicKeyText: string,
  getPassphrase: () => Promise<string>,
): PublishSigner {
  let publicKey: ReturnType<typeof parseUsignPublicKey>;

  try {
    publicKey = parseUsignPublicKey(publicKeyText);
  } catch {
    throw new CliError('Invalid repository public key');
  }

  let keyFileId: string;

  try {
    keyFileId = readRepositoryKeyId(encryptedKeyText);
  } catch (error) {
    throw new CliError(errorMessage(error));
  }

  if (keyFileId !== publicKey.id) {
    throw new CliError(SECRET_PUBLIC_KEY_MISMATCH);
  }

  return {
    publicKey: publicKeyText,
    sign: async (index: Uint8Array): Promise<string> => {
      const passphrase = await getPassphrase();
      const secret = await decryptRepositorySecretKey(encryptedKeyText, passphrase);
      let parsedSecret: Buffer | undefined;

      try {
        parsedSecret = parseUsignSecretKey(secret);

        if (
          parsedSecret.subarray(32, 40).toString('hex') !== publicKey.id
          || !parsedSecret.subarray(72, 104).equals(publicKey.payload.subarray(10, 42))
        ) {
          throw new CliError(SECRET_PUBLIC_KEY_MISMATCH);
        }

        return signUsignMessage(index, secret);
      } finally {
        parsedSecret?.fill(0);
        secret.fill(0);
      }
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertKnownFields(value: unknown, fields: readonly string[], path: string): void {
  if (!isRecord(value)) {
    return;
  }

  const unknown = Object.keys(value).find((field) => !fields.includes(field));

  if (unknown !== undefined) {
    throw new CliError(`${UNKNOWN_PUBLISHED_INDEX_FIELD} (unknown field at ${path}.${unknown})`);
  }
}

function assertNoUnknownPublishedFields(value: unknown): void {
  assertKnownFields(
    value,
    ['formatVersion', 'repository', 'serial', 'generatedAt', 'expiresAt', 'revokedKeys', 'plugins'],
    '$',
  );

  if (!isRecord(value)) {
    return;
  }

  assertKnownFields(value.repository, ['name', 'homepage', 'archiveBase'], '$.repository');

  if (!Array.isArray(value.plugins)) {
    return;
  }

  value.plugins.forEach((plugin, pluginIndex) => {
    const pluginPath = `$.plugins.${pluginIndex}`;

    assertKnownFields(plugin, ['name', 'author', 'source', 'license', 'versions'], pluginPath);

    if (!isRecord(plugin)) {
      return;
    }

    assertKnownFields(plugin.author, ['id', 'name'], `${pluginPath}.author`);

    if (!Array.isArray(plugin.versions)) {
      return;
    }

    plugin.versions.forEach((version, versionIndex) => {
      const versionPath = `${pluginPath}.versions.${versionIndex}`;

      assertKnownFields(
        version,
        ['version', 'mndw', 'publishedAt', 'sourceCommit', 'manifest', 'texts', 'archives', 'yanked'],
        versionPath,
      );

      if (!isRecord(version)) {
        return;
      }

      assertKnownFields(version.texts, ['en', 'ru'], `${versionPath}.texts`);

      if (isRecord(version.texts)) {
        assertKnownFields(version.texts.en, ['label', 'description'], `${versionPath}.texts.en`);
        assertKnownFields(version.texts.ru, ['label', 'description'], `${versionPath}.texts.ru`);
      }

      assertKnownFields(version.archives, ['aarch64', 'mips', 'mipsel', 'any'], `${versionPath}.archives`);

      if (isRecord(version.archives)) {
        for (const target of ['aarch64', 'mips', 'mipsel', 'any']) {
          assertKnownFields(version.archives[target], ['path', 'size', 'sha256'], `${versionPath}.archives.${target}`);
        }
      }

      assertKnownFields(version.yanked, ['reason', 'security'], `${versionPath}.yanked`);
    });
  });
}

function parseIndex(bytes: Uint8Array, subject: string, rejectUnknownFields = false): RepositoryIndex {
  let value: unknown;

  try {
    value = parseJsonDocument(Buffer.from(bytes).toString('utf8'), subject);
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) {
      throw new CliError(error.message);
    }

    throw new CliError(`${subject} is not valid JSON`);
  }

  if (rejectUnknownFields) {
    assertNoUnknownPublishedFields(value);
  }

  const result = validateRepositoryIndex(value);

  if (result.status === 'unsupported-format') {
    throw new CliError(`${subject} uses unsupported format version ${result.formatVersion}`);
  }

  if (result.status === 'invalid') {
    const first = result.issues[0];

    throw new CliError(
      first === undefined
        ? `${subject} is invalid`
        : `${subject} is invalid at ${first.path || '$'}: ${first.message}`,
    );
  }

  return result.index;
}

function signatureKeyId(signatureBytes: Uint8Array): string | undefined {
  const encodedPayload = Buffer.from(signatureBytes)
    .toString('utf8')
    .trim()
    .split(/\s+/)
    .at(-1);

  if (encodedPayload === undefined) {
    return undefined;
  }

  const payload = Buffer.from(encodedPayload, 'base64');

  if (payload.length < 10 || payload.subarray(0, 2).toString('ascii') !== 'Ed') {
    return undefined;
  }

  return payload.subarray(2, 10).toString('hex');
}

function readPublishedIndex(
  siteRoot: string,
  publicKey: string,
  previousPublicKeyWasProvided: boolean,
): PublishedIndex | undefined {
  const indexPath = resolve(siteRoot, 'index.json');
  const signaturePath = resolve(siteRoot, 'index.json.sig');
  const hasIndex = existsSync(indexPath);
  const hasSignature = existsSync(signaturePath);

  if (!hasIndex && !hasSignature) {
    return undefined;
  }

  if (!hasIndex || !hasSignature) {
    throw new CliError('The site folder has an incomplete published index and signature');
  }

  let indexBytes: Buffer;
  let signatureBytes: Buffer;

  try {
    const indexInfo = statSync(indexPath);
    const signatureInfo = statSync(signaturePath);

    if (!indexInfo.isFile() || indexInfo.size > MAX_INDEX_BYTES) {
      throw new CliError('Published repository index is not a regular file or is too large');
    }

    if (!signatureInfo.isFile() || signatureInfo.size > MAX_SIGNATURE_BYTES) {
      throw new CliError('Published repository signature is not a regular file or is too large');
    }

    indexBytes = readFileSync(indexPath);
    signatureBytes = readFileSync(signaturePath);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError('Could not read the published repository index and signature');
  }

  const index = parseIndex(indexBytes, 'Published repository index', true);

  try {
    const keyId = verifyUsignSignature(indexBytes, signatureBytes, [publicKey]);

    if (index.revokedKeys.includes(keyId)) {
      throw new CliError('Published repository index uses a revoked signing key');
    }

    return {index, keyId};
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    if (error instanceof UsignError && error.reason === 'unknown-key-id') {
      const keyId = signatureKeyId(signatureBytes);

      if (keyId !== undefined) {
        throw new CliError(
          previousPublicKeyWasProvided
            ? `Published index is signed by key ${keyId}, which does not match --previous-public-key`
            : `Published index is signed by key ${keyId}; pass --previous-public-key`,
        );
      }
    }

    throw new CliError(errorMessage(error));
  }
}

function discoverArchives(inputs: readonly string[]): string[] {
  const paths: string[] = [];

  const visit = (path: string, direct: boolean): void => {
    let info;

    try {
      info = lstatSync(path);
    } catch {
      throw new CliError(`Archive input does not exist: ${path}`);
    }

    if (info.isSymbolicLink()) {
      throw new CliError(`Archive input must not be a symbolic link: ${path}`);
    }

    if (info.isDirectory()) {
      const entries = readdirSync(path, {withFileTypes: true})
        .sort((left, right) => left.name === right.name ? 0 : left.name < right.name ? -1 : 1);

      for (const entry of entries) {
        if (entry.isSymbolicLink()) {
          throw new CliError(`Archive input folder contains a symbolic link: ${resolve(path, entry.name)}`);
        }

        visit(resolve(path, entry.name), false);
      }

      return;
    }

    if (!info.isFile()) {
      throw new CliError(`Archive input is not a regular file: ${path}`);
    }

    if (extname(path).toLowerCase() === '.zip') {
      paths.push(resolve(path));
    } else if (direct) {
      throw new CliError(`Archive input must be a .zip file or folder: ${path}`);
    }
  };

  for (const input of inputs) {
    visit(resolve(input), true);
  }

  const unique = [...new Set(paths)].sort();

  if (unique.length === 0) {
    throw new CliError('No .zip archives were found in --add inputs');
  }

  return unique;
}

function manifestIdentity(archive: ArchiveFile): {readonly name: string; readonly version: string} {
  const bytes = archive.entries.get('manifest.json');

  if (bytes === undefined) {
    throw new CliError(`Archive ${archive.label} is missing manifest.json`);
  }

  let value: unknown;

  try {
    value = parseJsonDocument(Buffer.from(bytes).toString('utf8'), `Archive ${archive.label}: manifest.json`);
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) {
      throw new CliError(error.message);
    }

    throw new CliError(`Archive ${archive.label} has invalid manifest.json`);
  }

  try {
    const manifest = validateManifest(value);

    return {name: manifest.name, version: manifest.version};
  } catch (error) {
    throw new CliError(`Archive ${archive.label} has invalid manifest.json: ${errorMessage(error)}`);
  }
}

function collectAddedVersions(paths: readonly string[], sourceCommit: string, publishedAt: string): AddedVersion[] {
  const groups = new Map<string, {readonly name: string; readonly version: string; readonly files: ArchiveFile[]}>();

  for (const path of paths) {
    const archive = readArchiveFile(path);
    const identity = manifestIdentity(archive);
    const key = `${identity.name}\0${identity.version}`;
    const group = groups.get(key) ?? {name: identity.name, version: identity.version, files: []};

    group.files.push(archive);
    groups.set(key, group);
  }

  return [...groups.values()].map((group) => {
    const result = buildVersionEntryWithSources(group.files);
    const files = new Map<string, Uint8Array>();

    for (const [target, record] of Object.entries(result.entry.archives)) {
      if (record === undefined) {
        continue;
      }

      const source = result.sources[target as keyof typeof result.sources];

      if (source === undefined) {
        throw new CliError(`Archive source is missing for ${group.name}@${group.version} (${target})`);
      }

      files.set(record.path, source.bytes);
    }

    return {
      plugin: group.name,
      version: {...result.entry, sourceCommit, publishedAt},
      files,
    };
  });
}

function timestamp(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    throw new CliError('Publish clock returned an invalid date');
  }

  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function repositoryFromConfig(
  previous: RepositoryIndex | undefined,
  name: string,
  homepage: string,
): RepositoryIndex['repository'] {
  return {
    name,
    homepage,
    ...(previous?.repository.archiveBase === undefined ? {} : {archiveBase: previous.repository.archiveBase}),
  };
}

export function validateNextIndex(index: unknown): RepositoryIndex {
  const result = validateRepositoryIndex(index);

  if (result.status !== 'ok') {
    if (result.status === 'invalid') {
      const first = result.issues[0];

      throw new CliError(
        first === undefined
          ? 'Generated repository index did not pass schema validation'
          : `Generated repository index did not pass schema validation at ${first.path || '$'}: ${first.message}`,
      );
    }

    throw new CliError(`Generated repository index uses unsupported format version ${result.formatVersion}`);
  }

  return result.index;
}

function requestedAdditions(
  previous: RepositoryIndex | undefined,
  options: PublishOptions,
  now: Date,
): AddedVersion[] {
  const addInputs = options.add ?? [];

  if (addInputs.length === 0) {
    return [];
  }

  if (options.sourceCommit === undefined || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(options.sourceCommit)) {
    throw new CliError('--source-commit is required with --add and must be a lowercase 40- or 64-digit SHA');
  }

  const added = collectAddedVersions(discoverArchives(addInputs), options.sourceCommit, timestamp(now));

  assertNewVersionsAreHigher(previous, added);

  return added;
}

function mergeAddedVersions(
  previous: RepositoryIndex | undefined,
  additions: readonly AddedVersion[],
  config: ReturnType<typeof readSiteConfig>,
): {readonly plugins: Map<string, IndexPlugin>; readonly files: Map<string, Uint8Array>} {
  const plugins = new Map<string, IndexPlugin>();

  for (const plugin of previous?.plugins ?? []) {
    const metadata = config.plugins[plugin.name];

    plugins.set(
      plugin.name,
      metadata === undefined
        ? plugin
        : {...plugin, author: metadata.author, source: metadata.source, license: metadata.license},
    );
  }

  const files = new Map<string, Uint8Array>();

  for (const addition of additions) {
    const metadata = config.plugins[addition.plugin];

    if (metadata === undefined) {
      throw new CliError(`mndw-repo.json has no author, source, and license for ${addition.plugin}`);
    }

    const plugin = plugins.get(addition.plugin) ?? {
      name: addition.plugin,
      author: metadata.author,
      source: metadata.source,
      license: metadata.license,
      versions: [],
    };

    plugins.set(addition.plugin, {...plugin, versions: [...plugin.versions, addition.version]});

    for (const [path, bytes] of addition.files) {
      if (files.has(path)) {
        throw new CliError(`Two archives map to the same repository path: ${path}`);
      }

      files.set(path, bytes);
    }
  }

  return {plugins, files};
}

function removePrunedArchives(
  previous: RepositoryIndex | undefined,
  next: RepositoryIndex,
  files: Map<string, Uint8Array>,
): void {
  for (const oldPlugin of previous?.plugins ?? []) {
    const currentPlugin = next.plugins.find((plugin) => plugin.name === oldPlugin.name);

    for (const oldVersion of oldPlugin.versions) {
      if (currentPlugin?.versions.some((version) => version.version === oldVersion.version) !== true) {
        for (const archive of Object.values(oldVersion.archives)) {
          if (archive !== undefined) {
            files.delete(archive.path);
          }
        }
      }
    }
  }
}

function mergedRevokedKeys(
  previous: RepositoryIndex | undefined,
  requested: readonly string[],
  signingKeyId: string,
): string[] {
  if (previous?.revokedKeys.includes(signingKeyId) === true) {
    throw new CliError(`The published index already revokes signing key ${signingKeyId}`);
  }

  const revokedKeys = new Set(previous?.revokedKeys ?? []);

  for (const keyId of requested) {
    if (!/^[a-f0-9]{16}$/.test(keyId)) {
      throw new CliError(`Invalid revoked key id: ${keyId}`);
    }

    revokedKeys.add(keyId);
  }

  if (requested.includes(signingKeyId)) {
    throw new CliError('Cannot revoke the signing key');
  }

  return [...revokedKeys].sort();
}

function applyYank(plugins: Map<string, IndexPlugin>, yank: YankInput | undefined): void {
  if (yank === undefined) {
    return;
  }

  const reasonLength = [...yank.reason].length;

  if (reasonLength < 1 || reasonLength > 500) {
    throw new CliError('Yank reason must contain 1 to 500 characters');
  }

  if (/[\r\n\u2028\u2029]/u.test(yank.reason)) {
    throw new CliError('Yank reason must be one line');
  }

  const plugin = plugins.get(yank.plugin);
  const version = plugin?.versions.find((item) => item.version === yank.version);

  if (plugin === undefined || version === undefined) {
    throw new CliError(`Cannot yank unknown version ${yank.plugin}@${yank.version}`);
  }

  if (version.yanked !== undefined) {
    throw new CliError(`Version ${yank.plugin}@${yank.version} is already yanked`);
  }

  plugins.set(
    yank.plugin,
    {
      ...plugin,
      versions: plugin.versions.map((item) =>
        item.version === yank.version
          ? {...item, yanked: {reason: yank.reason, security: yank.security}}
          : item
      ),
    },
  );
}

function assertPublicationMode(previous: RepositoryIndex | undefined, options: PublishOptions): void {
  const refresh = options.refresh === true;
  const addInputs = options.add ?? [];
  const hasYank = options.yank !== undefined;

  if (refresh && addInputs.length > 0) {
    throw new CliError('--refresh cannot be combined with --add');
  }

  if (hasYank && (refresh || addInputs.length > 0 || (options.revoke?.length ?? 0) > 0)) {
    throw new CliError('A yank cannot be combined with --add, --refresh, or --revoke');
  }

  if (!refresh && addInputs.length === 0 && !hasYank) {
    throw new CliError('Provide --add, --refresh, or a yank');
  }

  if (refresh && previous === undefined) {
    throw new CliError('--refresh requires an existing published index');
  }
}

function buildPublication(
  previous: RepositoryIndex | undefined,
  options: PublishOptions,
  now: Date,
  siteRoot: string,
  signingKeyId: string,
): {
  readonly index: RepositoryIndex;
  readonly pruned: readonly PrunedVersion[];
  readonly files: Map<string, Uint8Array>;
} {
  const config = readSiteConfig(siteRoot);
  const hasYank = options.yank !== undefined;

  const added = requestedAdditions(previous, options, now);
  const merged = mergeAddedVersions(previous, added, config);

  applyYank(merged.plugins, options.yank);

  const revokedKeys = mergedRevokedKeys(previous, options.revoke ?? [], signingKeyId);

  const generatedAt = timestamp(now);
  const generated = validateNextIndex({
    formatVersion: 1,
    repository: repositoryFromConfig(previous, config.name, config.homepage),
    serial: (previous?.serial ?? 0) + 1,
    generatedAt,
    expiresAt: timestamp(new Date(now.getTime() + EXPIRY_MS)),
    revokedKeys,
    plugins: [...merged.plugins.values()].sort((left, right) =>
      left.name === right.name ? 0 : left.name < right.name ? -1 : 1
    ),
  });
  const prunedResult = hasYank
    ? {index: generated, pruned: []}
    : pruneRepositoryVersions(generated, config.keepPerLevel);

  for (const pruned of prunedResult.pruned) {
    const addition = added.find((item) => item.plugin === pruned.plugin && item.version.version === pruned.version);

    if (addition === undefined) {
      continue;
    }

    const newerAddition = added
      .filter((item) => {
        return item.plugin === pruned.plugin
          && item.version.mndw === addition.version.mndw
          && compareRepositoryVersions(item.version.version, pruned.version) > 0;
      })
      .sort((left, right) => compareRepositoryVersions(right.version.version, left.version.version))[0];

    if (newerAddition !== undefined) {
      throw new CliError(
        `${pruned.plugin} ${pruned.version} would be pruned immediately: keepPerLevel is ${config.keepPerLevel} `
          + `and newer version ${newerAddition.version.version} is added in the same run`,
      );
    }
  }

  assertPublicationTransition(previous, prunedResult.index, prunedResult.pruned);
  removePrunedArchives(previous, prunedResult.index, merged.files);

  return {index: prunedResult.index, pruned: prunedResult.pruned, files: merged.files};
}

function safeTarget(root: string, path: string): string {
  if (
    !/^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/.test(path)
    || path.split('/').some((part) => part === '.' || part === '..')
  ) {
    throw new CliError('Generated repository path is invalid');
  }

  const target = resolve(root, ...path.split('/'));
  const pathFromRoot = relative(root, target);

  if (pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new CliError('Generated repository path is outside the site folder');
  }

  return target;
}

function ensureSafeParent(root: string, target: string): void {
  const parentParts = relative(root, dirname(target)).split(sep)
    .filter((part) => part !== '');
  let current = root;

  for (const part of parentParts) {
    current = resolve(current, part);

    try {
      const info = lstatSync(current);

      if (!info.isDirectory() || info.isSymbolicLink()) {
        throw new CliError('A repository output folder is not a regular directory');
      }
    } catch (error) {
      if (error instanceof CliError) {
        throw error;
      }

      mkdirSync(current);
    }
  }
}

function writeAtomic(
  root: string,
  path: string,
  data: Uint8Array,
  rename: (source: string, target: string) => void,
): void {
  const target = safeTarget(root, path);

  ensureSafeParent(root, target);

  const temporary = resolve(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);

  try {
    writeFileSync(temporary, data, {flag: 'wx', mode: 0o644});
    rename(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temp file may already have been renamed.
    }

    throw new CliError(`Could not write repository file ${path}: ${errorMessage(error)}`);
  }
}

function restorePair(
  root: string,
  previousIndex: Buffer | undefined,
  previousSignature: Buffer | undefined,
  rename: (source: string, target: string) => void,
): void {
  for (
    const [path, bytes] of [
      ['index.json.sig', previousSignature],
      ['index.json', previousIndex],
    ] as const
  ) {
    const target = safeTarget(root, path);

    if (bytes === undefined) {
      try {
        rmSync(target, {force: true});
      } catch {
        throw new CliError('Could not restore the previous repository index and signature');
      }
    } else {
      writeAtomic(root, path, bytes, rename);
    }
  }
}

function restoreWrittenFiles(
  root: string,
  originals: ReadonlyMap<string, Buffer | undefined>,
  paths: readonly string[],
  rename: (source: string, target: string) => void,
): string[] {
  const failures: string[] = [];

  for (const path of [...paths].reverse()) {
    try {
      const previous = originals.get(path);

      if (previous === undefined) {
        rmSync(safeTarget(root, path), {force: true});
      } else {
        writeAtomic(root, path, previous, rename);
      }
    } catch {
      failures.push(path);
    }
  }

  return failures;
}

function readFileIfPresent(root: string, path: string): Buffer | undefined {
  const target = safeTarget(root, path);

  return existsSync(target) ? readFileSync(target) : undefined;
}

function commitPublication(
  root: string,
  publication: PublicationFiles,
  rename: (source: string, target: string) => void,
  verify: () => void,
): string[] {
  const oldIndex = readFileIfPresent(root, 'index.json');
  const oldSignature = readFileIfPresent(root, 'index.json.sig');
  const originals = new Map<string, Buffer | undefined>();
  const writtenArchives: string[] = [];
  const writtenFiles: string[] = [];
  let pairTouched = false;

  const writeTracked = (path: string, bytes: Uint8Array, written: string[]): void => {
    if (!originals.has(path)) {
      originals.set(path, readFileIfPresent(root, path));
    }

    writeAtomic(root, path, bytes, rename);
    written.push(path);
  };

  try {
    for (const [path, bytes] of publication.archives) {
      writeTracked(path, bytes, writtenArchives);
    }

    verify();

    for (const [path, bytes] of publication.files) {
      writeTracked(path, bytes, writtenFiles);
    }

    writeAtomic(root, 'index.json.sig', publication.signature, rename);

    pairTouched = true;

    writeAtomic(root, 'index.json', publication.index, rename);

    pairTouched = true;
  } catch (error) {
    if (pairTouched) {
      try {
        restorePair(root, oldIndex, oldSignature, rename);
      } catch {
        throw new CliError('Could not restore the previous repository index and signature after a write failure');
      }
    }

    const fileRestoreFailures = restoreWrittenFiles(root, originals, writtenFiles, rename);
    const archiveRestoreFailures = restoreWrittenFiles(root, originals, writtenArchives, rename);
    const pairState = oldIndex !== undefined && oldSignature !== undefined
      ? 'old index and signature kept'
      : 'no index/signature pair was published';
    const cleanupFailure = [...fileRestoreFailures, ...archiveRestoreFailures];
    const cleanupMessage = cleanupFailure.length === 0
      ? ''
      : `; could not clean up ${cleanupFailure.join(', ')}`;

    throw new CliError(`${errorMessage(error)}; ${pairState}${cleanupMessage}`);
  }

  const cleanupWarnings: string[] = [];

  for (const path of publication.removedArchives) {
    const target = safeTarget(root, path);

    try {
      rmSync(target, {force: true});
    } catch {
      cleanupWarnings.push(`Could not remove retired archive ${path}`);
    }
  }

  return cleanupWarnings;
}

function verifyGeneratedSignature(
  indexBytes: Uint8Array,
  signatureBytes: Uint8Array,
  publicKey: string,
): RepositoryIndex {
  const index = parseIndex(indexBytes, 'Generated repository index');

  try {
    const keyId = verifyUsignSignature(indexBytes, signatureBytes, [publicKey]);

    if (index.revokedKeys.includes(keyId)) {
      throw new CliError('Generated repository index uses a revoked signing key');
    }
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError('Could not verify generated repository signature');
  }

  return index;
}

function verifyNewArchives(
  root: string,
  index: RepositoryIndex,
  newArchives: ReadonlyMap<string, Uint8Array>,
): void {
  for (const path of newArchives.keys()) {
    const target = safeTarget(root, path);
    let bytes: Buffer;

    try {
      bytes = readFileSync(target);
    } catch {
      throw new CliError(`New archive is missing from the site folder: ${path}`);
    }

    const records = index.plugins.flatMap((plugin) =>
      plugin.versions.flatMap((version) => {
        return Object.values(version.archives)
          .filter((archive) => archive?.path === path)
          .map((archive) => archive);
      })
    );
    const record = records[0];

    if (record?.size !== bytes.length) {
      throw new CliError(`New archive size mismatch: ${path}`);
    }

    const digest = createHash('sha256')
      .update(bytes)
      .digest('hex');

    if (digest !== record.sha256) {
      throw new CliError(`New archive SHA-256 mismatch: ${path}`);
    }
  }
}

function preparePublishInputs(options: PublishOptions, dependencies: PublishDependencies): {
  readonly publicKey: string;
  readonly publicKeyId: string;
  readonly verificationPublicKey: string;
  readonly siteRoot: string;
} {
  let publicKey: ReturnType<typeof parseUsignPublicKey>;

  try {
    publicKey = parseUsignPublicKey(dependencies.publicKey);
  } catch {
    throw new CliError('Invalid repository public key');
  }

  let verificationPublicKey = dependencies.publicKey;

  if (options.previousPublicKey !== undefined) {
    let previousPublicKey: ReturnType<typeof parseUsignPublicKey>;

    try {
      previousPublicKey = parseUsignPublicKey(options.previousPublicKey);
    } catch {
      throw new CliError('Invalid previous repository public key');
    }

    if (previousPublicKey.payload.equals(publicKey.payload)) {
      throw new CliError('--previous-public-key must differ from --public-key');
    }

    verificationPublicKey = options.previousPublicKey;
  }

  try {
    return {
      publicKey: dependencies.publicKey,
      publicKeyId: publicKey.id,
      verificationPublicKey,
      siteRoot: realpathSync(options.site),
    };
  } catch {
    throw new CliError('Site folder does not exist');
  }
}

function archivePaths(index: RepositoryIndex | undefined): Set<string> {
  return new Set((index?.plugins ?? []).flatMap((plugin) => {
    return plugin.versions.flatMap((version) =>
      Object.values(version.archives)
        .filter((archive) => archive !== undefined)
        .map((archive) => archive.path)
    );
  }));
}

function assertPublishedArchivesPresent(
  siteRoot: string,
  index: RepositoryIndex | undefined,
  skipForYank: boolean,
): void {
  if (skipForYank) {
    return;
  }

  for (const plugin of index?.plugins ?? []) {
    for (const version of plugin.versions) {
      if (version.yanked !== undefined) {
        continue;
      }

      for (const [target, archive] of Object.entries(version.archives)) {
        if (archive === undefined) {
          continue;
        }

        let fileInfo: ReturnType<typeof statSync>;

        try {
          fileInfo = statSync(safeTarget(siteRoot, archive.path));
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
            throw new CliError(`Archive ${plugin.name}@${version.version} (${target}) is missing`);
          }

          throw new CliError(`Could not read archive ${plugin.name}@${version.version} (${target})`);
        }

        if (!fileInfo.isFile()) {
          throw new CliError(`Archive ${plugin.name}@${version.version} (${target}) is not a regular file`);
        }
      }
    }
  }
}

function yankedArchivePaths(index: RepositoryIndex): Set<string> {
  return new Set(index.plugins.flatMap((plugin) => {
    return plugin.versions.flatMap((version) => {
      if (version.yanked === undefined) {
        return [];
      }

      return Object.values(version.archives)
        .filter((archive) => archive !== undefined)
        .map((archive) => archive.path);
    });
  }));
}

function removedArchivePaths(
  previous: RepositoryIndex | undefined,
  next: RepositoryIndex,
  removeYanked: boolean,
): string[] {
  const oldArchivePaths = archivePaths(previous);
  const nextArchivePaths = archivePaths(next);
  const yankedPathsToRemove = removeYanked ? yankedArchivePaths(next) : new Set<string>();

  return [...oldArchivePaths].filter((path) => {
    return !nextArchivePaths.has(path) || yankedPathsToRemove.has(path);
  });
}

function publicationFiles(index: RepositoryIndex): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();

  for (const [path, content] of Object.entries(renderRepositoryPages(index))) {
    files.set(path, Buffer.from(content));
  }

  return files;
}

function publicationChangeText(
  previous: PublishedIndex | undefined,
  next: RepositoryIndex,
  signingKeyId: string,
): string {
  return formatPublishChanges(
    buildPublishChanges(
      previous?.index,
      next,
      {
        ...(previous === undefined ? {} : {previousKeyId: previous.keyId}),
        nextKeyId: signingKeyId,
      },
    ),
  );
}

function serializePublicationIndex(index: RepositoryIndex): Buffer {
  const indexBytes = Buffer.from(`${JSON.stringify(index, null, 2)}\n`);

  if (indexBytes.length > MAX_INDEX_BYTES) {
    throw new CliError('Generated repository index is too large');
  }

  parseIndex(indexBytes, 'Generated repository index');

  return indexBytes;
}

function readPreviousPublication(
  options: PublishOptions,
  siteRoot: string,
  verificationPublicKey: string,
): PublishedIndex | undefined {
  const previous = readPublishedIndex(siteRoot, verificationPublicKey, options.previousPublicKey !== undefined);

  if (previous === undefined && options.previousPublicKey !== undefined) {
    throw new CliError('--previous-public-key needs a published index in the site folder');
  }

  return previous;
}

export async function publishRepository(
  options: PublishOptions,
  dependencies: PublishDependencies,
): Promise<PublishResult> {
  const {publicKey, publicKeyId, verificationPublicKey, siteRoot} = preparePublishInputs(options, dependencies);

  const previousPublication = readPreviousPublication(options, siteRoot, verificationPublicKey);

  const previous = previousPublication?.index;

  assertPublicationMode(previous, options);

  assertPublishedArchivesPresent(siteRoot, previous, options.yank !== undefined);

  const now = (dependencies.now ?? (() => new Date()))();
  const built = buildPublication(previous, options, now, siteRoot, publicKeyId);
  const indexBytes = serializePublicationIndex(built.index);

  const changeText = publicationChangeText(previousPublication, built.index, publicKeyId);

  const confirmed = await dependencies.confirm(
    built.index.serial,
    changeText,
    previous === undefined,
  );

  if (!confirmed) {
    return {
      published: false,
      firstPublication: previous === undefined,
      serial: built.index.serial,
      changeText,
      pruned: built.pruned,
      cleanupWarnings: [],
    };
  }

  const signatureText = await dependencies.sign(indexBytes);
  const signatureBytes = Buffer.from(signatureText);

  if (signatureBytes.length > MAX_SIGNATURE_BYTES) {
    throw new CliError('Generated repository signature is too large');
  }

  const verifiedIndex = verifyGeneratedSignature(indexBytes, signatureBytes, publicKey);

  const removedArchives = removedArchivePaths(previous, built.index, options.yank === undefined);

  const rename = dependencies.rename ?? renameSync;
  const publication: PublicationFiles = {
    index: indexBytes,
    signature: signatureBytes,
    archives: built.files,
    files: publicationFiles(built.index),
    removedArchives,
  };

  const cleanupWarnings = commitPublication(
    siteRoot,
    publication,
    rename,
    () => {
      verifyNewArchives(siteRoot, verifiedIndex, built.files);
    },
  );

  return {
    published: true,
    firstPublication: previous === undefined,
    serial: built.index.serial,
    changeText,
    pruned: built.pruned,
    cleanupWarnings,
  };
}
