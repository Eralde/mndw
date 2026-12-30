import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import {unzipSync} from 'fflate';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {runBuildBackendCommand} from './backend-build-run.js';
import {type BackendSpawn} from './backend-build.js';
import {type NimBuildSpawn} from './nim-backend-build.js';
import {removeScriptWarnings} from './remove-command.js';
import {ELF} from './repo/test-helpers.js';
import {zipDirectory, zipPlugin, zipPluginTargets} from './zip.js';

vi.mock('./remove-command.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./remove-command.js')>();

  return {...actual, removeScriptWarnings: vi.fn(actual.removeScriptWarnings)};
});

const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0h24v24z"/></svg>';

function widgetManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manifestVersion: 1,
    name: 'sample-widget',
    version: '0.1.0',
    type: 'widget',
    label: 'Sample',
    entry: 'index.js',
    size: {w: 3, h: 2},
    ...overrides,
  };
}

function scaffold(dir: string, manifest: Record<string, unknown>): void {
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  mkdirSync(join(dir, 'src'), {recursive: true});
  writeFileSync(join(dir, 'src', 'index.ts'), 'export const createInstance = () => ({unmount() {}});\n');
}

function scaffoldGoBackend(dir: string): void {
  scaffold(
    dir,
    widgetManifest({
      backend: {
        kind: 'service',
        protocolVersion: 1,
        command: 'backend/sampled',
        routes: [{id: 'sampled', transport: 'http', method: 'GET', path: 'sampled'}],
      },
    }),
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({scripts: {'build-backend': 'mndw build-backend'}, mndw: {backendBuildScript: 'build-backend'}}),
  );
}

function argAfter(args: readonly string[], flag: string): string {
  return args[args.indexOf(flag) + 1] ?? '';
}

/** Stands in for `mndw build-backend`: writes a marker binary and the artifact metadata for the requested target. */
const fakeBackendSpawn: BackendSpawn = (_command, args) => {
  const target = argAfter(args, '--target');
  const outDir = argAfter(args, '--out-dir');

  mkdirSync(outDir, {recursive: true});
  writeFileSync(join(outDir, 'sampled'), `bin-${target}`);
  writeFileSync(
    join(outDir, 'backend-artifact.json'),
    JSON.stringify({
      plugin: 'sample-widget',
      target,
      binaries: [{source: 'sampled', destination: 'backend/sampled'}],
    }),
  );

  return {status: 0};
};

interface NimBuildCall {
  readonly command: string;
  readonly args: string[];
}

function nimBackendBuildSpawn(calls: NimBuildCall[]): NimBuildSpawn {
  return (command, args) => {
    calls.push({command, args});

    if (command === 'nim' && args[0] === '--version') {
      return {status: 0, stdout: 'Nim Compiler Version 2.4.2'};
    }

    if (command === 'zig') {
      return {status: 0, stdout: '0.17.1'};
    }

    if (command === 'nim' && args[0] === 'c') {
      const outputPath = args.find((arg) => arg.startsWith('--out:'))?.slice('--out:'.length);

      if (outputPath === undefined) {
        return {status: 1};
      }

      writeFileSync(outputPath, 'nim guest');
    }

    return {status: 0};
  };
}

function nimBackendScriptSpawn(
  pluginDir: string,
  nimSpawn: NimBuildSpawn,
  calls: Array<{readonly command: string; readonly args: readonly string[]}>,
): BackendSpawn {
  return (command, args) => {
    calls.push({command, args});
    runBuildBackendCommand({pluginDir, args: args.slice(2), nimSpawn});

    return {status: 0};
  };
}

function findCentralDirectoryEntry(archive: Uint8Array, name: string): DataView {
  const archiveView = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const decoder = new TextDecoder();

  for (let offset = archive.byteLength - 22; offset >= 0; offset--) {
    if (archiveView.getUint32(offset, true) !== 0x02014b50) {
      continue;
    }

    const nameLength = archiveView.getUint16(offset + 28, true);
    const entryName = decoder.decode(archive.subarray(offset + 46, offset + 46 + nameLength));

    if (entryName === name) {
      return new DataView(archive.buffer, archive.byteOffset + offset, archive.byteLength - offset);
    }
  }

  throw new Error(`ZIP central directory entry not found: ${name}`);
}

