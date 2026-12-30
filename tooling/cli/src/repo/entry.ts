import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

import {
  DuplicateJsonKeyError,
  ManifestValidationError,
  type PluginManifestOutput,
  type RepositoryIndex,
  compatibilityLevelOf,
  parseJsonDocument,
  validateManifest,
} from '@mndw/sdk-internal';
import {checkSvgIcon} from '@mndw/sdk-internal/svg-icon-check';

import {CliError, errorMessage} from '../errors.js';
import {PRODUCT_TARGETS, type ProductTarget} from '../go-target.js';
import {type FlatCatalog, flattenCatalog} from '../i18n-validator.js';
import {iconRefusalSentence, levelHasIcon} from '../plugin-icon.js';
import {parseLock} from '../lock.js';
import {type PackedPluginArtifact, parsePackedPluginArtifact} from '../packed-plugin-artifact.js';
import {backendCommandPaths} from '../zip.js';
import {type ArchiveFile, readArchiveFile} from './archive-read.js';
import {elfTarget, isElfMagic} from './elf.js';

export type RepositoryVersion = RepositoryIndex['plugins'][number]['versions'][number];
export type RepositoryVersionEntry = Omit<RepositoryVersion, 'publishedAt' | 'sourceCommit' | 'yanked'>;
export type RepositoryArchiveTarget = keyof RepositoryVersionEntry['archives'];
export type RepositoryArchiveRecord = NonNullable<RepositoryVersionEntry['archives'][RepositoryArchiveTarget]>;
export type RepositoryText = RepositoryVersionEntry['texts']['en'];

export interface VersionEntryWithSources {
  readonly entry: RepositoryVersionEntry;
  readonly sources: Partial<Record<RepositoryArchiveTarget, ArchiveFile>>;
}

interface InspectedArchive {
  readonly archive: ArchiveFile;
  readonly manifest: PluginManifestOutput;
  readonly rawManifest: Record<string, unknown>;
  readonly mndw: string;
  readonly texts: RepositoryVersionEntry['texts'];
  readonly target: RepositoryArchiveTarget;
  readonly sha256: string;
}

const MACHO_MAGICS: readonly (readonly number[])[] = [
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data)
    .digest('hex');
}

function parseJsonBytes(bytes: Uint8Array, source: string, subject: string): unknown {
  try {
    return parseJsonDocument(Buffer.from(bytes).toString('utf8'), `${source}: ${subject}`);
  } catch (error) {
    if (error instanceof DuplicateJsonKeyError) {
      throw new CliError(error.message);
    }

    throw new CliError(`${source}: ${subject} is not valid JSON: ${errorMessage(error)}`);
  }
}

function readJsonEntry(archive: ArchiveFile, name: string): unknown {
  const bytes = archive.entries.get(name);

  if (bytes === undefined) {
    throw new CliError(`Archive ${archive.label} is missing ${name}`);
  }

  return parseJsonBytes(bytes, `Archive ${archive.label}`, name);
}

function readManifest(archive: ArchiveFile): {raw: Record<string, unknown>; manifest: PluginManifestOutput} {
  const parsed = readJsonEntry(archive, 'manifest.json');

  if (!isRecord(parsed)) {
    throw new CliError(`Archive ${archive.label}: manifest.json must be a JSON object`);
  }

  let manifest: PluginManifestOutput;

  try {
    manifest = validateManifest(parsed);
  } catch (error) {
    if (error instanceof ManifestValidationError) {
      throw new CliError(`Archive ${archive.label}: ${error.message}`);
    }

    throw error;
  }

  return {raw: parsed, manifest};
}

