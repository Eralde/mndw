import {mkdtempSync, rmSync, truncateSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {crc32} from 'node:zlib';
import {afterEach, describe, expect, it} from 'vitest';

import {CliError} from '../errors.js';
import {MAX_ARCHIVE_BYTES, readArchiveEntries, readArchiveFile} from './archive-read.js';
import {zipFiles} from './test-helpers.js';

const temporaryDirectories: string[] = [];

interface StoredEntry {
  readonly name: string;
  readonly nameBytes?: Uint8Array;
  readonly flags?: number;
  readonly data?: Uint8Array;
  readonly uncompressedSize?: number;
  readonly compressedSize?: number;
  readonly localHeaderOffset?: number;
}

function tempFile(contents?: Uint8Array): string {
  const directory = mkdtempSync(join(tmpdir(), 'mndw-repo-archive-'));

  temporaryDirectories.push(directory);

  const path = join(directory, 'archive.zip');

  writeFileSync(path, contents ?? new Uint8Array());

  return path;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce(
    (sum, chunk) => {
      return sum + chunk.length;
    },
    0,
  );
  const result = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);

    offset += chunk.length;
  }

  return result;
}

function localRecord(name: string, data: Uint8Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const header = new Uint8Array(30 + nameBytes.length);
  const view = new DataView(header.buffer);

  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint32(14, crc32(data), true);
  view.setUint32(18, data.length, true);
  view.setUint32(22, data.length, true);
  view.setUint16(26, nameBytes.length, true);
  header.set(nameBytes, 30);

  return concatChunks([header, data]);
}

function centralRecord(name: string, data: Uint8Array, localOffset: number): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const header = new Uint8Array(46 + nameBytes.length);
  const view = new DataView(header.buffer);

  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint32(16, crc32(data), true);
  view.setUint32(20, data.length, true);
  view.setUint32(24, data.length, true);
  view.setUint16(28, nameBytes.length, true);
  view.setUint32(42, localOffset, true);
  header.set(nameBytes, 46);

  return header;
}

/** Builds a stored (uncompressed) ZIP, including entries a normal writer will not produce, such as duplicates. */
function storedZip(entries: readonly StoredEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: {
    nameBytes: Uint8Array;
    flags: number;
    checksum: number;
    compressedSize: number;
    size: number;
    localHeaderOffset: number;
  }[] = [];
  let offset = 0;

  for (const entry of entries) {
    const data = entry.data ?? new Uint8Array();
    const nameBytes = entry.nameBytes ?? new TextEncoder().encode(entry.name);
    const flags = entry.flags ?? 0;
    const checksum = crc32(data);
    const header = new Uint8Array(30 + nameBytes.length);
    const view = new DataView(header.buffer);

    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, flags, true);
    view.setUint32(14, checksum, true);
    view.setUint32(18, entry.compressedSize ?? data.length, true);
    view.setUint32(22, entry.uncompressedSize ?? data.length, true);
    view.setUint16(26, nameBytes.length, true);
    header.set(nameBytes, 30);
    chunks.push(header, data);
    central.push({
      nameBytes,
      flags,
      checksum,
      compressedSize: entry.compressedSize ?? data.length,
      size: entry.uncompressedSize ?? data.length,
      localHeaderOffset: entry.localHeaderOffset ?? offset,
    });

    offset += header.length + data.length;
  }

  const centralOffset = offset;

  for (const entry of central) {
    const header = new Uint8Array(46 + entry.nameBytes.length);
    const view = new DataView(header.buffer);

    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 20, true);
    view.setUint16(8, entry.flags, true);
    view.setUint32(16, entry.checksum, true);
    view.setUint32(20, entry.compressedSize, true);
    view.setUint32(24, entry.size, true);
    view.setUint16(28, entry.nameBytes.length, true);
    view.setUint32(42, entry.localHeaderOffset, true);
    header.set(entry.nameBytes, 46);
    chunks.push(header);

    offset += header.length;
  }

  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);

  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, central.length, true);
  view.setUint16(10, central.length, true);
  view.setUint32(12, offset - centralOffset, true);
  view.setUint32(16, centralOffset, true);
  chunks.push(eocd);

  return concatChunks(chunks);
}