function centralDirectoryNames(archive: Uint8Array): string[] {
  const archiveView = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  let endOffset = archive.byteLength - 22;

  while (endOffset >= 0 && archiveView.getUint32(endOffset, true) !== 0x06054b50) {
    endOffset--;
  }

  if (endOffset < 0) {
    throw new Error('ZIP end of central directory record not found');
  }

  const entryCount = archiveView.getUint16(endOffset + 10, true);
  const decoder = new TextDecoder();
  const names: string[] = [];
  let offset = archiveView.getUint32(endOffset + 16, true);

  for (let index = 0; index < entryCount; index++) {
    const nameLength = archiveView.getUint16(offset + 28, true);
    const extraLength = archiveView.getUint16(offset + 30, true);
    const commentLength = archiveView.getUint16(offset + 32, true);

    names.push(decoder.decode(archive.subarray(offset + 46, offset + 46 + nameLength)));

    offset += 46 + nameLength + extraLength + commentLength;
  }

  return names;
}

describe('zipDirectory', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-zipdir-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('archives directory contents at the root and excludes hidden files', () => {
    writeFileSync(join(dir, 'manifest.json'), '{}');
    writeFileSync(join(dir, 'index.js'), 'export {};');
    writeFileSync(join(dir, '.DS_Store'), 'junk');
    writeFileSync(join(dir, '.hidden'), 'secret');
    mkdirSync(join(dir, 'backend'), {recursive: true});
    writeFileSync(join(dir, 'backend', 'server.sh'), '#!/bin/sh\n');

    const entries = unzipSync(zipDirectory(dir));
    const names = Object.keys(entries).sort();

    expect(names).toEqual(['backend/server.sh', 'index.js', 'manifest.json']);
    expect(names).not.toContain('.DS_Store');
  });

  it('writes undeclared files as non-executable regardless of their filesystem mode', () => {
    const indexPath = join(dir, 'index.js');

    writeFileSync(indexPath, 'export {};');
    chmodSync(indexPath, 0o755);

    const entry = findCentralDirectoryEntry(zipDirectory(dir), 'index.js');

    expect(Math.floor(entry.getUint16(4, true) / 0x100)).toBe(3);
    expect(entry.getUint16(40, true) % 0o1000).toBe(0o644);
  });

  it('keeps declared executables executable', () => {
    mkdirSync(join(dir, 'backend'), {recursive: true});
    writeFileSync(join(dir, 'backend', 'main.sh'), '#!/bin/sh\n');
    writeFileSync(join(dir, 'index.js'), 'export {};');

    const archive = zipDirectory(dir, new Set(['backend/main.sh']));

    expect(findCentralDirectoryEntry(archive, 'backend/main.sh').getUint16(40, true) % 0o1000).toBe(0o755);
    expect(findCentralDirectoryEntry(archive, 'index.js').getUint16(40, true) % 0o1000).toBe(0o644);
  });

  it('writes every entry with the fixed 1980-01-01 local timestamp', () => {
    writeFileSync(join(dir, 'manifest.json'), '{}');
    writeFileSync(join(dir, 'index.js'), 'export {};');

    const archive = zipDirectory(dir);

    for (const name of ['manifest.json', 'index.js']) {
      const entry = findCentralDirectoryEntry(archive, name);

      expect(entry.getUint16(12, true)).toBe(0);
      expect(entry.getUint16(14, true)).toBe(0x0021);
    }
  });
});

describe('zipDirectory reproducibility', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-zip-repro-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('produces byte-identical archives for the same folder', () => {
    writeFileSync(join(dir, 'manifest.json'), '{"name":"sample"}');
    writeFileSync(join(dir, 'index.js'), 'export {};');
    mkdirSync(join(dir, 'nested'), {recursive: true});
    writeFileSync(join(dir, 'nested', 'data.txt'), 'payload');

    expect(Buffer.from(zipDirectory(dir))).toEqual(Buffer.from(zipDirectory(dir)));
  });

  it('produces byte-identical archives in UTC and Asia/Tokyo', () => {
    writeFileSync(join(dir, 'manifest.json'), '{"name":"sample"}');
    writeFileSync(join(dir, 'index.js'), 'export {};');

    const previousTz = process.env.TZ;

    try {
      process.env.TZ = 'UTC';

      const utcArchive = Buffer.from(zipDirectory(dir));

      process.env.TZ = 'Asia/Tokyo';

      const tokyoArchive = Buffer.from(zipDirectory(dir));

      expect(tokyoArchive).toEqual(utcArchive);
    } finally {
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });

  it('sorts entries regardless of file creation order', () => {
    writeFileSync(join(dir, 'zeta.txt'), 'z');
    writeFileSync(join(dir, 'alpha.txt'), 'a');
    mkdirSync(join(dir, 'nested'), {recursive: true});
    writeFileSync(join(dir, 'nested', 'middle.txt'), 'm');

    expect(centralDirectoryNames(zipDirectory(dir))).toEqual(['alpha.txt', 'nested/middle.txt', 'zeta.txt']);
  });
});