function readMndwLevel(archive: ArchiveFile): string {
  const bytes = archive.entries.get('mndw.lock.json');

  if (bytes === undefined) {
    throw new CliError(`Archive ${archive.label} is missing mndw.lock.json`);
  }

  let lock: ReturnType<typeof parseLock>;

  try {
    lock = parseLock(Buffer.from(bytes).toString('utf8'));
  } catch (error) {
    if (error instanceof CliError) {
      throw new CliError(`Archive ${archive.label}: ${error.message}`);
    }

    throw error;
  }

  if (typeof lock.sdkVersion !== 'string') {
    throw new CliError(`Archive ${archive.label}: mndw.lock.json has no sdkVersion string`);
  }

  const level = compatibilityLevelOf(lock.sdkVersion);

  if (level === null) {
    throw new CliError(
      `Archive ${archive.label}: cannot determine mndw level from sdkVersion ${JSON.stringify(lock.sdkVersion)}`,
    );
  }

  return level;
}

function readArtifact(archive: ArchiveFile): PackedPluginArtifact {
  const value = readJsonEntry(archive, 'mndw-artifact.json');

  try {
    return parsePackedPluginArtifact(value);
  } catch (error) {
    throw new CliError(`Archive ${archive.label}: invalid mndw-artifact.json: ${errorMessage(error)}`);
  }
}

function readCatalog(archive: ArchiveFile, declaredPath: string, locale: string): FlatCatalog {
  const bytes = archive.entries.get(declaredPath);

  if (bytes === undefined) {
    throw new CliError(`Archive ${archive.label} is missing catalog ${declaredPath} for locale ${locale}`);
  }

  const parsed = parseJsonBytes(
    bytes,
    `Archive ${archive.label}`,
    `catalog ${declaredPath} for locale ${locale}`,
  );

  if (!isRecord(parsed)) {
    throw new CliError(`Archive ${archive.label}: catalog ${declaredPath} for locale ${locale} must be a JSON object`);
  }

  return flattenCatalog(
    parsed,
    (reason) => {
      throw new CliError(`Archive ${archive.label}: catalog ${declaredPath} for locale ${locale}: ${reason}`);
    },
  );
}

function catalogField(catalog: FlatCatalog | undefined, key: string): string | undefined {
  const message = catalog?.[key];

  return message !== undefined && message.length > 0 ? message : undefined;
}

function resolveText(
  catalogs: ReadonlyMap<string, FlatCatalog>,
  defaultLocale: string | undefined,
  locale: 'en' | 'ru',
  manifest: PluginManifestOutput,
): RepositoryText {
  const localeCatalog = catalogs.get(locale);
  const defaultCatalog = defaultLocale === undefined ? undefined : catalogs.get(defaultLocale);
  const label = catalogField(localeCatalog, 'manifest.label')
    ?? catalogField(defaultCatalog, 'manifest.label')
    ?? manifest.label;
  const description = catalogField(localeCatalog, 'manifest.description')
    ?? catalogField(defaultCatalog, 'manifest.description')
    ?? manifest.description;

  return {
    label,
    ...(description !== undefined && description.length > 0 ? {description} : {}),
  };
}

function readTexts(archive: ArchiveFile, manifest: PluginManifestOutput): RepositoryVersionEntry['texts'] {
  const catalogs = new Map<string, FlatCatalog>();
  const locales = manifest.i18n?.locales ?? {};

  for (const locale of Object.keys(locales).sort()) {
    const declaredPath = locales[locale];

    if (declaredPath !== undefined) {
      catalogs.set(locale, readCatalog(archive, declaredPath, locale));
    }
  }

  const defaultLocale = manifest.i18n?.defaultLocale;

  return {
    en: resolveText(catalogs, defaultLocale, 'en', manifest),
    ru: resolveText(catalogs, defaultLocale, 'ru', manifest),
  };
}

function parseElfCommand(binary: Uint8Array, archive: ArchiveFile, subject: string): ProductTarget {
  try {
    return elfTarget(binary);
  } catch (error) {
    if (error instanceof CliError) {
      throw new CliError(`Archive ${archive.label}: ${subject}: ${error.message}`);
    }

    throw error;
  }
}