/** Builds a split archive: the EOCD points at directory A, the zip64 locator at directory B. */
function splitZipWithZip64Locator(): Uint8Array {
  const dataA = Buffer.from('A');
  const dataB = Buffer.from('B');
  const localA = localRecord('a.txt', dataA);
  const localB = localRecord('b.txt', dataB);
  const centralA = centralRecord('a.txt', dataA, 0);
  const centralAOffset = localA.length + localB.length;
  const centralBOffset = centralAOffset + centralA.length;
  const centralB = centralRecord('b.txt', dataB, localA.length);
  const zip64Offset = centralBOffset + centralB.length;
  const zip64 = new Uint8Array(56);
  const zip64View = new DataView(zip64.buffer);

  zip64View.setUint32(0, 0x06064b50, true);
  zip64View.setBigUint64(4, 44n, true);
  zip64View.setBigUint64(32, 1n, true);
  zip64View.setBigUint64(48, BigInt(centralBOffset), true);

  const locator = new Uint8Array(20);
  const locatorView = new DataView(locator.buffer);

  locatorView.setUint32(0, 0x07064b50, true);
  locatorView.setBigUint64(8, BigInt(zip64Offset), true);

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);

  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, centralA.length, true);
  eocdView.setUint32(16, centralAOffset, true);

  return concatChunks([localA, localB, centralA, centralB, zip64, locator, eocd]);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('archive-read entries', () => {
  it('reads file entries from an archive file', () => {
    const path = tempFile(zipFiles({'manifest.json': '{}', 'i18n/en.json': '{"a":"b"}'}));
    const archive = readArchiveFile(path);

    expect([...archive.entries.keys()].sort()).toEqual(['i18n/en.json', 'manifest.json']);
    expect(Buffer.from(archive.entries.get('i18n/en.json') ?? []).toString('utf8')).toBe('{"a":"b"}');
  });

  it('skips directory entries and keeps the files under them', () => {
    const archive = readArchiveEntries(
      storedZip([
        {name: 'nested/'},
        {name: 'nested/file.txt', data: Buffer.from('x')},
      ]),
      'archive.zip',
    );

    expect([...archive.keys()]).toEqual(['nested/file.txt']);
  });

  it.each([
    ['parent traversal', '../escape.txt'],
    ['nested traversal', 'nested/../../escape.txt'],
    ['absolute path', '/absolute.txt'],
    ['backslash path', 'nested\\escape.txt'],
    ['dot segment', 'nested/./escape.txt'],
    ['empty segment', 'nested//escape.txt'],
    ['drive prefix', 'C:/escape.txt'],
  ])('refuses an archive entry with a %s', (_name, entryPath) => {
    const data = storedZip([{name: entryPath, data: Buffer.from('x')}]);
    const read = (): ReadonlyMap<string, Uint8Array> => {
      return readArchiveEntries(data, 'archive.zip');
    };

    expect(read).toThrow(CliError);
    expect(read).toThrow(/illegal path in archive/);
  });

  it('refuses duplicate entry names', () => {
    const data = storedZip([
      {name: 'duplicate.txt', data: Buffer.from('one')},
      {name: 'duplicate.txt', data: Buffer.from('two')},
    ]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/duplicate archive entry/);
  });

  it('refuses an entry whose CRC-32 does not match its bytes', () => {
    const data = zipFiles({'file.txt': 'hello'}, 0);
    const marker = new TextEncoder().encode('hello');
    const index = data.findIndex((_value, position) => {
      return marker.every((byte, offset) => {
        return data[position + offset] === byte;
      });
    });

    expect(index).toBeGreaterThanOrEqual(0);

    data[index] = 0x69;

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/CRC-32/);
  });

  it('refuses an entry whose bytes are shorter than its declared size', () => {
    const data = storedZip([{name: 'file.txt', data: Buffer.from('hello'), uncompressedSize: 6}]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/size does not match its header/);
  });
});

