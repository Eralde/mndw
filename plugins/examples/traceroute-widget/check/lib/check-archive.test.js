import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {unzipSync, zipSync} from 'fflate';
import {afterEach, describe, expect, it, vi} from 'vitest';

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

  it('treats explicit native-standalone like an omitted runtime', () => {
    const standalone = {...MANIFEST, backend: {...MANIFEST.backend, runtime: 'native-standalone'}};
    const archive = addFakeToArchive(inputArchive(standalone), FAKE);
    const entries = unzipSync(archive);
    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));

    expect(manifest.backend).toEqual({...standalone.backend, command: 'backend/check-entry.sh'});
    expect(entries['backend/check-entry.sh']).toBeDefined();
  });

  it.each(['lua', 'framed'])('refuses the retired runtime %s', (runtime) => {
    const retired = {...MANIFEST, backend: {...MANIFEST.backend, runtime}};

    expect(() => addFakeToArchive(inputArchive(retired), FAKE)).toThrow(
      'backend.runtime must be "native-standalone", "native-guest", or "embedded-lua"',
    );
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

describe('addFakeToArchive for the Go manifest', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The bytes the tool produced before it knew about `runtime`, for the input above at a fixed local time (the
  // entries carry a modification time). A change to the Go branch, one byte of it, changes this hash. If fflate
  // changes the way it compresses, this is the value to renew, after checking the entries with the tests above.
  it('produces the same archive as before, byte for byte', () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 6));

    const output = addFakeToArchive(inputArchive(), FAKE);

    expect(output.length).toBe(935);
    expect(createHash('sha256').update(output).digest('hex')).toBe(
      'bf2d8c8f9832e605500a0f85edf6e98b968bd63844704aa43dd9c0ba08a5b500',
    );
  });
});

const LUA_MANIFEST = {
  manifestVersion: 1,
  name: 'traceroute-widget-lua',
  version: '0.1.0',
  type: 'widget',
  label: 'X',
  entry: 'index.js',
  size: {w: 4, h: 8},
  capabilities: ['exec:traceroute'],
  backend: {
    kind: 'service',
    protocolVersion: 1,
    runtime: 'embedded-lua',
    hostServices: {process: 1},
    command: 'backend/traceroute.lua',
    routes: [{id: 'trace', transport: 'websocket', path: 'trace'}],
  },
};

const SCRIPT = new TextEncoder().encode('local mndw = require("mndw")\n');

function runtimeArchive(manifest = LUA_MANIFEST) {
  return zipSync({
    'manifest.json': encodeManifest(manifest),
    'index.js': INDEX,
    'backend/traceroute.lua': SCRIPT,
  });
}

function outputManifest(archive) {
  return JSON.parse(new TextDecoder().decode(unzipSync(archive)['manifest.json']));
}

// Vitest runs in the package directory (under happy-dom `import.meta.url` is not a file URL). The CLI starts `tsx`
// from PATH, so run the row through `pnpm test`: a bare `vitest` without it fails with status 127.
const MNDW = path.resolve('node_modules/.bin/mndw');