function checkArtifactBackendFiles(
  archive: ArchiveFile,
  artifact: PackedPluginArtifact,
  target: ProductTarget,
): void {
  if (artifact.backend === undefined) {
    return;
  }

  for (const file of artifact.backend.files) {
    const binary = archive.entries.get(file.path);

    if (binary === undefined) {
      throw new CliError(
        `Archive ${archive.label}: mndw-artifact.json lists missing backend file ${JSON.stringify(file.path)}`,
      );
    }

    if (sha256(binary) !== file.sha256) {
      throw new CliError(
        `Archive ${archive.label}: backend file ${JSON.stringify(file.path)} sha256 does not match mndw-artifact.json`,
      );
    }

    const found = parseElfCommand(binary, archive, `backend file ${JSON.stringify(file.path)}`);

    if (found !== target) {
      throw new CliError(
        `Archive ${archive.label}: backend file ${JSON.stringify(file.path)} is built for ${found}, `
          + `but mndw-artifact.json says ${target}`,
      );
    }
  }
}

function startsWithBytes(data: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((byte, index) => {
    return data[index] === byte;
  });
}

function isMachO(data: Uint8Array): boolean {
  return MACHO_MAGICS.some((magic) => {
    return startsWithBytes(data, magic);
  });
}

function isPe(data: Uint8Array): boolean {
  return data.length >= 2 && data[0] === 0x4d && data[1] === 0x5a;
}

function isScriptCommand(manifest: PluginManifestOutput, command: string, contents: Uint8Array): boolean {
  if (contents.length >= 2 && contents[0] === 0x23 && contents[1] === 0x21) {
    return true;
  }

  const backend = manifest.backend;

  return backend?.kind === 'service' && backend.runtime === 'embedded-lua' && command.endsWith('.lua');
}

function checkBackendCommands(
  archive: ArchiveFile,
  manifest: PluginManifestOutput,
  target: RepositoryArchiveTarget,
): void {
  for (const command of [...backendCommandPaths(manifest)].sort()) {
    const contents = archive.entries.get(command);

    if (contents === undefined) {
      throw new CliError(`Archive ${archive.label}: backend command ${JSON.stringify(command)} is missing`);
    }

    if (isScriptCommand(manifest, command, contents)) {
      continue;
    }

    if (isMachO(contents)) {
      throw new CliError(`Archive ${archive.label}: backend command ${JSON.stringify(command)} is a macOS binary`);
    }

    if (isPe(contents)) {
      throw new CliError(`Archive ${archive.label}: backend command ${JSON.stringify(command)} is a Windows binary`);
    }

    if (!isElfMagic(contents)) {
      throw new CliError(
        `Archive ${archive.label}: backend command ${JSON.stringify(command)} is not a script or ELF binary`,
      );
    }

    const found = parseElfCommand(contents, archive, `backend command ${JSON.stringify(command)}`);

    if (target === 'any') {
      throw new CliError(
        `Archive ${archive.label}: backend command ${JSON.stringify(command)} is an ELF binary without a target; `
          + 'build with `mndw zip --target`',
      );
    }

    if (found !== target) {
      throw new CliError(
        `Archive ${archive.label}: backend command ${JSON.stringify(command)} is built for ${found}, `
          + `but the archive target is ${target}`,
      );
    }
  }
}

/**
 * The icon is a field of mndw 0.9: a device with 0.8 or older refuses the whole manifest, and would show "Needs mndw 0.8
 * or newer" to a user who has 0.8. The file must be in the archive and pass the same check the device runs.
 */