describe('zipPlugin', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-zip-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('puts the icon file into the archive at its path', async () => {
    scaffold(dir, widgetManifest({icon: 'assets/icon.svg'}));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'assets', 'icon.svg'), ICON_SVG);

    const result = await zipPlugin(dir);
    const entries = unzipSync(readFileSync(result.outputPath));

    expect(Buffer.from(entries['assets/icon.svg'] ?? new Uint8Array()).toString('utf8')).toBe(ICON_SVG);
  });

  it('packs first, then writes a root-manifest archive readable by a zip reader', async () => {
    scaffold(dir, widgetManifest());

    const result = await zipPlugin(dir);

    expect(result.outputPath).toBe(join(dir, 'sample-widget.zip'));
    expect(existsSync(join(dir, 'dist'))).toBe(true);

    const entries = unzipSync(readFileSync(result.outputPath));
    const names = Object.keys(entries).sort();

    expect(names).toContain('manifest.json');
    expect(names).toContain('index.js');
    expect(names).toContain('mndw.lock.json');
    expect(names.some((name) => name.startsWith('dist/'))).toBe(false);
  });

  it('includes a packed worker in the archive', async () => {
    scaffold(dir, widgetManifest({name: 'worker-zip-widget'}));
    writeFileSync(
      join(dir, 'src', 'index.ts'),
      'const worker = new Worker(new URL("./work.js", import.meta.url), {type: "module"});\n'
        + 'export const createInstance = () => ({unmount() { worker.terminate(); }});\n',
    );
    writeFileSync(join(dir, 'src', 'work.js'), 'self.postMessage("work");\n');

    const result = await zipPlugin(dir);
    const entries = unzipSync(readFileSync(result.outputPath));

    expect(Object.keys(entries)).toContain('work.js');
  });

  it('honors an explicit output path', async () => {
    scaffold(dir, widgetManifest({name: 'named-widget'}));

    const output = join(dir, 'artifacts', 'plugin.zip');

    const result = await zipPlugin(dir, {output});

    expect(result.outputPath).toBe(output);
    expect(existsSync(output)).toBe(true);
  });

  it('forwards cross backend overrides and skips the host build hook', async () => {
    scaffold(
      dir,
      {
        ...widgetManifest({
          name: 'cross-zipped-widget',
          backend: {
            kind: 'service',
            protocolVersion: 1,
            command: 'backend/food',
            routes: [{id: 'food', transport: 'http', method: 'GET', path: 'food'}],
          },
        }),
      },
    );
    writeFileSync(join(dir, 'package.json'), JSON.stringify({mndw: {backendBuildScript: 'build-backend'}}));

    const sourceRoot = mkdtempSync(join(tmpdir(), 'mndw-zip-source-'));
    const binary = join(sourceRoot, 'food');

    writeFileSync(binary, 'target binary');

    const output = join(tmpdir(), 'mndw-cross.zip');
    const outDir = mkdtempSync(join(tmpdir(), 'mndw-zip-cross-out-'));
    const runHook = vi.fn(() => ({status: 0}));

    try {
      await zipPlugin(
        dir,
        {
          outDir,
          output,
          runBackendBuild: runHook,
          backendOverride: {
            target: 'aarch64',
            sourceRoot,
            files: [{source: binary, destination: 'backend/food'}],
          },
        },
      );

      expect(runHook).not.toHaveBeenCalled();
      expect(Object.keys(unzipSync(readFileSync(output)))).toContain('backend/food');
    } finally {
      rmSync(sourceRoot, {recursive: true, force: true});
      rmSync(outDir, {recursive: true, force: true});
      rmSync(output, {force: true});
    }
  });

  it('marks a manifest service command executable with Unix host metadata', async () => {
    scaffold(
      dir,
      widgetManifest({
        backend: {
          kind: 'service',
          protocolVersion: 1,
          command: 'backend/main.sh',
          routes: [{id: 'hello', transport: 'http', method: 'GET', path: 'hello'}],
        },
      }),
    );
    mkdirSync(join(dir, 'backend'), {recursive: true});

    const backendPath = join(dir, 'backend', 'main.sh');

    writeFileSync(backendPath, '#!/bin/sh\r\n');
    chmodSync(backendPath, 0o644);

    const result = await zipPlugin(dir);
    const archive = readFileSync(result.outputPath);
    const entry = findCentralDirectoryEntry(archive, 'backend/main.sh');
    const entries = unzipSync(archive);

    expect(Math.floor(entry.getUint16(4, true) / 0x100)).toBe(3);
    expect(entry.getUint16(40, true) % 0o1000).toBe(0o755);
    expect(Buffer.from(entries['backend/main.sh'] ?? [])).toEqual(Buffer.from('#!/bin/sh\n'));
  });

  it('marks a shared exec command executable when multiple routes reference it', async () => {
    scaffold(
      dir,
      widgetManifest({
        backend: {
          kind: 'exec',
          routes: [
            {id: 'first', transport: 'http', method: 'GET', path: 'first', command: 'backend/main.sh'},
            {id: 'second', transport: 'http', method: 'GET', path: 'second', command: 'backend/main.sh'},
          ],
        },
      }),
    );
    mkdirSync(join(dir, 'backend'), {recursive: true});

    const backendPath = join(dir, 'backend', 'main.sh');

    writeFileSync(backendPath, '#!/bin/sh\n');
    chmodSync(backendPath, 0o644);

    const result = await zipPlugin(dir);
    const entry = findCentralDirectoryEntry(readFileSync(result.outputPath), 'backend/main.sh');

    expect(entry.getUint16(40, true) % 0o1000).toBe(0o755);
  });
});

