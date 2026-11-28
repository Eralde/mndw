import {unzipSync, zipSync} from 'fflate';
import {describe, expect, it} from 'vitest';

import {addFakeToArchive} from './check-archive.js';

const MANIFEST = {
  manifestVersion: 1,
  name: 'traceroute-widget',
  version: '0.1.0',
  type: 'widget',
  label: 'X',
  entry: 'index.js',
  backend: {
    kind: 'service',
    protocolVersion: 1,
    command: 'backend/traceroute-widget',
    args: ['--original'],
    routes: [{id: 'trace', transport: 'websocket', path: 'trace'}],
  },
};

const INDEX = new TextEncoder().encode('export default {};');
const BINARY = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00]);
const FAKE = new TextEncoder().encode('#!/bin/sh\necho fake\n');

const ENTRY = [
  '#!/bin/sh',
  'd="$MNDW_PLUGIN_DIR"',
  'chmod 755 "$d/backend/fake-traceroute.sh" "$d/backend/traceroute-widget" || exit 1',
  'exec "$d/backend/traceroute-widget" --traceroute "$d/backend/fake-traceroute.sh" "$@"',
  '',
].join('\n');

const END_SIGNATURE = [0x50, 0x4b, 0x05, 0x06];
const ENTRY_SIGNATURE = [0x50, 0x4b, 0x01, 0x02];

function hasSignature(bytes, offset, signature) {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

function encodeManifest(manifest) {
  return new TextEncoder().encode(JSON.stringify(manifest));
}

function inputArchive(manifest = MANIFEST) {
  return zipSync({
    'manifest.json': encodeManifest(manifest),
    'index.js': INDEX,
    'backend/traceroute-widget': BINARY,
  });
}

function readUint16(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function readUint32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

/** Returns the mode of every entry, read from the central directory. */
function entryModes(archive) {
  let end = -1;

  for (let offset = archive.length - 22; offset >= 0; offset -= 1) {
    if (hasSignature(archive, offset, END_SIGNATURE)) {
      end = offset;
      break;
    }
  }

  if (end === -1) {
    throw new Error('no end of central directory record');
  }

  const count = readUint16(archive, end + 10);
  let cursor = readUint32(archive, end + 16);
  const modes = {};

  for (let index = 0; index < count; index += 1) {
    if (!hasSignature(archive, cursor, ENTRY_SIGNATURE)) {
      throw new Error('bad central directory record');
    }

    const nameLength = readUint16(archive, cursor + 28);
    const extraLength = readUint16(archive, cursor + 30);
    const commentLength = readUint16(archive, cursor + 32);
    const name = new TextDecoder().decode(archive.subarray(cursor + 46, cursor + 46 + nameLength));

    modes[name] = readUint32(archive, cursor + 38) >>> 16;
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  return modes;
}

describe('addFakeToArchive', () => {
  it('adds the fake and a wrapper that becomes the command', () => {
    const entries = unzipSync(addFakeToArchive(inputArchive(), FAKE));

    expect(entries['backend/fake-traceroute.sh']).toEqual(FAKE);
    expect(new TextDecoder().decode(entries['backend/check-entry.sh'])).toBe(ENTRY);

    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));
    const {backend: outputBackend, ...outputRest} = manifest;
    const {backend: inputBackend, ...inputRest} = MANIFEST;

    // The original args stay; the wrapper adds `--traceroute` itself.
    expect(outputBackend).toEqual({...inputBackend, command: 'backend/check-entry.sh'});
    expect(outputRest).toEqual(inputRest);
  });

  it('keeps the other entries', () => {
    const entries = unzipSync(addFakeToArchive(inputArchive(), FAKE));

    expect(entries['index.js']).toEqual(INDEX);
    expect(entries['backend/traceroute-widget']).toEqual(BINARY);
    expect(Object.keys(entries)).toHaveLength(5);
  });

  it('marks backend files executable', () => {
    const modes = entryModes(addFakeToArchive(inputArchive(), FAKE));

    expect(modes).toEqual({
      'manifest.json': 0o100644,
      'index.js': 0o100644,
      'backend/traceroute-widget': 0o100755,
      'backend/fake-traceroute.sh': 0o100755,
      'backend/check-entry.sh': 0o100755,
    });
  });

  it('refuses an archive without a service backend', () => {
    const withoutManifest = zipSync({'index.js': INDEX});

    expect(() => addFakeToArchive(withoutManifest, FAKE)).toThrow(/manifest\.json/);

    const execBackend = {
      ...MANIFEST,
      backend: {
        kind: 'exec',
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state', command: 'backend/bin'}],
      },
    };

    expect(() => addFakeToArchive(inputArchive(execBackend), FAKE)).toThrow(/service/);
  });

  it('refuses a service backend without a usable command', () => {
    const {command: _command, ...withoutCommand} = MANIFEST.backend;

    expect(() => addFakeToArchive(inputArchive({...MANIFEST, backend: withoutCommand}), FAKE)).toThrow(/command/);

    for (const command of ['/bin/x', '../x', 'backend/a b', 'x"; rm -rf /; "']) {
      const manifest = {...MANIFEST, backend: {...MANIFEST.backend, command}};

      expect(() => addFakeToArchive(inputArchive(manifest), FAKE)).toThrow(/command/);
    }
  });
});
