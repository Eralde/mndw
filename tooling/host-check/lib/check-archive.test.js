import {spawnSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';

import {unzipSync, zipSync} from 'fflate';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {addLinesToArchive} from './check-archive.js';

const MANIFEST = {
  manifestVersion: 1,
  name: 'backend-go-smoke',
  version: '0.1.0',
  type: 'widget',
  label: 'X',
  entry: 'index.js',
  backend: {
    kind: 'service',
    protocolVersion: 1,
    command: 'backend/backend-go-smoke',
    args: ['--original'],
    routes: [{id: 'stream', transport: 'websocket', path: 'stream'}],
  },
};

const INDEX = new TextEncoder().encode('export default {};');
const BINARY = Uint8Array.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x00]);
const LINES = new TextEncoder().encode('#!/bin/sh\necho lines\n');

const ENTRY = [
  '#!/bin/sh',
  'd="$MNDW_PLUGIN_DIR"',
  'chmod 755 "$d/backend/lines.sh" "$d/backend/backend-go-smoke" || exit 1',
  'exec "$d/backend/backend-go-smoke" --program "$d/backend/lines.sh" "$@"',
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
    'backend/backend-go-smoke': BINARY,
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

describe('addLinesToArchive', () => {
  it('adds lines.sh and a wrapper that becomes the command', () => {
    const entries = unzipSync(addLinesToArchive(inputArchive(), LINES));

    expect(entries['backend/lines.sh']).toEqual(LINES);
    expect(new TextDecoder().decode(entries['backend/check-entry.sh'])).toBe(ENTRY);

    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));
    const {backend: outputBackend, ...outputRest} = manifest;
    const {backend: inputBackend, ...inputRest} = MANIFEST;

    // The original args stay; the wrapper adds `--program` itself.
    expect(outputBackend).toEqual({...inputBackend, command: 'backend/check-entry.sh'});
    expect(outputRest).toEqual(inputRest);
  });

  it('treats explicit native-standalone like an omitted runtime', () => {
    const standalone = {...MANIFEST, backend: {...MANIFEST.backend, runtime: 'native-standalone'}};
    const archive = addLinesToArchive(inputArchive(standalone), LINES);
    const entries = unzipSync(archive);
    const manifest = JSON.parse(new TextDecoder().decode(entries['manifest.json']));

    expect(manifest.backend).toEqual({...standalone.backend, command: 'backend/check-entry.sh'});
    expect(entries['backend/check-entry.sh']).toBeDefined();
  });

  it.each(['lua', 'framed'])('refuses the retired runtime %s', (runtime) => {
    const retired = {...MANIFEST, backend: {...MANIFEST.backend, runtime}};

    expect(() => addLinesToArchive(inputArchive(retired), LINES)).toThrow(
      'backend.runtime must be "native-standalone", "native-guest", or "embedded-lua"',
    );
  });

  it('keeps the other entries', () => {
    const entries = unzipSync(addLinesToArchive(inputArchive(), LINES));

    expect(entries['index.js']).toEqual(INDEX);
    expect(entries['backend/backend-go-smoke']).toEqual(BINARY);
    expect(Object.keys(entries)).toHaveLength(5);
  });

  it('marks backend files executable', () => {
    const modes = entryModes(addLinesToArchive(inputArchive(), LINES));

    expect(modes).toEqual({
      'manifest.json': 0o100644,
      'index.js': 0o100644,
      'backend/backend-go-smoke': 0o100755,
      'backend/lines.sh': 0o100755,
      'backend/check-entry.sh': 0o100755,
    });
  });

  it('refuses an archive without a service backend', () => {
    const withoutManifest = zipSync({'index.js': INDEX});

    expect(() => addLinesToArchive(withoutManifest, LINES)).toThrow(/manifest\.json/);

    const execBackend = {
      ...MANIFEST,
      backend: {
        kind: 'exec',
        routes: [{id: 'state', transport: 'http', method: 'GET', path: 'state', command: 'backend/bin'}],
      },
    };

    expect(() => addLinesToArchive(inputArchive(execBackend), LINES)).toThrow(/service/);
  });

  it('refuses a service backend without a usable command', () => {
    const {command: _command, ...withoutCommand} = MANIFEST.backend;

    expect(() => addLinesToArchive(inputArchive({...MANIFEST, backend: withoutCommand}), LINES)).toThrow(/command/);

    for (const command of ['/bin/x', '../x', 'backend/a b', 'x"; rm -rf /; "']) {
      const manifest = {...MANIFEST, backend: {...MANIFEST.backend, command}};

      expect(() => addLinesToArchive(inputArchive(manifest), LINES)).toThrow(/command/);
    }
  });
});

describe('addLinesToArchive for the Go manifest', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('produces deterministic archive bytes', () => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(new Date(2026, 0, 2, 3, 4, 6));

    const output = addLinesToArchive(inputArchive(), LINES);

    expect(output).toEqual(addLinesToArchive(inputArchive(), LINES));
  });
});

const LUA_MANIFEST = {
  manifestVersion: 1,
  name: 'backend-lua-smoke',
  version: '0.1.0',
  type: 'widget',
  label: 'X',
  entry: 'index.js',
  size: {w: 4, h: 8},
  capabilities: ['exec:./lines.sh'],
  backend: {
    kind: 'service',
    protocolVersion: 1,
    runtime: 'embedded-lua',
    hostServices: {process: 1},
    command: 'backend/main.lua',
    routes: [{id: 'stream', transport: 'websocket', path: 'stream'}],
  },
};

