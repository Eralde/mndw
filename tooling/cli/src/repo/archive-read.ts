import {readFileSync, statSync} from 'node:fs';
import {crc32} from 'node:zlib';

import {unzipSync} from 'fflate';

import {CliError, errorMessage} from '../errors.js';

/** The daemon caps an uploaded archive at 10 MiB; repository archives share that limit. */
export const MAX_ARCHIVE_BYTES = 10 * 1024 * 1024;

/**
 * Extraction limits: 10 MiB archive, 2000 entries (directories counted), 64 MiB uncompressed files and no
 * backslash paths. Unlike the daemon extractor, this reader is stricter: it refuses zip64, duplicate names,
 * dot and empty path segments, drive-prefixed paths and file/directory path clashes, and checks each file
 * entry's declared size and CRC-32.
 */
const MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 2000;

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const EOCD_MIN_SIZE = 22;
const MAX_EOCD_SEARCH = EOCD_MIN_SIZE + 0xffff;

export interface ArchiveFile {
  readonly label: string;
  readonly bytes: Uint8Array;
  readonly entries: ReadonlyMap<string, Uint8Array>;
}

interface ZipEntryMetadata {
  readonly name: string;
  readonly uncompressedSize: number;
  readonly checksum: number;
}

function assertSafeEntryPath(name: string, label: string): boolean {
  if (name.length === 0 || name.includes('\0') || name.includes('\\')) {
    throw new CliError(`${label}: illegal path in archive ${JSON.stringify(name)}`);
  }

  const directory = name.endsWith('/');
  const trimmed = directory ? name.slice(0, -1) : name;

  if (trimmed.length === 0 || trimmed.startsWith('/')) {
    throw new CliError(`${label}: illegal path in archive ${JSON.stringify(name)}`);
  }

  const segments = trimmed.split('/');
  const unsafe = segments.some((segment) => {
    return segment.length === 0 || segment === '.' || segment === '..';
  });

  if (unsafe || /^[A-Za-z]:/.test(segments[0] ?? '')) {
    throw new CliError(`${label}: illegal path in archive ${JSON.stringify(name)}`);
  }

  return directory;
}

function hasPathConflict(paths: ReadonlyMap<string, boolean>, path: string, directory: boolean): boolean {
  for (const [existingPath, existingDirectory] of paths) {
    if (existingPath === path) {
      return true;
    }

    if (path.startsWith(`${existingPath}/`) && !existingDirectory) {
      return true;
    }

    if (existingPath.startsWith(`${path}/`) && !directory) {
      return true;
    }
  }

  return false;
}

function decodeEntryName(nameBytes: Uint8Array, flags: number, label: string): string {
  const utf8Flag = Math.floor(flags / 0x0800) % 2 === 1;
  const nonAscii = nameBytes.some((byte) => {
    return byte >= 0x80;
  });

  if (nonAscii && !utf8Flag) {
    throw new CliError(
      `${label}: archive entry name ${JSON.stringify(Buffer.from(nameBytes).toString('latin1'))} `
        + 'is not ASCII and lacks the UTF-8 flag',
    );
  }

  return new TextDecoder().decode(nameBytes);
}

interface EocdInfo {
  readonly count: number;
  readonly directorySize: number;
  readonly directoryOffset: number;
  readonly eocdOffset: number;
}

function readEocd(data: Uint8Array, view: DataView, label: string): EocdInfo {
  if (data.length < EOCD_MIN_SIZE) {
    throw new CliError(`${label}: invalid zip archive: missing end of central directory`);
  }

  let eocdOffset = -1;
  const searchStart = Math.max(0, data.length - MAX_EOCD_SEARCH);

  for (let offset = data.length - EOCD_MIN_SIZE; offset >= searchStart; offset--) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      eocdOffset = offset;
      break;
    }
  }

  if (eocdOffset < 0) {
    throw new CliError(`${label}: invalid zip archive: missing end of central directory`);
  }

  const commentLength = view.getUint16(eocdOffset + 20, true);

  if (eocdOffset + EOCD_MIN_SIZE + commentLength > data.length) {
    throw new CliError(`${label}: invalid zip archive: end of central directory comment exceeds the archive`);
  }

  if (eocdOffset >= 20 && view.getUint32(eocdOffset - 20, true) === ZIP64_LOCATOR_SIGNATURE) {
    throw new CliError(`${label}: zip64 archives are not supported`);
  }

  const count = view.getUint16(eocdOffset + 10, true);
  const directorySize = view.getUint32(eocdOffset + 12, true);
  const directoryOffset = view.getUint32(eocdOffset + 16, true);

  if (count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throw new CliError(`${label}: zip64 archives are not supported`);
  }

  return {count, directorySize, directoryOffset, eocdOffset};
}

function readCentralDirectoryMetadata(data: Uint8Array, label: string): Map<string, ZipEntryMetadata> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const {count, directorySize, directoryOffset, eocdOffset} = readEocd(data, view, label);
  const metadata = new Map<string, ZipEntryMetadata>();
  let offset = directoryOffset;

  for (let index = 0; index < count; index++) {
    if (offset + 46 > data.length || view.getUint32(offset, true) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new CliError(`${label}: invalid zip archive: malformed central directory`);
    }

    const flags = view.getUint16(offset + 8, true);
    const checksum = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const entryCommentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const next = offset + 46 + nameLength + extraLength + entryCommentLength;

    if (next > data.length) {
      throw new CliError(`${label}: invalid zip archive: malformed central directory`);
    }

    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new CliError(`${label}: zip64 archive entries are not supported`);
    }

    const nameBytes = data.subarray(offset + 46, offset + 46 + nameLength);
    const name = decodeEntryName(nameBytes, flags, label);

    if (metadata.has(name)) {
      throw new CliError(`${label}: duplicate archive entry ${JSON.stringify(name)}`);
    }

    metadata.set(name, {name, uncompressedSize, checksum});

    offset = next;
  }

  if (offset !== eocdOffset || directorySize !== offset - directoryOffset) {
    throw new CliError(`${label}: invalid zip archive: central directory does not end at the end record`);
  }

  return metadata;
}