function checkIcon(archive: ArchiveFile, manifest: PluginManifestOutput, mndw: string): void {
  const icon = manifest.icon;

  if (icon === undefined) {
    return;
  }

  if (!levelHasIcon(mndw)) {
    throw new CliError(
      `Archive ${archive.label}: manifest.json names an icon (${JSON.stringify(icon)}), but the archive was built `
        + `with @mndw/sdk for mndw ${mndw}, and mndw 0.8 and older refuse a manifest with "icon". `
        + 'Raise @mndw/sdk to 0.9 in the plugin, build the archive again, then run this command again.',
    );
  }

  const bytes = archive.entries.get(icon);

  if (bytes === undefined) {
    throw new CliError(
      `Archive ${archive.label} is missing the icon file ${JSON.stringify(icon)} that manifest.json names. `
        + 'Build the archive again with `mndw zip`.',
    );
  }

  const check = checkSvgIcon(bytes);

  if (!check.accepted) {
    throw new CliError(`Archive ${archive.label}: ${iconRefusalSentence(icon, check.reason)}`);
  }
}

function inspectArchive(archive: ArchiveFile): InspectedArchive {
  const {raw, manifest} = readManifest(archive);
  const mndw = readMndwLevel(archive);

  checkIcon(archive, manifest, mndw);

  const artifact = readArtifact(archive);

  if (artifact.plugin !== manifest.name) {
    throw new CliError(
      `Archive ${archive.label}: mndw-artifact.json plugin ${JSON.stringify(artifact.plugin)} does not match `
        + `manifest name ${JSON.stringify(manifest.name)}`,
    );
  }

  if (artifact.entry !== manifest.entry) {
    throw new CliError(
      `Archive ${archive.label}: mndw-artifact.json entry ${JSON.stringify(artifact.entry)} does not match `
        + `manifest entry ${JSON.stringify(manifest.entry)}`,
    );
  }

  const texts = readTexts(archive, manifest);
  let target: RepositoryArchiveTarget = 'any';

  if (artifact.backend !== undefined) {
    if (manifest.backend === undefined) {
      throw new CliError(`Archive ${archive.label}: mndw-artifact.json declares a backend but manifest.json does not`);
    }

    if (artifact.backend.files.length === 0) {
      throw new CliError(`Archive ${archive.label}: mndw-artifact.json lists no backend files`);
    }

    target = artifact.backend.target;

    checkArtifactBackendFiles(archive, artifact, artifact.backend.target);
  }

  checkBackendCommands(archive, manifest, target);

  return {
    archive,
    manifest,
    rawManifest: raw,
    mndw,
    texts,
    target,
    sha256: sha256(archive.bytes),
  };
}

function sameEntries(left: ReadonlyMap<string, Uint8Array>, right: ReadonlyMap<string, Uint8Array>): boolean {
  if (left.size !== right.size) {
    return false;
  }

  for (const [name, bytes] of left) {
    const other = right.get(name);

    if (other === undefined || !Buffer.from(bytes).equals(other)) {
      return false;
    }
  }

  return true;
}

function assertSamePlugin(canonical: InspectedArchive, current: InspectedArchive): void {
  const canonicalId = `${canonical.manifest.name}@${canonical.manifest.version}`;
  const currentId = `${current.manifest.name}@${current.manifest.version}`;

  if (canonicalId !== currentId) {
    throw new CliError(
      `All archives must contain one plugin name and version: ${canonical.archive.label} is ${canonicalId}, `
        + `${current.archive.label} is ${currentId}`,
    );
  }

  if (canonical.mndw !== current.mndw) {
    throw new CliError(
      `All archives must have the same mndw level: ${canonical.archive.label} is ${canonical.mndw}, `
        + `${current.archive.label} is ${current.mndw}`,
    );
  }

  if (!isDeepStrictEqual(canonical.rawManifest, current.rawManifest)) {
    throw new CliError(
      `All archives must contain the same manifest: ${canonical.archive.label} and ${current.archive.label} differ`,
    );
  }

  if (!isDeepStrictEqual(canonical.texts, current.texts)) {
    throw new CliError(
      `All archives must contain the same catalog texts: ${canonical.archive.label} and ${current.archive.label} `
        + 'differ',
    );
  }
}