describe('zipPlugin with a removal script', () => {
  let dir: string;

  const execManifest = (): Record<string, unknown> => {
    return widgetManifest({backend: {kind: 'exec', removeCommand: 'backend/remove.sh'}});
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-zip-remove-'));

    mkdirSync(join(dir, 'backend'), {recursive: true});
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('ships the script of a plugin with no routes as an executable with LF line ends', async () => {
    scaffold(dir, execManifest());
    writeFileSync(join(dir, 'backend', 'remove.sh'), '#!/bin/sh\r\nexit 0\r\n');
    chmodSync(join(dir, 'backend', 'remove.sh'), 0o644);

    const result = await zipPlugin(dir);
    const archive = readFileSync(result.outputPath);

    expect(findCentralDirectoryEntry(archive, 'backend/remove.sh').getUint16(40, true) % 0o1000).toBe(0o755);
    expect(Buffer.from(unzipSync(archive)['backend/remove.sh'] ?? [])).toEqual(Buffer.from('#!/bin/sh\nexit 0\n'));
  });

  it('writes the same archive whether or not the script gets a warning', async () => {
    scaffold(dir, execManifest());
    writeFileSync(join(dir, 'backend', 'remove.sh'), '#!/bin/sh\nrm -rf "$DIR/"*\n');

    const warned = await zipPlugin(dir);
    const warnedArchive = readFileSync(warned.outputPath);

    vi.mocked(removeScriptWarnings).mockReturnValueOnce([]);

    const quiet = await zipPlugin(dir);

    expect(warned.pack.warnings).toHaveLength(2);
    expect(quiet.pack.warnings).toEqual([]);
    expect(readFileSync(quiet.outputPath).equals(warnedArchive)).toBe(true);
  });

  it('refuses a script that is not in the source folder, and writes no archive', async () => {
    scaffold(dir, execManifest());

    await expect(zipPlugin(dir)).rejects.toThrow(
      `Missing backend asset "backend/remove.sh" declared by backend.removeCommand: ${
        join(dir, 'backend', 'remove.sh')
      }`,
    );
    expect(existsSync(join(dir, 'sample-widget.zip'))).toBe(false);
  });

  it('refuses a file that is not a script and not a program, and writes no archive', async () => {
    scaffold(dir, execManifest());
    writeFileSync(join(dir, 'backend', 'remove.sh'), 'exit 0\n');

    await expect(zipPlugin(dir)).rejects.toThrow('cannot be run when the plugin is deleted');
    expect(existsSync(join(dir, 'sample-widget.zip'))).toBe(false);
  });
});

describe('zipPluginTargets', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-zip-targets-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('refuses a backend build script without targets', async () => {
    scaffoldGoBackend(dir);

    await expect(zipPluginTargets(dir, {backendSpawn: fakeBackendSpawn})).rejects.toThrow(
      'sample-widget builds a backend binary: pass --target mipsel|mips|aarch64|all',
    );
    expect(existsSync(join(dir, 'sample-widget.zip'))).toBe(false);
  });

  it('writes <plugin>-<target>.zip with the cross-built binary', async () => {
    scaffoldGoBackend(dir);

    const result = await zipPluginTargets(dir, {targets: ['mipsel'], backendSpawn: fakeBackendSpawn});

    expect(result.targetIgnored).toBe(false);
    expect(result.archives.map((archive) => archive.outputPath)).toEqual([join(dir, 'sample-widget-mipsel.zip')]);

    const archive = readFileSync(join(dir, 'sample-widget-mipsel.zip'));
    const files = unzipSync(archive);

    expect(new TextDecoder().decode(files['backend/sampled'])).toBe('bin-mipsel');
    expect(findCentralDirectoryEntry(archive, 'backend/sampled').getUint16(40, true) % 0o1000).toBe(0o755);
  });

  it('writes one archive per target for all', async () => {
    scaffoldGoBackend(dir);

    const result = await zipPluginTargets(
      dir,
      {
        targets: ['aarch64', 'mips', 'mipsel'],
        backendSpawn: fakeBackendSpawn,
      },
    );

    expect(result.archives.map((archive) => basename(archive.outputPath))).toEqual([
      'sample-widget-aarch64.zip',
      'sample-widget-mips.zip',
      'sample-widget-mipsel.zip',
    ]);

    for (const target of ['aarch64', 'mips', 'mipsel']) {
      const files = unzipSync(readFileSync(join(dir, `sample-widget-${target}.zip`)));

      expect(new TextDecoder().decode(files['backend/sampled'])).toBe(`bin-${target}`);
    }
  });

  it('puts the removal script into the archive of every target', async () => {
    scaffoldGoBackend(dir);

    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {backend: object};

    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({...manifest, backend: {...manifest.backend, removeCommand: 'backend/remove.sh'}}),
    );
    mkdirSync(join(dir, 'backend'), {recursive: true});
    writeFileSync(join(dir, 'backend', 'remove.sh'), '#!/bin/sh\n');

    await zipPluginTargets(dir, {targets: ['aarch64', 'mips', 'mipsel'], backendSpawn: fakeBackendSpawn});

    for (const target of ['aarch64', 'mips', 'mipsel']) {
      const archive = readFileSync(join(dir, `sample-widget-${target}.zip`));

      expect(new TextDecoder().decode(unzipSync(archive)['backend/remove.sh'])).toBe('#!/bin/sh\n');
      expect(findCentralDirectoryEntry(archive, 'backend/remove.sh').getUint16(40, true) % 0o1000).toBe(0o755);
    }
  });

  it('refuses a removal program built for another target and writes no archive', async () => {
    scaffoldGoBackend(dir);

    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {backend: object};

    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({...manifest, backend: {...manifest.backend, removeCommand: 'backend/remove'}}),
    );

    const buildsMipsEverywhere: BackendSpawn = (_command, args) => {
      const outDir = argAfter(args, '--out-dir');

      mkdirSync(outDir, {recursive: true});
      writeFileSync(join(outDir, 'sampled'), 'bin');
      writeFileSync(join(outDir, 'remove'), ELF.mips);
      writeFileSync(
        join(outDir, 'backend-artifact.json'),
        JSON.stringify({
          plugin: 'sample-widget',
          target: argAfter(args, '--target'),
          binaries: [
            {source: 'sampled', destination: 'backend/sampled'},
            {source: 'remove', destination: 'backend/remove'},
          ],
        }),
      );

      return {status: 0};
    };

    await expect(zipPluginTargets(dir, {targets: ['mips', 'mipsel'], backendSpawn: buildsMipsEverywhere})).rejects
      .toThrow('it is a program for mips, but this archive is for mipsel');
    expect(existsSync(join(dir, 'sample-widget-mips.zip'))).toBe(false);
    expect(existsSync(join(dir, 'sample-widget-mipsel.zip'))).toBe(false);
  });

  it('rejects --output with all', async () => {
    scaffoldGoBackend(dir);

    await expect(
      zipPluginTargets(
        dir,
        {
          targets: ['aarch64', 'mips', 'mipsel'],
          output: 'x.zip',
          backendSpawn: fakeBackendSpawn,
        },
      ),
    ).rejects.toThrow('--output cannot be combined with --target all');
  });

  it('honors --output for a single target', async () => {
    scaffoldGoBackend(dir);

    const output = join(dir, 'out', 'x.zip');

    const result = await zipPluginTargets(dir, {targets: ['mips'], output, backendSpawn: fakeBackendSpawn});

    expect(result.archives.map((archive) => archive.outputPath)).toEqual([output]);
    expect(existsSync(output)).toBe(true);
  });

  it('ignores target without a build script', async () => {
    scaffold(dir, widgetManifest());

    const result = await zipPluginTargets(dir, {targets: ['mipsel']});

    expect(result.targetIgnored).toBe(true);
    expect(result.archives.map((archive) => archive.outputPath)).toEqual([join(dir, 'sample-widget.zip')]);
  });

  it('zips a plugin without a build script and without targets as before', async () => {
    scaffold(dir, widgetManifest());

    const result = await zipPluginTargets(dir);

    expect(result.targetIgnored).toBe(false);
    expect(result.archives.map((archive) => archive.outputPath)).toEqual([join(dir, 'sample-widget.zip')]);
  });

  it('removes the temporary backend output after success and after a failed build', async () => {
    scaffoldGoBackend(dir);

    const outDirs: string[] = [];
    const capturing: BackendSpawn = (command, args, options) => {
      outDirs.push(argAfter(args, '--out-dir'));

      return fakeBackendSpawn(command, args, options);
    };

    await zipPluginTargets(dir, {targets: ['mipsel'], backendSpawn: capturing});
    expect(outDirs).toHaveLength(1);
    expect(existsSync(outDirs[0] ?? '')).toBe(false);

    const failing: BackendSpawn = (_command, args) => {
      outDirs.push(argAfter(args, '--out-dir'));

      return {status: 1};
    };

    await expect(zipPluginTargets(dir, {targets: ['mipsel'], backendSpawn: failing})).rejects.toThrow(
      'backend build failed for sample-widget',
    );
    expect(outDirs).toHaveLength(2);
    expect(existsSync(outDirs[1] ?? '')).toBe(false);
  });

  it('writes nothing when one target fails', async () => {
    scaffoldGoBackend(dir);

    const failsOnMips: BackendSpawn = (command, args, options) => {
      return argAfter(args, '--target') === 'mips' ? {status: 1} : fakeBackendSpawn(command, args, options);
    };

    await expect(
      zipPluginTargets(dir, {targets: ['aarch64', 'mips', 'mipsel'], backendSpawn: failsOnMips}),
    ).rejects.toThrow('backend build failed for sample-widget');

    for (const target of ['aarch64', 'mips', 'mipsel']) {
      expect(existsSync(join(dir, `sample-widget-${target}.zip`))).toBe(false);
    }
  });
});