const SCRIPT = new TextEncoder().encode('local mndw = require("mndw")\n');

function runtimeArchive(manifest = LUA_MANIFEST) {
  return zipSync({
    'manifest.json': encodeManifest(manifest),
    'index.js': INDEX,
    'backend/main.lua': SCRIPT,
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

describe('addLinesToArchive for a manifest with a runtime', () => {
  it('keeps the command and declares lines.sh instead of wrapping it', () => {
    const archive = addLinesToArchive(runtimeArchive(), LINES);
    const entries = unzipSync(archive);
    const manifest = outputManifest(archive);

    expect(manifest.backend.command).toBe('backend/main.lua');
    expect(entries['backend/main.lua']).toEqual(SCRIPT);
    expect(entries['backend/lines.sh']).toEqual(LINES);
    expect(entries['backend/check-entry.sh']).toBeUndefined();
    expect(Object.keys(entries).sort()).toEqual([
      'backend/lines.sh',
      'backend/main.lua',
      'index.js',
      'manifest.json',
    ]);
  });

  it('adds lines.sh to the exec entry and the flag to the arguments, and changes nothing else', () => {
    const manifest = outputManifest(addLinesToArchive(runtimeArchive(), LINES));
    const {capabilities, backend, ...rest} = manifest;
    const {capabilities: _capabilities, backend: inputBackend, ...inputRest} = LUA_MANIFEST;

    expect(capabilities).toEqual(['exec:./lines.sh']);
    expect(backend).toEqual({...inputBackend, args: ['--program', 'backend/lines.sh']});
    expect(rest).toEqual(inputRest);
  });

  it('appends the flag to the arguments the manifest already has, and keeps the other capabilities in place', () => {
    const manifest = outputManifest(addLinesToArchive(
      runtimeArchive({
        ...LUA_MANIFEST,
        capabilities: ['persistent-rci-session', 'exec:existing-tool,ping', 'events:wan'],
        backend: {...LUA_MANIFEST.backend, args: ['--run-timeout', '30']},
      }),
      LINES,
    ));

    expect(manifest.capabilities).toEqual([
      'persistent-rci-session',
      'exec:existing-tool,ping,./lines.sh',
      'events:wan',
    ]);
    expect(manifest.backend.args).toEqual(['--run-timeout', '30', '--program', 'backend/lines.sh']);
  });

  it('declares lines.sh when there is no exec entry, and does not repeat it when it is there', () => {
    const {capabilities: _capabilities, ...withoutCapabilities} = LUA_MANIFEST;

    expect(outputManifest(addLinesToArchive(runtimeArchive(withoutCapabilities), LINES)).capabilities).toEqual([
      'exec:./lines.sh',
    ]);
    expect(
      outputManifest(addLinesToArchive(runtimeArchive({...LUA_MANIFEST, capabilities: ['events:wan']}), LINES))
        .capabilities,
    ).toEqual(['events:wan', 'exec:./lines.sh']);
    expect(
      outputManifest(addLinesToArchive(runtimeArchive({...LUA_MANIFEST, capabilities: ['exec:*']}), LINES))
        .capabilities,
    ).toEqual(['exec:*,./lines.sh']);

    const declared = {...LUA_MANIFEST, capabilities: ['exec:./lines.sh']};

    expect(outputManifest(addLinesToArchive(runtimeArchive(declared), LINES)).capabilities).toEqual(
      declared.capabilities,
    );
  });

  it('treats a native guest the same way', () => {
    const nativeGuest = {...LUA_MANIFEST,
      backend: {...LUA_MANIFEST.backend, runtime: 'native-guest', command: 'backend/guest'}};
    const archive = addLinesToArchive(
      zipSync({'manifest.json': encodeManifest(nativeGuest), 'index.js': INDEX, 'backend/guest': BINARY}),
      LINES,
    );
    const manifest = outputManifest(archive);

    expect(manifest.backend).toEqual({...nativeGuest.backend, args: ['--program', 'backend/lines.sh']});
    expect(manifest.capabilities).toEqual(['exec:./lines.sh']);
    expect(entryModes(archive)['backend/lines.sh']).toBe(0o100755);
  });

  // Each case starts the CLI through tsx: up to about 10 s per start on a loaded CI runner (two starts took 15.5 s
  // there), so 60 s fits both runs with room, even though the archive and schema work itself takes milliseconds.
  it('gives the result that passes the manifest schema', () => {
    for (const manifest of [LUA_MANIFEST, {...LUA_MANIFEST, capabilities: undefined}]) {
      const result = validateWithCli(addLinesToArchive(runtimeArchive(manifest), LINES));

      expect({status: result.status, output: result.stdout + result.stderr}).toEqual({
        status: 0,
        output: expect.stringContaining('Validated backend-lua-smoke'),
      });
    }
  }, 60_000);

  it('still refuses a command that is not a plain relative path', () => {
    const manifest = {...LUA_MANIFEST, backend: {...LUA_MANIFEST.backend, command: '../x.lua'}};

    expect(() => addLinesToArchive(runtimeArchive(manifest), LINES)).toThrow(/command/);
  });
});