function compareInspectedArchives(left: InspectedArchive, right: InspectedArchive): number {
  const sizeDifference = left.archive.bytes.length - right.archive.bytes.length;

  if (sizeDifference !== 0) {
    return sizeDifference;
  }

  if (left.sha256 < right.sha256) {
    return -1;
  }

  return left.sha256 > right.sha256 ? 1 : 0;
}

function archivePath(name: string, version: string, target: RepositoryArchiveTarget): string {
  return `archives/${name}/${version}/${name}-${version}-${target}.zip`;
}

function archiveRecord(
  canonical: InspectedArchive,
  target: RepositoryArchiveTarget,
  source: InspectedArchive,
): RepositoryArchiveRecord {
  return {
    path: archivePath(canonical.manifest.name, canonical.manifest.version, target),
    size: source.archive.bytes.length,
    sha256: source.sha256,
  };
}

function selectArchiveRecords(sorted: readonly InspectedArchive[]): {
  readonly archives: RepositoryVersionEntry['archives'];
  readonly sources: Partial<Record<RepositoryArchiveTarget, ArchiveFile>>;
} {
  const [canonical] = sorted;
  const anyArchives = sorted.filter((item) => {
    return item.target === 'any';
  });
  const namedArchives = sorted.filter((item) => {
    return item.target !== 'any';
  });
  const archives: RepositoryVersionEntry['archives'] = {};
  const sources: Partial<Record<RepositoryArchiveTarget, ArchiveFile>> = {};

  if (anyArchives.length > 0 && namedArchives.length > 0) {
    throw new CliError('Archives cannot mix any with target-specific archive metadata');
  }

  if (anyArchives.length > 0) {
    const [chosen] = anyArchives;

    for (const current of anyArchives.slice(1)) {
      if (!sameEntries(chosen.archive.entries, current.archive.entries)) {
        throw new CliError(
          `Frontend-only archives must have identical unpacked contents: ${chosen.archive.label} and `
            + `${current.archive.label} differ`,
        );
      }
    }

    archives.any = archiveRecord(canonical, 'any', chosen);
    sources.any = chosen.archive;

    return {archives, sources};
  }

  const byTarget = new Map<RepositoryArchiveTarget, InspectedArchive>();

  for (const current of namedArchives) {
    if (byTarget.has(current.target)) {
      throw new CliError(`Duplicate archive for target ${current.target}: ${current.archive.label}`);
    }

    byTarget.set(current.target, current);
  }

  for (const target of PRODUCT_TARGETS) {
    const current = byTarget.get(target);

    if (current !== undefined) {
      archives[target] = archiveRecord(canonical, target, current);
      sources[target] = current.archive;
    }
  }

  return {archives, sources};
}

/** Builds one repository version entry and the source archive chosen for each target. */
export function buildVersionEntryWithSources(archives: readonly ArchiveFile[]): VersionEntryWithSources {
  if (archives.length === 0) {
    throw new CliError('At least one archive is required');
  }

  const sorted = archives.map(inspectArchive)
    .sort(compareInspectedArchives);
  const [canonical] = sorted;

  for (const current of sorted.slice(1)) {
    assertSamePlugin(canonical, current);
  }

  const selected = selectArchiveRecords(sorted);

  return {
    entry: {
      version: canonical.manifest.version,
      mndw: canonical.mndw,
      manifest: canonical.rawManifest,
      texts: canonical.texts,
      archives: selected.archives,
    },
    sources: selected.sources,
  };
}

export function buildVersionEntry(archives: readonly ArchiveFile[]): RepositoryVersionEntry {
  return buildVersionEntryWithSources(archives).entry;
}

export function buildVersionEntryFromFiles(paths: readonly string[]): RepositoryVersionEntry {
  return buildVersionEntry(paths.map((path) => {
    return readArchiveFile(path);
  }));
}