describe('zipPluginTargets with Nim', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-zip-nim-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, {recursive: true, force: true});
  });

  it('builds and zips a Nim backend through its package build script', async () => {
    scaffold(
      dir,
      widgetManifest({
        name: 'nim-widget',
        backend: {
          kind: 'service',
          protocolVersion: 1,
          command: 'backend/guest',
          routes: [{id: 'ready', transport: 'http', method: 'GET', path: 'ready'}],
        },
      }),
    );
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        scripts: {'build-backend': 'mndw build-backend'},
        mndw: {
          backendBuildScript: 'build-backend',
          backend: {language: 'nim', binaryName: 'guest', entryPackage: './main.nim'},
        },
      }),
    );
    vi.stubEnv('ZIG', 'zig');

    const scriptCalls: Array<{command: string; args: readonly string[]}> = [];
    const nimCalls: NimBuildCall[] = [];
    const backendSpawn = nimBackendScriptSpawn(dir, nimBackendBuildSpawn(nimCalls), scriptCalls);
    const result = await zipPluginTargets(dir, {targets: ['mips'], backendSpawn});
    const archivePath = join(dir, 'nim-widget-mips.zip');
    const archive = readFileSync(archivePath);
    const files = unzipSync(archive);

    expect(result.archives.map((item) => item.outputPath)).toEqual([archivePath]);
    expect(scriptCalls).toHaveLength(1);
    expect(scriptCalls[0]?.args.slice(0, 2)).toEqual(['run', 'build-backend']);
    expect(nimCalls.some((call) => call.command === 'nim' && call.args[0] === 'c')).toBe(true);
    expect(Buffer.from(files['backend/guest'] ?? [])).toEqual(Buffer.from('nim guest'));
    expect(findCentralDirectoryEntry(archive, 'backend/guest').getUint16(40, true) % 0o1000).toBe(0o755);
  });
});