describe('archive-read entry names and conflicts', () => {
  it('refuses a directory entry whose path is also a file path', () => {
    const data = storedZip([
      {name: 'manifest.json', data: Buffer.from('{}')},
      {name: 'manifest.json/'},
    ]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/conflicts with another file or directory/);
  });

  it('refuses a file path used as a parent by another entry', () => {
    const data = storedZip([
      {name: 'nested', data: Buffer.from('x')},
      {name: 'nested/file.txt', data: Buffer.from('y')},
    ]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/conflicts with another file or directory/);
  });

  it('refuses a non-ASCII entry name without the UTF-8 flag', () => {
    const data = storedZip([{name: 'café.txt', data: Buffer.from('x')}]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/lacks the UTF-8 flag/);
  });

  it('accepts a non-ASCII entry name with the UTF-8 flag', () => {
    const data = storedZip([{name: 'café.txt', flags: 0x0800, data: Buffer.from('x')}]);
    const entries = readArchiveEntries(data, 'archive.zip');

    expect([...entries.keys()]).toEqual(['café.txt']);
  });

  it('refuses an EOCD comment whose length runs past the archive', () => {
    const data = storedZip([{name: 'a.txt', data: Buffer.from('a')}]);
    const eocdOffset = data.length - 22;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);

    view.setUint16(eocdOffset + 20, 1, true);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/comment exceeds the archive/);
  });

  it('refuses central headers after the counted directory', () => {
    const dataA = Buffer.from('A');
    const dataB = Buffer.from('B');
    const localA = localRecord('a.txt', dataA);
    const centralA = centralRecord('a.txt', dataA, 0);
    const extra = centralRecord('extra.txt', dataB, 0);
    const eocd = new Uint8Array(22);
    const view = new DataView(eocd.buffer);

    view.setUint32(0, 0x06054b50, true);
    view.setUint16(8, 1, true);
    view.setUint16(10, 1, true);
    view.setUint32(12, centralA.length, true);
    view.setUint32(16, localA.length, true);

    const data = concatChunks([localA, centralA, extra, extra, eocd]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/central directory does not end/);
  });

  it('refuses an archive with a second directory behind a zip64 locator', () => {
    expect(() => readArchiveEntries(splitZipWithZip64Locator(), 'archive.zip')).toThrow(
      /zip64 archives are not supported/,
    );
  });
});

describe('archive-read limits', () => {
  it('refuses an archive larger than 10 MiB before reading it', () => {
    const path = tempFile();

    truncateSync(path, MAX_ARCHIVE_BYTES + 1);

    const read = (): void => {
      readArchiveFile(path);
    };

    expect(read).toThrow(CliError);
    expect(read).toThrow(/exceeds 10485760 bytes/);
  });

  it('refuses more than 2000 entries', () => {
    const entries = Array.from(
      {length: 2001},
      (_value, index) => {
        return {name: `file-${index}.txt`};
      },
    );

    expect(() => readArchiveEntries(storedZip(entries), 'archive.zip')).toThrow(/more than 2000 entries/);
  });

  it('refuses more than 64 MiB of uncompressed files', () => {
    const data = storedZip([{name: 'big.bin', uncompressedSize: 64 * 1024 * 1024 + 1}]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/exceeds uncompressed size limit/);
  });

  it.each([
    ['compressed size', {compressedSize: 0xffffffff}],
    ['uncompressed size', {uncompressedSize: 0xffffffff}],
    ['local header offset', {localHeaderOffset: 0xffffffff}],
  ])('refuses a central entry with a 0xffffffff %s', (_name, sentinel) => {
    const data = storedZip([{name: 'a.txt', data: Buffer.from('a'), ...sentinel}]);

    expect(() => readArchiveEntries(data, 'archive.zip')).toThrow(/zip64 archive entries are not supported/);
  });
});