/** The CLI's own manifest check (`mndw validate`), the runtime authority for the manifest schema. */
function validateWithCli(archive) {
  const directory = mkdtempSync(path.join(tmpdir(), 'check-archive-'));

  try {
    for (const [name, contents] of Object.entries(unzipSync(archive))) {
      mkdirSync(path.dirname(path.join(directory, name)), {recursive: true});
      writeFileSync(path.join(directory, name), contents);
    }

    // `mndw validate` reads a plugin's sources, so the source entry has to exist.
    mkdirSync(path.join(directory, 'src'));
    writeFileSync(path.join(directory, 'src/index.ts'), '');

    return spawnSync(MNDW, ['validate', directory], {encoding: 'utf8'});
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
}

describe('addFakeToArchive for a manifest with a runtime', () => {
  it('keeps the command and declares the fake instead of wrapping it', () => {
    const archive = addFakeToArchive(runtimeArchive(), FAKE);
    const entries = unzipSync(archive);
    const manifest = outputManifest(archive);

    expect(manifest.backend.command).toBe('backend/traceroute.lua');
    expect(entries['backend/traceroute.lua']).toEqual(SCRIPT);
    expect(entries['backend/fake-traceroute.sh']).toEqual(FAKE);
    expect(entries['backend/check-entry.sh']).toBeUndefined();
    expect(Object.keys(entries).sort()).toEqual([
      'backend/fake-traceroute.sh',
      'backend/traceroute.lua',
      'index.js',
      'manifest.json',
    ]);
  });

  it('adds the fake to the exec entry and the flag to the arguments, and changes nothing else', () => {
    const manifest = outputManifest(addFakeToArchive(runtimeArchive(), FAKE));
    const {capabilities, backend, ...rest} = manifest;
    const {capabilities: _capabilities, backend: inputBackend, ...inputRest} = LUA_MANIFEST;

    expect(capabilities).toEqual(['exec:traceroute,./fake-traceroute.sh']);
    expect(backend).toEqual({...inputBackend, args: ['--traceroute', 'backend/fake-traceroute.sh']});
    expect(rest).toEqual(inputRest);
  });

  it('appends the flag to the arguments the manifest already has, and keeps the other capabilities in place', () => {
    const manifest = outputManifest(addFakeToArchive(
      runtimeArchive({
        ...LUA_MANIFEST,
        capabilities: ['persistent-rci-session', 'exec:traceroute,ping', 'events:wan'],
        backend: {...LUA_MANIFEST.backend, args: ['--run-timeout', '30']},
      }),
      FAKE,
    ));

    expect(manifest.capabilities).toEqual([
      'persistent-rci-session',
      'exec:traceroute,ping,./fake-traceroute.sh',
      'events:wan',
    ]);
    expect(manifest.backend.args).toEqual(['--run-timeout', '30', '--traceroute', 'backend/fake-traceroute.sh']);
  });

  it('declares the fake when there is no exec entry, and does not repeat it when it is there', () => {
    const {capabilities: _capabilities, ...withoutCapabilities} = LUA_MANIFEST;

    expect(outputManifest(addFakeToArchive(runtimeArchive(withoutCapabilities), FAKE)).capabilities).toEqual([
      'exec:./fake-traceroute.sh',
    ]);
    expect(
      outputManifest(addFakeToArchive(runtimeArchive({...LUA_MANIFEST, capabilities: ['events:wan']}), FAKE))
        .capabilities,
    ).toEqual(['events:wan', 'exec:./fake-traceroute.sh']);
    expect(
      outputManifest(addFakeToArchive(runtimeArchive({...LUA_MANIFEST, capabilities: ['exec:*']}), FAKE)).capabilities,
    ).toEqual(['exec:*,./fake-traceroute.sh']);

    const declared = {...LUA_MANIFEST, capabilities: ['exec:traceroute,./fake-traceroute.sh']};

    expect(outputManifest(addFakeToArchive(runtimeArchive(declared), FAKE)).capabilities).toEqual(
      declared.capabilities,
    );
  });

  it('treats a native guest the same way', () => {
    const nativeGuest = {...LUA_MANIFEST,
      backend: {...LUA_MANIFEST.backend, runtime: 'native-guest', command: 'backend/guest'}};
    const archive = addFakeToArchive(
      zipSync({'manifest.json': encodeManifest(nativeGuest), 'index.js': INDEX, 'backend/guest': BINARY}),
      FAKE,
    );
    const manifest = outputManifest(archive);

    expect(manifest.backend).toEqual({...nativeGuest.backend, args: ['--traceroute', 'backend/fake-traceroute.sh']});
    expect(manifest.capabilities).toEqual(['exec:traceroute,./fake-traceroute.sh']);
    expect(entryModes(archive)['backend/fake-traceroute.sh']).toBe(0o100755);
  });

  // Each case starts the CLI through tsx: up to about 10 s per start on a loaded CI runner (two starts took 15.5 s
  // there), so 60 s fits both runs with room, even though the archive and schema work itself takes milliseconds.
  it('gives the result that passes the manifest schema', () => {
    for (const manifest of [LUA_MANIFEST, {...LUA_MANIFEST, capabilities: undefined}]) {
      const result = validateWithCli(addFakeToArchive(runtimeArchive(manifest), FAKE));

      expect({status: result.status, output: result.stdout + result.stderr}).toEqual({
        status: 0,
        output: expect.stringContaining('Validated traceroute-widget-lua'),
      });
    }
  }, 60_000);

  it('still refuses a command that is not a plain relative path', () => {
    const manifest = {...LUA_MANIFEST, backend: {...LUA_MANIFEST.backend, command: '../x.lua'}};

    expect(() => addFakeToArchive(runtimeArchive(manifest), FAKE)).toThrow(/command/);
  });
});