function validateExtractedEntries(
  label: string,
  metadata: ReadonlyMap<string, ZipEntryMetadata>,
  unzipped: Readonly<Record<string, Uint8Array>>,
  filteredNames: ReadonlySet<string>,
  fileNames: ReadonlySet<string>,
  count: number,
): ReadonlyMap<string, Uint8Array> {
  if (count !== metadata.size) {
    throw new CliError(`${label}: invalid zip archive: central directory entry count mismatch`);
  }

  for (const [name] of metadata) {
    if (!filteredNames.has(name)) {
      throw new CliError(
        `${label}: invalid zip archive: entry ${JSON.stringify(name)} was not read from the central directory`,
      );
    }
  }

  for (const name of filteredNames) {
    if (!metadata.has(name)) {
      throw new CliError(`${label}: invalid zip archive: unexpected entry ${JSON.stringify(name)}`);
    }
  }

  if (Object.keys(unzipped).length !== fileNames.size) {
    throw new CliError(`${label}: invalid zip archive: not every file entry was extracted`);
  }

  for (const name of fileNames) {
    if (!Object.hasOwn(unzipped, name)) {
      throw new CliError(`${label}: invalid zip archive: entry ${JSON.stringify(name)} was not extracted`);
    }
  }

  const entries = new Map<string, Uint8Array>();

  for (const [name, contents] of Object.entries(unzipped)) {
    const expected = metadata.get(name);

    if (expected === undefined) {
      throw new CliError(
        `${label}: invalid zip archive: entry ${JSON.stringify(name)} is missing from the central directory`,
      );
    }

    if (contents.length !== expected.uncompressedSize) {
      throw new CliError(`${label}: archive entry ${JSON.stringify(name)} size does not match its header`);
    }

    if (crc32(contents) !== expected.checksum) {
      throw new CliError(`${label}: archive entry ${JSON.stringify(name)} failed its CRC-32 check`);
    }

    entries.set(name, contents);
  }

  return entries;
}

/** Reads every file entry from a ZIP, refusing unsafe paths, duplicate names and oversized expansions. */
export function readArchiveEntries(data: Uint8Array, label = 'archive'): ReadonlyMap<string, Uint8Array> {
  try {
    const metadata = readCentralDirectoryMetadata(data, label);
    let count = 0;
    let total = 0;
    const filteredNames = new Set<string>();
    const fileNames = new Set<string>();
    const entryPaths = new Map<string, boolean>();

    const unzipped = unzipSync(
      data,
      {
        filter: (file) => {
          count += 1;

          if (count > MAX_ENTRIES) {
            throw new CliError(`${label}: archive has more than ${MAX_ENTRIES} entries`);
          }

          const directory = assertSafeEntryPath(file.name, label);
          const path = directory ? file.name.slice(0, -1) : file.name;

          if (hasPathConflict(entryPaths, path, directory)) {
            throw new CliError(
              `${label}: archive entry ${JSON.stringify(file.name)} conflicts with another file or directory`,
            );
          }

          entryPaths.set(path, directory);
          filteredNames.add(file.name);

          if (directory) {
            return false;
          }

          fileNames.add(file.name);

          total += file.originalSize;

          if (total > MAX_UNCOMPRESSED_BYTES) {
            throw new CliError(
              `${label}: archive exceeds uncompressed size limit (${MAX_UNCOMPRESSED_BYTES} bytes)`,
            );
          }

          return true;
        },
      },
    );

    return validateExtractedEntries(label, metadata, unzipped, filteredNames, fileNames, count);
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }

    throw new CliError(`${label}: invalid zip archive: ${errorMessage(error)}`);
  }
}

/** Validates an in-memory archive's size and reads its entries. */
export function parseArchiveFile(label: string, bytes: Uint8Array): ArchiveFile {
  if (bytes.length > MAX_ARCHIVE_BYTES) {
    throw new CliError(`${label}: archive exceeds ${MAX_ARCHIVE_BYTES} bytes (${bytes.length} bytes)`);
  }

  return {label, bytes, entries: readArchiveEntries(bytes, label)};
}

export function readArchiveFile(filePath: string): ArchiveFile {
  let stats;

  try {
    stats = statSync(filePath);
  } catch (error) {
    throw new CliError(`Failed to read archive ${filePath}: ${errorMessage(error)}`);
  }

  if (!stats.isFile()) {
    throw new CliError(`Archive path is not a file: ${filePath}`);
  }

  if (stats.size > MAX_ARCHIVE_BYTES) {
    throw new CliError(`${filePath}: archive exceeds ${MAX_ARCHIVE_BYTES} bytes (${stats.size} bytes)`);
  }

  let bytes: Buffer;

  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw new CliError(`Failed to read archive ${filePath}: ${errorMessage(error)}`);
  }

  return parseArchiveFile(filePath, bytes);
}
